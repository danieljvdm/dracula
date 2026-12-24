// Lightweight Cloudflare Durable Object base class for Blood-native custom `.wasm` apps
// (like `coding_agent.wasm`) that compile their agent, tools, and UI directly in Blood.
// Imports zero `effect` or `dracula.wasm` bytes so custom Wasm Workers stay minimal.
import { DurableObject } from "cloudflare:workers";
import {
  createDraculaRuntime,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaRuntime,
  type DraculaStorageStats,
} from "../../effect/src/shim.ts";

const dec = new TextDecoder();
const DEFAULT_HEARTBEAT_MS = 60_000;
const STEER_INBOX_KEY = "dracula_steer_inbox";
const LAST_EXTRA_KEY = "dracula_last_extra";

const runtimeByModule = new WeakMap<WebAssembly.Module, DraculaRuntime>();

export function getWasmRuntimeStats(
  wasm?: WebAssembly.Module,
): { readonly pooled: number; readonly memory: readonly number[] } {
  const rt = wasm ? runtimeByModule.get(wasm) : undefined;
  return rt ? rt.stats() : { pooled: 0, memory: [] };
}

function getRuntime(mod: WebAssembly.Module): DraculaRuntime {
  let rt = runtimeByModule.get(mod);
  if (!rt) {
    rt = createDraculaRuntime(mod);
    runtimeByModule.set(mod, rt);
  }
  return rt;
}

export interface WasmWakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

