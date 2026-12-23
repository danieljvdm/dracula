// Razor-thin Cloudflare Worker + Durable Object transport for the Blood/Wasm Coding Agent.
// All agent orchestration, virtual Git workspace, coding tools, unified diff generation,
// and GFM Markdown rendering run inside `coding_agent.wasm`.
import { DurableObject } from "cloudflare:workers";
import codingAgentWasm from "./coding_agent.wasm";
import { runModelFetch, type LiveStreamDelta, type ScriptedStep, type ScriptState } from "./provider.ts";
import { RouterDO } from "./router-do.ts";
import {
  createDraculaRuntime as createCodingRuntime,
  initDraculaSchema as initSchema,
  readDraculaStorageStats as readStorageStats,
  type DraculaStorageStats as StorageStats,
} from "../../../../sdk/src/shim.ts";
import { UI_HTML } from "./ui.ts";

export { RouterDO };
export type { ScriptedStep };

export const HEARTBEAT_MS = 60_000;
const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const WORKERS_AI_BASE_URL = "https://workers-ai.internal/v1";

const invokeWasm = createCodingRuntime(codingAgentWasm);

export interface Wake {
  readonly active: boolean;
  readonly at: number | null;
}

export interface CodingAgentEnv {
  readonly AGENTS: DurableObjectNamespace<CodingAgentDO>;
  readonly ROUTER: DurableObjectNamespace<RouterDO>;
  readonly AI?: Ai;
  readonly MODEL_ID?: string;
  readonly SCOUT_MODEL_ID?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_BASE_URL?: string;
  readonly GITHUB_TOKEN?: string;
}

function defaultAgentCfg(env: CodingAgentEnv, reasoningEffort: string | null = null) {
  const useExternal = Boolean(env.OPENAI_API_KEY);
  const model = env.MODEL_ID || (useExternal ? "deepseek/deepseek-v4.1-flash-1214" : DEFAULT_WORKERS_AI_MODEL);
  const baseUrl = useExternal ? (env.OPENAI_BASE_URL || "https://openrouter.ai/api/v1") : WORKERS_AI_BASE_URL;
  return {
    model,
    scout_model: env.SCOUT_MODEL_ID || model,
    route: JSON.stringify({ api: "Llama", base_url: baseUrl }),
    reasoning_effort: reasoningEffort,
  };
}

function isAllowedPublicGitHubUrl(url: string): boolean {
  return (
    url.startsWith("https://api.github.com/repos/") ||
    url.startsWith("https://raw.githubusercontent.com/")
  );
}

