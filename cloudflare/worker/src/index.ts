// Cloudflare Worker + Durable Object host for Dracula (Blood wasm32 + JSPI, format v3 append-only store).
// Modeled on matthewp/artery (pooled wasm32 + JSPI + sync DO SQLite) and
// earendil-works/pi packages/durable (blockConcurrencyWhile fallback alarm,
// pre-armed heartbeats, deleteAlarm when idle, ctx.abort on alarm failure),
// hosting a full Lokl-bot-lite runtime (live streaming, reasoning, steering, abort, subagents, compaction, MCP).
import { DurableObject } from "cloudflare:workers";
import draculaWasm from "./dracula.wasm";
import {
  discoverMcpTools,
  parseMcpServers,
  type DiscoveredMcpTool,
  type RemoteMcpServerConfig,
} from "./mcp.ts";
import { runModelFetch, type LiveStreamDelta, type ScriptedStep, type ScriptState } from "./provider.ts";
import { RouterDO } from "./router-do.ts";
import { createDraculaRuntime, initSchema, storageStats } from "./shim.mjs";
import {
  executeLoklTool,
  initToolTables,
  makeLoklLiteAgent,
  type ToolExecRequest,
} from "./tools.ts";
import { UI_HTML } from "./ui.ts";

export { RouterDO };
export type { ScriptedStep };

export const HEARTBEAT_MS = 60_000;
const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const WORKERS_AI_ROUTE = "https://workers-ai.internal/v1";

const invokeDracula = createDraculaRuntime(draculaWasm);

export interface Wake {
  active: boolean;
  at: number | null;
}

export interface StorageStats {
  databaseSize: number;
  records: number;
  openRecords: number;
  entries: number;
  totalRows: number;
}

export interface DraculaEnv {
  AGENTS: DurableObjectNamespace<ConversationDO>;
  ROUTER: DurableObjectNamespace<RouterDO>;
  AI?: Ai;
  MODEL_ID?: string;
  SCOUT_MODEL_ID?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  GITHUB_TOKEN?: string;
  MCP_SERVERS_JSON?: string;
}

function defaultAgentForEnv(
  env: DraculaEnv,
  options: {
    reasoningEffort?: "low" | "medium" | "high" | null;
    extraTools?: Array<Record<string, unknown>>;
  } = {},
): Record<string, unknown> {
  const useExternal = Boolean(env.OPENAI_API_KEY);
  const modelId = env.MODEL_ID || (useExternal ? "gpt-4o-mini" : DEFAULT_WORKERS_AI_MODEL);
  const baseUrl = useExternal ? (env.OPENAI_BASE_URL || "https://api.openai.com/v1") : WORKERS_AI_ROUTE;
  return makeLoklLiteAgent(modelId, baseUrl, {
    reasoningEffort: options.reasoningEffort ?? null,
    scoutModelId: env.SCOUT_MODEL_ID || modelId,
    extraTools: options.extraTools,
  });
}

function describePhase(state: Record<string, unknown>): string {
  const phase = state.phase;
  if (typeof phase === "string") {
    if (phase === "Tools") {
      const ops = (state.operations as Array<Record<string, unknown>> | undefined) ?? [];
      if (ops.some((o) => o.status === "Approval")) return "waiting_approval";
      if (ops.some((o) => typeof o.status === "object" && o.status !== null && "Waiting" in o.status)) {
        return "sleeping";
      }
      if (ops.some((o) => typeof o.status === "object" && o.status !== null && "Unknown" in o.status)) {
        return "needs_reconciliation";
      }
      if (ops.some((o) => typeof o.status === "object" && o.status !== null && "Child" in o.status)) {
        return "delegating";
      }
    }
    return phase.toLowerCase();
  }
  const settled = (phase as Record<string, Record<string, unknown>> | undefined)?.Settled?.["0"];
  if (settled === "Cancelled") return "cancelled";
  if (typeof settled === "object" && settled !== null) {
    if ("Completed" in settled) return "completed";
    if ("Stopped" in settled) return "stopped";
    if ("Failed" in settled) return "failed";
  }
  return "running";
}