export interface WasmHttpGetRequest {
  readonly url: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface WasmModelFetchRequest {
  readonly url: string;
  readonly body: Uint8Array;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly onDelta: (kind: "text_delta" | "reasoning_delta", text: string) => void;
}

interface PendingSteer {
  readonly id: string;
  readonly key: string;
  readonly instruction: string;
}

interface WorkersAiLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function openAiFetch(req: WasmModelFetchRequest, apiKey?: string): Promise<string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const signal = req.signal ? AbortSignal.any([timeoutSignal, req.signal]) : timeoutSignal;
  const resp = await fetch(req.url, { method: "POST", headers, body: req.body, signal });
  if (!resp.ok) throw new Error(`Model HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  if (!resp.body) return resp.text();

  const reader = resp.body.getReader();
  let full = "";
  let lineBuf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = dec.decode(value, { stream: true });
    full += chunk;
    if (full.length > req.maxBytes) {
      await reader.cancel();
      throw new Error("model response exceeded wire cap");
    }
    lineBuf += chunk;
    let nl = lineBuf.indexOf("\n");
    while (nl >= 0) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line.startsWith("data:") && line !== "data: [DONE]") {
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as {
            choices?: Array<{ delta?: { content?: string; reasoning?: string; reasoning_content?: string } }>;
          };
          const delta = parsed.choices?.[0]?.delta;
          const reasoning = delta?.reasoning ?? delta?.reasoning_content;
          if (reasoning) req.onDelta("reasoning_delta", reasoning);
          if (delta?.content) req.onDelta("text_delta", delta.content);
        } catch {}
      }
      nl = lineBuf.indexOf("\n");
    }
  }
  return full;
}

async function workersAiFetch(ai: WorkersAiLike | undefined, req: WasmModelFetchRequest): Promise<string> {
  if (!ai) throw new Error("Workers AI binding missing and no external API key configured");
  const parsed = JSON.parse(dec.decode(req.body)) as {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    tools?: unknown[];
  };
  const res = (await ai.run(parsed.model, {
    messages: parsed.messages,
    ...(parsed.tools ? { tools: parsed.tools } : {}),
  })) as {
    response?: string;
    tool_calls?: Array<{ name: string; arguments?: Record<string, unknown> }>;
  };
  let sse = "";
  if (res.tool_calls?.length) {
    for (let i = 0; i < res.tool_calls.length; i += 1) {
      const c = res.tool_calls[i];
      sse += sseFrame({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: i,
                  id: `wai_${Date.now()}_${i}`,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    }
    sse += sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    const text = res.response ?? "";
    if (text) req.onDelta("text_delta", text);
    sse += sseFrame({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
    sse += sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  }
  sse += sseFrame({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } });
  sse += "data: [DONE]\n\n";
  return sse;
}

export abstract class DraculaWasmDO<TEnv = Record<string, unknown>> extends DurableObject<TEnv> {
  #driving: Promise<void> | null = null;
  #driveAbort: AbortController | null = null;
  #activeRunId: string | null = null;

  constructor(ctx: DurableObjectState, env: TEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + this.heartbeatMs();
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
      initDraculaSchema(ctx.storage);
      await this.#arm(await this.wake());
    });
  }

  protected abstract wasm(): WebAssembly.Module;
  protected abstract wasmConfig(options?: Record<string, unknown>): unknown;

  protected apiKey(): string | undefined {
    const rec = this.env as Record<string, unknown> | undefined;
    return typeof rec?.OPENAI_API_KEY === "string" ? rec.OPENAI_API_KEY : undefined;
  }

  protected heartbeatMs(): number {
    return DEFAULT_HEARTBEAT_MS;
  }

  protected httpGet?: (req: WasmHttpGetRequest) => Promise<string>;

  #callbacks(signal?: AbortSignal) {
    let liveStreamed = false;
    return {
      storage: this.ctx.storage,
      now: () => Date.now(),
      monoNs: () => performance.now() * 1_000_000,
      onProgress: (runId: string, raw: unknown) => {
        this.#activeRunId = runId;
        const ev = (raw ?? {}) as Record<string, unknown>;
        if (ev.kind === "model_started") liveStreamed = false;
        if (liveStreamed && (ev.kind === "text_delta" || ev.kind === "reasoning_delta")) return;
        this.broadcast(runId, ev);
      },
      modelFetch: (req: {
        readonly url: string;
        readonly body: Uint8Array;
        readonly timeoutMs: number;
        readonly maxBytes: number;
      }) => {
        const full: WasmModelFetchRequest = {
          ...req,
          signal,
          onDelta: (kind, text) => {
            liveStreamed = true;
            this.broadcast(this.#activeRunId ?? "live", { kind, text, live: true });
          },
        };
        if (req.url.startsWith("https://workers-ai.internal/")) {
          return workersAiFetch((this.env as { AI?: WorkersAiLike } | undefined)?.AI, full);
        }
        return openAiFetch(full, this.apiKey());
      },
      httpGet: this.httpGet
        ? (req: { readonly url: string; readonly maxBytes: number }) => this.httpGet!({ ...req, signal })
        : undefined,
    };
  }

  protected callWasm<T = unknown>(op: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    return getRuntime(this.wasm())<T>(this.#callbacks(signal), op, payload);
  }

  protected broadcast(runId: string, event: unknown): void {
    const payload = JSON.stringify({ runId, event });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
    }
  }

  async #arm(wake: WasmWakeSchedule): Promise<void> {
    const heartbeat = wake.active ? Date.now() + this.heartbeatMs() : undefined;
    const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at;
    const at =
      heartbeat === undefined || sleep === undefined
        ? (heartbeat ?? sleep)
        : Math.min(heartbeat, sleep);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  async #drainSteers(): Promise<boolean> {
    const pending = this.ctx.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
    if (pending.length === 0) return false;
    this.ctx.storage.kv.put(STEER_INBOX_KEY, []);
    let applied = false;
    for (const item of pending) {
      try {
        await this.callWasm("steer", item);
        applied = true;
      } catch {}
    }
    return applied;
  }

  #kickDrive(cfg?: unknown): Promise<void> {
    if (cfg !== undefined) this.ctx.storage.kv.put(LAST_EXTRA_KEY, cfg);
    if (this.#driving) return this.#driving;
    const resolvedCfg = cfg ?? this.ctx.storage.kv.get(LAST_EXTRA_KEY) ?? this.wasmConfig();
    const task = this.#driveLoop(resolvedCfg)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Stale")) console.error("dracula wasm drive error:", err);
      })
      .finally(() => {
        if (this.#driving === task) this.#driving = null;
        this.#driveAbort = null;
      });
    this.#driving = task;
    return task;
  }

  async #driveLoop(cfg: unknown): Promise<void> {
    for (let pass = 0; pass < 8; pass += 1) {
      await this.#drainSteers();
      const abort = new AbortController();
      this.#driveAbort = abort;
      let wake: WasmWakeSchedule;
      try {
        const res = await this.callWasm<{ readonly wake: WasmWakeSchedule }>(
          "drive_all",
          { cfg, limit: 16 },
          abort.signal,
        );
        wake = res.wake;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          wake = await this.wake();
          await this.#arm(wake);
          if (!wake.active) return;
          continue;
        }
        throw err;
      } finally {
        if (this.#driveAbort === abort) this.#driveAbort = null;
      }
      if (await this.#drainSteers()) {
        const nextWake = await this.wake();
        await this.#arm(nextWake);
        if (nextWake.active) continue;
        return;
      }
      await this.#arm(wake);
      return;
    }
  }

  override async alarm(): Promise<void> {
    await this.#arm({ ...(await this.wake()), active: true });
    await this.#kickDrive();
  }

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("DraculaWasmDO", { status: 200 });
  }

  wake(): Promise<WasmWakeSchedule> {
    return this.callWasm<WasmWakeSchedule>("wake", {});
  }

  async submit(params: {
    readonly conversation: string;
    readonly key: string;
    readonly input: unknown;
    readonly expiresAtMs?: number | null;
    readonly whenBusy?: "reject" | "steer";
    readonly drive?: boolean;
    readonly configOptions?: Record<string, unknown>;
  }) {
    const whenBusy = params.whenBusy ?? "reject";
    const cfg = this.wasmConfig(params.configOptions);
    this.ctx.storage.kv.put(LAST_EXTRA_KEY, cfg);

    if (this.#driving && whenBusy === "steer") {
      const active = await this.callWasm<{ readonly id: string | null }>("active_run", {
        conversation: params.conversation,
      });
      if (active.id) {
        const instruction =
          typeof params.input === "string" ? params.input : JSON.stringify(params.input);
        const steered = await this.steer(active.id, params.key, instruction);
        return { id: active.id, wake: steered.wake, steered: true };
      }
    }

    await this.#arm({ ...(await this.wake()), active: true });
    const res = await this.callWasm<{
      readonly id: string;
      readonly wake: WasmWakeSchedule;
      readonly steered?: boolean;
    }>("submit", {
      cfg,
      conversation: params.conversation,
      key: params.key,
      input: params.input,
      expires_at_ms: params.expiresAtMs ?? null,
      when_busy: whenBusy,
    });
    this.#activeRunId = res.id;
    await this.#arm(res.wake);
    if (res.steered) {
      const instruction =
        typeof params.input === "string" ? params.input : JSON.stringify(params.input);
      this.broadcast(res.id, { kind: "steer_queued", text: instruction });
    }
    if (params.drive !== false && res.wake.active) void this.#kickDrive(cfg);
    return { id: res.id, wake: res.wake, steered: Boolean(res.steered) };
  }

  async steer(id: string, key: string, instruction: string) {
    if (this.#driving) {
      const list = this.ctx.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
      if (!list.some((s) => s.id === id && s.key === key)) {
        this.ctx.storage.kv.put(STEER_INBOX_KEY, [...list, { id, key, instruction }]);
      }
      this.broadcast(id, { kind: "steer_queued", text: instruction });
      return this.status(id);
    }
    const res = await this.callWasm<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
      "steer",
      { id, key, instruction },
    );
    this.broadcast(id, { kind: "steer_queued", text: instruction });
    await this.#arm(res.wake);
    return res;
  }

  async resolve(id: string, callId: string, resolution: Record<string, unknown>) {
    await this.#arm({ ...(await this.wake()), active: true });
    const res = await this.callWasm<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
      "resolve",
      { id, call_id: callId, resolution },
    );
    await this.#arm(res.wake);
    if (res.wake.active) void this.#kickDrive();
    return res;
  }

  async cancel(id: string) {
    const res = await this.callWasm<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
      "cancel",
      { id },
    );
    this.#driveAbort?.abort("cancelled");
    const list = this.ctx.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
    if (list.length > 0) this.ctx.storage.kv.put(STEER_INBOX_KEY, list.filter((s) => s.id !== id));
    this.broadcast(id, { kind: "cancelled" });
    await this.#arm(res.wake);
    return res;
  }

  status(id: string) {
    return this.callWasm<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
      "status",
      { id },
    );
  }

  async waitIdle(): Promise<void> {
    if (this.#driving) await this.#driving;
  }

  stats(): DraculaStorageStats {
    return readDraculaStorageStats(this.ctx.storage);
  }

  wasmStats() {
    return getRuntime(this.wasm()).stats();
  }
}