/** Resolve default_branch + ref SHAs via Git smart HTTP (no GitHub REST API rate limit). */
async function fetchGitRefs(
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<{ defaultBranch: string; headSha: string; refs: Map<string, string> }> {
  const resp = await fetch(`https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`, {
    headers: { "user-agent": "git/2.45.0" },
    signal,
  });
  if (!resp.ok) throw new Error(`Git info/refs HTTP ${resp.status}`);
  const text = await resp.text();
  const refs = new Map<string, string>();
  let defaultBranch = "main";
  let headSha = "";
  const symMatch = text.match(/symref=HEAD:refs\/heads\/([^\s\0]+)/);
  if (symMatch) defaultBranch = symMatch[1];
  for (const line of text.split("\n")) {
    const m = line.match(/^[0-9a-f]{4}([0-9a-f]{40}) ([^\s\0]+)/);
    if (!m) continue;
    const [, sha, refName] = m;
    if (refName === "HEAD" && !headSha) headSha = sha;
    refs.set(refName, sha);
    if (refName.startsWith("refs/heads/")) refs.set(refName.slice("refs/heads/".length), sha);
    if (refName.startsWith("refs/tags/")) refs.set(refName.slice("refs/tags/".length), sha);
  }
  return { defaultBranch, headSha: headSha || refs.get(defaultBranch) || defaultBranch, refs };
}

/** Parse a gzipped GitHub codeload tarball into a Git-trees-compatible file manifest (no API rate limit). */
async function fetchCodeloadTree(
  owner: string,
  repo: string,
  gitRef: string,
  signal?: AbortSignal,
): Promise<string> {
  const info = await fetchGitRefs(owner, repo, signal);
  const resolvedSha = info.refs.get(gitRef) ?? (gitRef === "HEAD" ? info.headSha : gitRef);
  const resp = await fetch(
    `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(resolvedSha)}`,
    { headers: { "user-agent": "dracula-coding-agent/0.1" }, signal },
  );
  if (!resp.ok || !resp.body) throw new Error(`GitHub archive HTTP ${resp.status}`);

  const ds = new DecompressionStream("gzip");
  const decompressed = await new Response(resp.body.pipeThrough(ds)).arrayBuffer();
  const bytes = new Uint8Array(decompressed);
  const dec = new TextDecoder();
  const tree: Array<{ path: string; type: string; size: number }> = [];
  let paxPath: string | null = null;
  let offset = 0;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const readStr = (start: number, len: number) => {
      let end = start;
      while (end < start + len && header[end] !== 0) end += 1;
      return dec.decode(header.subarray(start, end));
    };
    const name = readStr(0, 100);
    const sizeOct = readStr(124, 12).trim();
    const size = sizeOct ? Number.parseInt(sizeOct, 8) || 0 : 0;
    const typeFlag = header[156];
    const prefix = readStr(345, 155);
    const fullPath = paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = null;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;

    if (typeFlag === 120 /* 'x' PAX extended header */ && dataEnd <= bytes.length) {
      const pax = dec.decode(bytes.subarray(dataStart, dataEnd));
      const pm = pax.match(/\d+ path=([^\n]+)\n/);
      if (pm) paxPath = pm[1];
    } else if (typeFlag === 48 /* '0' */ || typeFlag === 0) {
      const slash = fullPath.indexOf("/");
      const rel = slash >= 0 ? fullPath.slice(slash + 1) : fullPath;
      if (rel && !rel.endsWith("/")) {
        tree.push({ path: rel, type: "blob", size });
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return JSON.stringify({ sha: resolvedSha, tree });
}

export class CodingAgentDO extends DurableObject<CodingAgentEnv> {
  #offset = 0;
  #driving: Promise<void> | null = null;
  #driveAbort: AbortController | null = null;
  #activeRunId: string | null = null;
  readonly hanging = Promise.withResolvers<void>();

  constructor(ctx: DurableObjectState, env: CodingAgentEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + HEARTBEAT_MS;
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
      initSchema(ctx.storage);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS coding_steer_inbox (
          run_id TEXT NOT NULL,
          steer_key TEXT NOT NULL,
          instruction TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (run_id, steer_key)
        )
      `);
      this.#offset = ctx.storage.kv.get<number>("dracula_clock_offset") ?? 0;
      await this.arm(await this.wake());
    });
  }

  now(): number {
    return Date.now() + this.#offset;
  }

  advance(ms: number): void {
    this.#offset += ms;
    this.ctx.storage.kv.put("dracula_clock_offset", this.#offset);
  }

  scriptModel(steps: ScriptedStep[]): void {
    this.ctx.storage.kv.put("dracula_test_script", { steps, next: 0 } satisfies ScriptState);
  }

  scriptHttp(fixtures: Record<string, string>): void {
    this.ctx.storage.kv.put("dracula_http_fixtures", fixtures);
  }

  stats(): StorageStats {
    return readStorageStats(this.ctx.storage);
  }

  #broadcast(runId: string, event: unknown): void {
    const payload = JSON.stringify({ runId, event });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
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
        if (ev?.kind === "model_started") liveStreamed = false;
        if (liveStreamed && (ev?.kind === "text_delta" || ev?.kind === "reasoning_delta")) return;
        this.#broadcast(runId, event);
      },
      modelFetch: (req: { url: string; body: Uint8Array; timeoutMs: number; maxBytes: number }) =>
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
      httpGet: async (req: { url: string; maxBytes: number }): Promise<string> => {
        const fixtures = this.ctx.storage.kv.get<Record<string, string>>("dracula_http_fixtures");
        if (fixtures && req.url in fixtures) {
          return fixtures[req.url];
        }
        if (!isAllowedPublicGitHubUrl(req.url)) {
          throw new Error(`Blocked non-GitHub URL: ${req.url}`);
        }
        if (!this.env.GITHUB_TOKEN) {
          // Avoid shared-IP api.github.com 60 req/hr rate limits by resolving public repos
          // directly via Git smart HTTP + codeload.github.com tarballs.
          const repoMatch = req.url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?]+)$/);
          if (repoMatch) {
            const info = await fetchGitRefs(repoMatch[1], repoMatch[2], signal);
            return JSON.stringify({ default_branch: info.defaultBranch, description: "" });
          }
          const treeMatch = req.url.match(
            /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^?]+)\?recursive=1$/,
          );
          if (treeMatch) {
            return await fetchCodeloadTree(
              treeMatch[1],
              treeMatch[2],
              decodeURIComponent(treeMatch[3]),
              signal,
            );
          }
        }
        const headers: Record<string, string> = {
          "user-agent": "dracula-coding-agent/0.1",
          accept: req.url.startsWith("https://api.github.com/")
            ? "application/vnd.github+json"
            : "text/plain",
        };
        if (this.env.GITHUB_TOKEN) {
          headers.authorization = `Bearer ${this.env.GITHUB_TOKEN}`;
        }
        const resp = await fetch(req.url, { headers, signal });
        if (!resp.ok) {
          const body = (await resp.text()).slice(0, 240);
          throw new Error(`GitHub HTTP ${resp.status}: ${body}`);
        }
        const text = await resp.text();
        if (text.length > req.maxBytes) {
          return text.slice(0, req.maxBytes);
        }
        return text;
      },
    };
  }

  async wake(): Promise<Wake> {
    return invokeWasm<Wake>(this.#host(), "wake", {});
  }

  async arm(wake: Wake): Promise<void> {
    const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
    const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at - this.#offset;
    const at =
      heartbeat === undefined || sleep === undefined
        ? (heartbeat ?? sleep)
        : Math.min(heartbeat, sleep);
    try {
      if (at === undefined) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(at);
    } catch {
      this.ctx.abort("Alarm write failed");
    }
  }

  async #drainSteerInbox(): Promise<boolean> {
    const rows = [
      ...this.ctx.storage.sql
        .exec("SELECT run_id, steer_key, instruction FROM coding_steer_inbox ORDER BY created_at_ms ASC")
        .raw(),
    ];
    if (rows.length === 0) return false;
    let applied = false;
    for (const [runIdRaw, keyRaw, instRaw] of rows) {
      const runId = String(runIdRaw);
      const key = String(keyRaw);
      try {
        await invokeWasm(this.#host(), "steer", { id: runId, key, instruction: String(instRaw) });
        applied = true;
      } catch {}
      this.ctx.storage.sql.exec(
        "DELETE FROM coding_steer_inbox WHERE run_id = ? AND steer_key = ?",
        runId,
        key,
      );
    }
    return applied;
  }

  #kickDrive(cfg: ReturnType<typeof defaultAgentCfg>): Promise<void> {
    if (this.#driving) return this.#driving;
    this.ctx.storage.kv.put("dracula_last_cfg", cfg);
    const task = this.#driveLoop(cfg)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Stale")) console.error("coding-agent drive error:", err);
      })
      .finally(() => {
        if (this.#driving === task) this.#driving = null;
        this.#driveAbort = null;
      });
    this.#driving = task;
    return task;
  }

  async #driveLoop(cfg: ReturnType<typeof defaultAgentCfg>): Promise<void> {
    for (let pass = 0; pass < 8; pass += 1) {
      await this.#drainSteerInbox();
      const abort = new AbortController();
      this.#driveAbort = abort;
      let wake: Wake;
      try {
        const res = await invokeWasm<{ wake: Wake }>(this.#host(abort.signal), "drive_all", {
          cfg,
          limit: 16,
        });
        wake = res.wake;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          wake = await this.wake();
          await this.arm(wake);
          if (!wake.active) return;
          continue;
        }
        throw err;
      } finally {
        if (this.#driveAbort === abort) this.#driveAbort = null;
      }
      if (await this.#drainSteerInbox()) {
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
    await this.arm({ ...(await this.wake()), active: true });
    const cfg =
      this.ctx.storage.kv.get<ReturnType<typeof defaultAgentCfg>>("dracula_last_cfg") ??
      defaultAgentCfg(this.env);
    await this.#kickDrive(cfg);
  }

  async checkout(params: { repo: string; git_ref?: string; path_prefix?: string; preload_files?: number }) {
    const res = await invokeWasm(this.#host(), "checkout", {
      repo: params.repo,
      git_ref: params.git_ref ?? "",
      path_prefix: params.path_prefix ?? "",
      preload_files: params.preload_files ?? 12,
    });
    this.#broadcast("workspace", { kind: "workspace_updated" });
    return res;
  }

  async workspace() {
    return invokeWasm(this.#host(), "workspace", {});
  }

  async readFile(path: string) {
    return invokeWasm(this.#host(), "read_file", { path });
  }

  async revertFile(path: string) {
    const res = await invokeWasm(this.#host(), "revert_file", { path });
    this.#broadcast("workspace", { kind: "workspace_updated" });
    return res;
  }

  async renderMarkdown(markdown: string) {
    return invokeWasm<{ html: string }>(this.#host(), "render_md", { markdown });
  }

  async threadView(conversation: string) {
    const view = await invokeWasm<Record<string, unknown>>(this.#host(), "thread_view", { conversation });
    const wake = await this.wake();
    return { ...view, wake, storage: this.stats(), wasmPool: invokeWasm.stats() };
  }

  async submit(params: {
    conversation: string;
    key: string;
    input: unknown;
    reasoningEffort?: string | null;
    whenBusy?: "reject" | "steer";
    drive?: boolean;
  }) {
    const cfg = defaultAgentCfg(this.env, params.reasoningEffort ?? null);
    this.ctx.storage.kv.put("dracula_last_cfg", cfg);
    await this.arm({ ...(await this.wake()), active: true });
    try {
      const res = await invokeWasm<{ id: string; wake: Wake }>(this.#host(), "submit", {
        cfg,
        conversation: params.conversation,
        key: params.key,
        input: params.input,
        expires_at_ms: null,
      });
      this.#activeRunId = res.id;
      await this.arm(res.wake);
      if (params.drive !== false && res.wake.active) this.#kickDrive(cfg);
      return { ...res, steered: false };
    } catch (err) {
      const drac = (err as { dracula?: { Agent?: { "0"?: string } } })?.dracula;
      if (drac?.Agent?.["0"] === "Busy" && params.whenBusy === "steer") {
        const openRow = this.ctx.storage.sql
          .exec(
            "SELECT id FROM agent_records WHERE collection = 'runs' AND bucket = ? AND done = 0 ORDER BY rowid DESC LIMIT 1",
            params.conversation,
          )
          .raw()
          .next().value;
        if (openRow) {
          const activeId = String(openRow[0]);
          const instruction = typeof params.input === "string" ? params.input : JSON.stringify(params.input);
          const steered = await this.steer(activeId, params.key, instruction);
          return { id: activeId, wake: steered.wake, steered: true };
        }
      }
      throw err;
    }
  }

  async resolve(id: string, callId: string, resolution: Record<string, unknown>) {
    await this.arm({ ...(await this.wake()), active: true });
    const res = await invokeWasm<{ state: Record<string, unknown>; wake: Wake }>(this.#host(), "resolve", {
      id,
      call_id: callId,
      resolution,
    });
    await this.arm(res.wake);
    if (res.wake.active) {
      const cfg =
        this.ctx.storage.kv.get<ReturnType<typeof defaultAgentCfg>>("dracula_last_cfg") ??
        defaultAgentCfg(this.env);
      this.#kickDrive(cfg);
    }
    return res;
  }

  async steer(id: string, key: string, instruction: string) {
    if (this.#driving) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO coding_steer_inbox (run_id, steer_key, instruction, created_at_ms) VALUES (?, ?, ?, ?)",
        id,
        key,
        instruction,
        this.now(),
      );
      this.#broadcast(id, { kind: "steer_queued", text: instruction });
      return invokeWasm<{ state: Record<string, unknown>; wake: Wake }>(this.#host(), "status", { id });
    }
    const res = await invokeWasm<{ state: Record<string, unknown>; wake: Wake }>(this.#host(), "steer", {
      id,
      key,
      instruction,
    });
    this.#broadcast(id, { kind: "steer_queued", text: instruction });
    await this.arm(res.wake);
    return res;
  }

  async cancel(id: string) {
    const res = await invokeWasm<{ state: Record<string, unknown>; wake: Wake }>(this.#host(), "cancel", { id });
    this.#driveAbort?.abort("cancelled");
    this.ctx.storage.sql.exec("DELETE FROM coding_steer_inbox WHERE run_id = ?", id);
    this.#broadcast(id, { kind: "cancelled" });
    await this.arm(res.wake);
    return res;
  }

  async status(id: string) {
    return invokeWasm<{ state: Record<string, unknown>; wake: Wake }>(this.#host(), "status", { id });
  }

  async waitIdle(): Promise<void> {
    if (this.#driving) await this.#driving;
  }

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("Dracula CodingAgentDO", { status: 200 });
  }
}

function routerStub(env: CodingAgentEnv) {
  return env.ROUTER.get(env.ROUTER.idFromName("global"));
}

export default {
  async fetch(request: Request, env: CodingAgentEnv): Promise<Response> {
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
          app: "dracula-coding-agent",
          engine: "blood-wasm32-jspi",
          backend: useExternal ? "openai-compatible" : env.AI ? "workers-ai" : "unconfigured",
          model: env.MODEL_ID || (useExternal ? "deepseek/deepseek-v4.1-flash-1214" : DEFAULT_WORKERS_AI_MODEL),
          wasmPool: invokeWasm.stats(),
        });
      }

      if (url.pathname === "/api/threads" && request.method === "GET") {
        return Response.json({ threads: await routerStub(env).list(40) });
      }

      if (parts[0] === "api" && parts[1] === "threads" && parts[2]) {
        const threadId = decodeURIComponent(parts[2]);
        const stub = env.AGENTS.get(env.AGENTS.idFromName(threadId));

        if (parts[3] === "live") return stub.fetch(request);

        if (request.method === "GET" && parts[3] === "view") {
          return Response.json(await stub.threadView(threadId));
        }

        if (request.method === "POST" && parts[3] === "checkout") {
          const body = (await request.json()) as {
            repo: string;
            git_ref?: string;
            path_prefix?: string;
            preload_files?: number;
          };
          const summary = (await stub.checkout(body)) as { repo?: string };
          await routerStub(env).record({ id: threadId, repo: summary.repo ?? body.repo, status: "ready" });
          return Response.json({ summary, view: await stub.threadView(threadId) });
        }

        if (request.method === "GET" && parts[3] === "file") {
          const path = url.searchParams.get("path") ?? "";
          return Response.json(await stub.readFile(path));
        }

        if (request.method === "POST" && parts[3] === "revert") {
          const body = (await request.json()) as { path: string };
          await stub.revertFile(body.path);
          return Response.json(await stub.threadView(threadId));
        }

        if (request.method === "POST" && parts[3] === "messages") {
          const body = (await request.json()) as {
            input: string;
            key?: string;
            reasoning_effort?: string | null;
            when_busy?: "reject" | "steer";
            wait?: boolean;
          };
          const res = await stub.submit({
            conversation: threadId,
            key: body.key || `msg-${crypto.randomUUID()}`,
            input: body.input,
            reasoningEffort: body.reasoning_effort ?? null,
            whenBusy: body.when_busy ?? "steer",
          });
          if (body.wait) await stub.waitIdle();
          const view = (await stub.threadView(threadId)) as {
            active_phase?: string;
            workspace?: { meta?: { owner?: string; repo?: string } | null };
          };
          const repoLabel = view.workspace?.meta?.owner
            ? `${view.workspace.meta.owner}/${view.workspace.meta.repo}`
            : undefined;
          await routerStub(env).record({
            id: threadId,
            title: body.input.slice(0, 72),
            repo: repoLabel,
            status: view.active_phase ?? "running",
          });
          return Response.json({ id: res.id, steered: res.steered, view });
        }

        if (parts[3] === "runs" && parts[4]) {
          const runId = decodeURIComponent(parts[4]);
          if (request.method === "POST" && parts[5] === "resolve") {
            const body = (await request.json()) as {
              call_id: string;
              resolution: Record<string, unknown>;
              wait?: boolean;
            };
            await stub.resolve(runId, body.call_id, body.resolution);
            if (body.wait) await stub.waitIdle();
            return Response.json(await stub.threadView(threadId));
          }
          if (request.method === "POST" && parts[5] === "steer") {
            const body = (await request.json()) as { instruction: string; key?: string };
            await stub.steer(runId, body.key || `steer-${Date.now()}`, body.instruction);
            return Response.json(await stub.threadView(threadId));
          }
          if (request.method === "POST" && parts[5] === "cancel") {
            await stub.cancel(runId);
            await routerStub(env).record({ id: threadId, status: "cancelled" });
            return Response.json(await stub.threadView(threadId));
          }
        }
      }

      return Response.json({ error: "not found" }, { status: 404 });
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
};