function initInboxTable(storage: DurableObjectStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS dracula_steer_inbox (
      run_id TEXT NOT NULL,
      steer_key TEXT NOT NULL,
      instruction TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (run_id, steer_key)
    )
  `);
}

export class ConversationDO extends DurableObject<DraculaEnv> {
  #offset = 0;
  #driving: Promise<void> | null = null;
  #driveAbort: AbortController | null = null;
  #activeRunId: string | null = null;
  #mcpCache: { servers: RemoteMcpServerConfig[]; tools: DiscoveredMcpTool[]; at: number } | null = null;
  readonly wakes: Wake[] = [];
  readonly progress: Array<{ runId: string; event: unknown }> = [];
  readonly hanging = Promise.withResolvers<void>();

  constructor(ctx: DurableObjectState, env: DraculaEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      // Fallback alarm before anything can throw or evict during open/recovery.
      const fallback = Date.now() + HEARTBEAT_MS;
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) {
        await ctx.storage.setAlarm(fallback);
      }
      initSchema(ctx.storage);
      initToolTables(ctx.storage);
      initInboxTable(ctx.storage);
      this.#offset = ctx.storage.kv.get<number>("dracula_clock_offset") ?? 0;
      const wake = await this.wake();
      await this.arm(wake);
    });
  }

  now(): number {
    return Date.now() + this.#offset;
  }

  /** Advance the Durable Object's logical clock across evictions (for tests). */
  advance(ms: number): void {
    this.#offset += ms;
    this.ctx.storage.kv.put("dracula_clock_offset", this.#offset);
  }

  /** Register non-secret Agent definitions so alarm recovery knows how to drive runs. */
  registerAgent(agent: Record<string, unknown>): void {
    const list = this.#agents();
    const filtered = list.filter((a) => a.id !== agent.id);
    filtered.push(agent);
    this.ctx.storage.kv.put("dracula_agents", filtered);
  }

  /** Script OpenAI-compatible SSE responses in DO KV so they survive evictions (for tests). */
  scriptModel(steps: ScriptedStep[]): void {
    this.ctx.storage.kv.put("dracula_test_script", { steps, next: 0 } satisfies ScriptState);
  }

  /** Read how many times a side-effecting tool ran across all incarnations. */
  sideEffects(): number {
    return this.ctx.storage.kv.get<number>("dracula_side_effects") ?? 0;
  }

  /** Inspect underlying DO SQLite tables & size (records vs append-only entries). */
  stats(): StorageStats {
    return storageStats(this.ctx.storage);
  }

  #bumpSideEffects(): number {
    const next = this.sideEffects() + 1;
    this.ctx.storage.kv.put("dracula_side_effects", next);
    return next;
  }

  #agents(): Array<Record<string, unknown>> {
    return this.ctx.storage.kv.get<Array<Record<string, unknown>>>("dracula_agents") ?? [];
  }

  #broadcast(runId: string, event: unknown): void {
    this.progress.push({ runId, event });
    const payload = JSON.stringify({ runId, event });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
    }
  }

  async #resolveMcp(): Promise<{ servers: RemoteMcpServerConfig[]; tools: DiscoveredMcpTool[] }> {
    const servers = parseMcpServers(this.env.MCP_SERVERS_JSON);
    if (servers.length === 0) return { servers: [], tools: [] };
    if (this.#mcpCache && Date.now() - this.#mcpCache.at < 300_000) {
      return { servers: this.#mcpCache.servers, tools: this.#mcpCache.tools };
    }
    try {
      const tools = await discoverMcpTools(servers);
      this.#mcpCache = { servers, tools, at: Date.now() };
      return { servers, tools };
    } catch (err) {
      console.error("MCP discovery failed:", err);
      return { servers, tools: [] };
    }
  }

  #host(signal?: AbortSignal) {
    let liveStreamed = false;
    return {
      storage: this.ctx.storage,
      now: () => this.now(),
      monoNs: () => performance.now() * 1_000_000,
      onProgress: (runId: string, event: unknown) => {
        this.#activeRunId = runId;
        const ev = event as { kind?: string } | null;
        // Avoid duplicating text/reasoning deltas that were already streamed live during fetch.
        if (ev?.kind === "model_started") {
          liveStreamed = false;
        }
        if (liveStreamed && (ev?.kind === "text_delta" || ev?.kind === "reasoning_delta")) {
          return;
        }
        this.#broadcast(runId, event);
      },
      modelFetch: (req: {
        url: string;
        body: Uint8Array;
        timeoutMs: number;
        maxBytes: number;
      }) =>
        runModelFetch(req, {
          storage: this.ctx.storage,
          env: this.env,
          signal,
          onHang: () => this.hanging.resolve(),
          onLiveDelta: (delta: LiveStreamDelta) => {
            liveStreamed = true;
            this.#broadcast(this.#activeRunId ?? "live", {
              kind: delta.kind,
              text: delta.text,
              live: true,
            });
          },
        }),
      toolExec: (req: ToolExecRequest) => {
        this.#broadcast(req.run_id, {
          kind: "tool_call_started",
          call_id: req.call_id,
          name: req.name,
          arguments: req.arguments,
        });
        return executeLoklTool(req, {
          storage: this.ctx.storage,
          now: () => this.now(),
          githubToken: this.env.GITHUB_TOKEN,
          signal,
          mcpServers: this.#mcpCache?.servers,
          mcpTools: this.#mcpCache?.tools,
          sideEffects: () => this.sideEffects(),
          bumpSideEffects: () => this.#bumpSideEffects(),
          onHang: () => this.hanging.resolve(),
        }).then((res) => {
          this.#broadcast(req.run_id, {
            kind: "tool_call_finished",
            call_id: req.call_id,
            name: req.name,
            resultKind: res.kind,
          });
          return res;
        });
      },
    };
  }

  async wake(): Promise<Wake> {
    return (await invokeDracula(this.#host(), "wake", {})) as Wake;
  }

  /** Arm the single DO alarm for `wake`: min(heartbeat while active, earliest sleep/expiry), or delete when idle. */
  async arm(wake: Wake): Promise<void> {
    this.wakes.push(wake);
    const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
    const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at - this.#offset;
    const at =
      heartbeat === undefined || sleep === undefined
        ? (heartbeat ?? sleep)
        : Math.min(heartbeat, sleep);
    try {
      if (at === undefined) {
        await this.ctx.storage.deleteAlarm();
      } else {
        await this.ctx.storage.setAlarm(at);
      }
    } catch {
      this.ctx.abort("Alarm write failed");
    }
  }

  async #drainSteerInbox(): Promise<boolean> {
    const rows = [
      ...this.ctx.storage.sql
        .exec(
          "SELECT run_id, steer_key, instruction FROM dracula_steer_inbox ORDER BY created_at_ms ASC",
        )
        .raw(),
    ];
    if (rows.length === 0) return false;
    let applied = false;
    for (const [runIdRaw, steerKeyRaw, instructionRaw] of rows) {
      const runId = String(runIdRaw);
      const steerKey = String(steerKeyRaw);
      const instruction = String(instructionRaw);
      try {
        await invokeDracula(this.#host(), "steer", {
          id: runId,
          key: steerKey,
          instruction,
        });
        applied = true;
      } catch {
        // Run may already be terminal or conflicting; drop the inbox entry either way.
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM dracula_steer_inbox WHERE run_id = ? AND steer_key = ?",
        runId,
        steerKey,
      );
    }
    return applied;
  }

  #kickDrive(): Promise<void> {
    if (this.#driving) return this.#driving;
    const task = this.#driveLoop()
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        // Stale after in-flight cancel is expected and benign.
        if (!msg.includes("Stale")) {
          console.error("dracula drive error:", err);
        }
      })
      .finally(() => {
        if (this.#driving === task) this.#driving = null;
        this.#driveAbort = null;
      });
    this.#driving = task;
    return task;
  }

  async #driveLoop(): Promise<void> {
    const agents = this.#agents();
    if (agents.length === 0) {
      await this.arm(await this.wake());
      return;
    }
    for (let pass = 0; pass < 8; pass += 1) {
      await this.#drainSteerInbox();
      const abort = new AbortController();
      this.#driveAbort = abort;
      let wake: Wake;
      try {
        const report = (await invokeDracula(this.#host(abort.signal), "drive_all", {
          agents,
          limit: 16,
        })) as { advanced: string[]; incompatible: string[]; wake: Wake };
        wake = report.wake;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          // Concurrent cancel or steer advanced the checkpoint while we were suspended; re-sync wake.
          wake = await this.wake();
          await this.arm(wake);
          if (!wake.active) return;
          continue;
        }
        throw err;
      } finally {
        if (this.#driveAbort === abort) this.#driveAbort = null;
      }
      const hadSteers = await this.#drainSteerInbox();
      if (hadSteers) {
        const nextWake = await this.wake();
        await this.arm(nextWake);
        if (nextWake.active) continue;
        return;
      }
      await this.arm(wake);
      return;
    }
  }

  override async alarm(): Promise<void> {
    const current = await this.wake();
    await this.arm({ ...current, active: true });
    await this.#kickDrive();
  }

  async submit(params: {
    agent?: Record<string, unknown>;
    conversation: string;
    key: string;
    input: unknown;
    expires_at_ms?: number | null;
    reasoningEffort?: "low" | "medium" | "high" | null;
    whenBusy?: "reject" | "steer";
    drive?: boolean;
  }): Promise<{ id: string; wake: Wake; steered?: boolean }> {
    let agent = params.agent;
    if (!agent) {
      const mcp = await this.#resolveMcp();
      agent = defaultAgentForEnv(this.env, {
        reasoningEffort: params.reasoningEffort ?? null,
        extraTools: mcp.tools.map((t) => t.spec),
      });
    }
    this.registerAgent(agent);
    await this.arm({ ...(await this.wake()), active: true });

    try {
      const res = (await invokeDracula(this.#host(), "submit", {
        agent,
        conversation: params.conversation,
        key: params.key,
        input: params.input,
        expires_at_ms: params.expires_at_ms ?? null,
      })) as { id: string; wake: Wake };
      this.#activeRunId = res.id;
      await this.arm(res.wake);
      if (params.drive !== false && res.wake.active) {
        this.#kickDrive();
      }
      return res;
    } catch (err) {
      const drac = (err as { dracula?: { Agent?: { "0"?: string } } })?.dracula;
      if (drac?.Agent?.["0"] === "Busy" && params.whenBusy === "steer") {
        // Find the active run in this conversation and steer it cleanly!
        const openRow = this.ctx.storage.sql
          .exec(
            "SELECT id FROM agent_records WHERE collection = 'runs' AND bucket = ? AND done = 0 ORDER BY rowid DESC LIMIT 1",
            params.conversation,
          )
          .raw()
          .next().value;
        if (openRow) {
          const activeId = String(openRow[0]);
          const instruction =
            typeof params.input === "string" ? params.input : JSON.stringify(params.input);
          const steered = await this.steer(activeId, params.key, instruction);
          return { id: activeId, wake: steered.wake, steered: true };
        }
      }
      throw err;
    }
  }

  async resolve(
    id: string,
    callId: string,
    resolution: Record<string, unknown>,
  ): Promise<{ state: Record<string, unknown>; wake: Wake }> {
    await this.arm({ ...(await this.wake()), active: true });
    const res = (await invokeDracula(this.#host(), "resolve", {
      id,
      call_id: callId,
      resolution,
    })) as { state: Record<string, unknown>; wake: Wake };
    await this.arm(res.wake);
    if (res.wake.active) {
      this.#kickDrive();
    }
    return res;
  }

  async resolveChild(
    id: string,
    childId: string,
    callId: string,
    resolution: Record<string, unknown>,
  ): Promise<{ state: Record<string, unknown>; wake: Wake }> {
    await this.arm({ ...(await this.wake()), active: true });
    const res = (await invokeDracula(this.#host(), "resolve_child", {
      id,
      child_id: childId,
      call_id: callId,
      resolution,
    })) as { state: Record<string, unknown>; wake: Wake };
    await this.arm(res.wake);
    if (res.wake.active) {
      this.#kickDrive();
    }
    return res;
  }

  async steer(
    id: string,
    key: string,
    instruction: string,
  ): Promise<{ state: Record<string, unknown>; wake: Wake; queuedInInbox?: boolean }> {
    if (this.#driving) {
      // Buffer durably in DO SQLite so we don't cause a CAS .Stale on the active mid-turn model call.
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO dracula_steer_inbox (run_id, steer_key, instruction, created_at_ms) VALUES (?, ?, ?, ?)",
        id,
        key,
        instruction,
        this.now(),
      );
      this.#broadcast(id, { kind: "steer_queued", key, text: instruction });
      const st = (await invokeDracula(this.#host(), "status", { id })) as {
        state: Record<string, unknown>;
        wake: Wake;
      };
      return { ...st, queuedInInbox: true };
    }
    await this.arm({ ...(await this.wake()), active: true });
    const res = (await invokeDracula(this.#host(), "steer", {
      id,
      key,
      instruction,
    })) as { state: Record<string, unknown>; wake: Wake };
    this.#broadcast(id, { kind: "steer_queued", key, text: instruction });
    await this.arm(res.wake);
    return res;
  }

  async cancel(id: string): Promise<{ state: Record<string, unknown>; wake: Wake }> {
    await this.arm({ ...(await this.wake()), active: true });
    // Commit Settled(Cancelled) FIRST so CAS fencing rejects any returning in-flight turn,
    // then immediately abort the active fetch/tool AbortController!
    const res = (await invokeDracula(this.#host(), "cancel", { id })) as {
      state: Record<string, unknown>;
      wake: Wake;
    };
    this.#driveAbort?.abort("cancelled");
    this.ctx.storage.sql.exec("DELETE FROM dracula_steer_inbox WHERE run_id = ?", id);
    this.#broadcast(id, { kind: "cancelled" });
    await this.arm(res.wake);
    return res;
  }

  async status(
    id: string,
  ): Promise<{
    state: Record<string, unknown>;
    wake: Wake;
    sqliteBytes: number;
    storage: StorageStats;
  }> {
    const res = (await invokeDracula(this.#host(), "status", { id })) as {
      state: Record<string, unknown>;
      wake: Wake;
    };
    const storage = this.stats();
    return { ...res, sqliteBytes: storage.databaseSize, storage };
  }

  async history(conversation: string): Promise<unknown[]> {
    return (await invokeDracula(this.#host(), "history", { conversation })) as unknown[];
  }

  async waitIdle(): Promise<void> {
    if (this.#driving) await this.#driving;
  }

  async resume(): Promise<void> {
    const current = await this.wake();
    await this.arm({ ...current, active: true });
    await this.#kickDrive();
  }

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Dracula ConversationDO", { status: 200 });
  }
}

function routerStub(env: DraculaEnv) {
  return env.ROUTER.get(env.ROUTER.idFromName("global"));
}

export default {
  async fetch(request: Request, env: DraculaEnv): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (url.pathname === "/" && request.method === "GET") {
        return new Response(UI_HTML, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname === "/api/health" && request.method === "GET") {
        const useExternal = Boolean(env.OPENAI_API_KEY);
        return Response.json({
          ok: true,
          app: "dracula-lokl-lite",
          format: 3,
          backend: useExternal ? "openai-compatible" : env.AI ? "workers-ai" : "unconfigured",
          model: env.MODEL_ID || (useExternal ? "gpt-4o-mini" : DEFAULT_WORKERS_AI_MODEL),
          mcpServers: parseMcpServers(env.MCP_SERVERS_JSON).map((s) => s.id),
          wasmPool: invokeDracula.stats(),
        });
      }

      if (url.pathname === "/api/threads" && request.method === "GET") {
        const threads = await routerStub(env).listThreads(50);
        return Response.json({ threads });
      }

      // /api/threads/:threadId/...
      if (parts[0] === "api" && parts[1] === "threads" && parts[2]) {
        const threadId = decodeURIComponent(parts[2]);
        const stub = env.AGENTS.get(env.AGENTS.idFromName(threadId));

        if (parts[3] === "live") {
          return stub.fetch(request);
        }

        if (request.method === "GET" && parts[3] === "history") {
          const history = await stub.history(threadId);
          const storage = await stub.stats();
          return Response.json({ threadId, history, storage });
        }

        if (request.method === "POST" && parts[3] === "messages") {
          const body = (await request.json()) as {
            input: unknown;
            key?: string;
            agent?: Record<string, unknown>;
            expires_at_ms?: number | null;
            reasoning_effort?: "low" | "medium" | "high" | null;
            when_busy?: "reject" | "steer";
            wait?: boolean;
          };
          const key = body.key || `msg-${crypto.randomUUID()}`;
          const res = await stub.submit({
            agent: body.agent,
            conversation: threadId,
            key,
            input: body.input,
            expires_at_ms: body.expires_at_ms ?? null,
            reasoningEffort: body.reasoning_effort ?? null,
            whenBusy: body.when_busy ?? "steer",
          });
          if (body.wait) {
            await stub.waitIdle();
          }
          const st = await stub.status(res.id);
          const title = typeof body.input === "string" ? body.input.slice(0, 80) : threadId;
          await routerStub(env).recordThread({
            id: threadId,
            title,
            last_run_id: res.id,
            status: describePhase(st.state),
            incrementMessages: !res.steered,
          });
          return Response.json({
            id: res.id,
            steered: Boolean(res.steered),
            state: st.state,
            wake: st.wake,
            sqliteBytes: st.sqliteBytes,
            storage: st.storage,
          });
        }

        if (parts[3] === "runs" && parts[4]) {
          const runId = decodeURIComponent(parts[4]);
          if (request.method === "GET" && !parts[5]) {
            const st = await stub.status(runId);
            await routerStub(env).recordThread({
              id: threadId,
              last_run_id: runId,
              status: describePhase(st.state),
            });
            return Response.json(st);
          }
          if (request.method === "POST" && parts[5] === "resolve") {
            const body = (await request.json()) as {
              call_id: string;
              child_id?: string;
              resolution: Record<string, unknown>;
              wait?: boolean;
            };
            if (body.child_id) {
              await stub.resolveChild(runId, body.child_id, body.call_id, body.resolution);
            } else {
              await stub.resolve(runId, body.call_id, body.resolution);
            }
            if (body.wait) await stub.waitIdle();
            const st = await stub.status(runId);
            await routerStub(env).recordThread({
              id: threadId,
              last_run_id: runId,
              status: describePhase(st.state),
            });
            return Response.json(st);
          }
          if (request.method === "POST" && parts[5] === "steer") {
            const body = (await request.json()) as { key?: string; instruction: string };
            const res = await stub.steer(runId, body.key || `steer-${Date.now()}`, body.instruction);
            return Response.json(res);
          }
          if (request.method === "POST" && parts[5] === "cancel") {
            const res = await stub.cancel(runId);
            await routerStub(env).recordThread({
              id: threadId,
              last_run_id: runId,
              status: "cancelled",
            });
            return Response.json(res);
          }
        }
      }

      return Response.json({ error: "not found" }, { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message }, { status: 500 });
    }
  },
};
