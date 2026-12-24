// Minimal, zero-dependency Cloudflare Durable Object host controller for Blood Wasm (`dracula.wasm`
// or custom Blood-native Wasm modules). Owns only the platform boundary: DO alarm arming,
// credential-bearing streaming model `fetch()`, Workers AI fallback, durable mid-drive steer queue,
// and plugin tool dispatch. All agent state and scheduling live in Blood.
import type { CompiledAgent } from "./config.ts";
import {
  createDraculaRuntime,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaLayerCallRequest,
  type DraculaRuntime,
  type DraculaSqlStorage,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";

const dec = new TextDecoder();
const DEFAULT_HEARTBEAT_MS = 60_000;
const STEER_INBOX_KEY = "dracula_steer_inbox";
const LAST_EXTRA_KEY = "dracula_last_extra";

const runtimeByModule = new WeakMap<WebAssembly.Module, DraculaRuntime>();

export type DraculaWasmSource = WebAssembly.Module | (() => Promise<WebAssembly.Module>);

export function getDraculaRuntimeStats(
  wasm?: WebAssembly.Module,
): { readonly pooled: number; readonly memory: readonly number[] } {
  const rt = wasm ? runtimeByModule.get(wasm) : undefined;
  return rt ? rt.stats() : { pooled: 0, memory: [] };
}

async function getRuntime(wasm: DraculaWasmSource): Promise<DraculaRuntime> {
  const mod = typeof wasm === "function" ? await wasm() : wasm;
  let rt = runtimeByModule.get(mod);
  if (!rt) {
    rt = createDraculaRuntime(mod);
    runtimeByModule.set(mod, rt);
  }
  return rt;
}

export interface DraculaWakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

export interface DraculaSpanRecord {
  readonly name: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id?: string | null;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly ok: boolean;
  readonly error?: string | null;
  readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

export type DraculaSignalDelivery =
  | "Delivered"
  | "Duplicate"
  | "Closed"
  | "NotFound"
  | { readonly Invalid: { readonly "0": string } };

export interface DraculaModelFetchRequest {
  readonly url: string;
  readonly body: Uint8Array;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly onDelta: (kind: "text_delta" | "reasoning_delta", text: string) => void;
}

export interface DraculaHttpGetRequest {
  readonly url: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface DraculaKvStorage {
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

export interface DraculaHostStorage extends DraculaSqlStorage {
  readonly kv?: DraculaKvStorage;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number): Promise<void>;
  deleteAlarm?(): Promise<void>;
}

export interface DraculaSubmitParams {
  readonly conversation: string;
  readonly key: string;
  readonly input: unknown;
  readonly expiresAtMs?: number | null;
  readonly traceparent?: string | null;
  readonly whenBusy?: "reject" | "steer";
  readonly drive?: boolean;
  readonly clockOffsetMs?: number;
  readonly extra?: unknown;
}

export interface DraculaHostOptions {
  readonly storage: DraculaHostStorage;
  readonly wasm: DraculaWasmSource;
  readonly agent?: CompiledAgent;
  readonly apiKey?: () => string | undefined;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly buildSubmitPayload?: (params: {
    readonly conversation: string;
    readonly key: string;
    readonly input: unknown;
    readonly expiresAtMs: number | null;
    readonly traceparent: string | null;
    readonly whenBusy: "reject" | "steer";
    readonly extra?: unknown;
  }) => Record<string, unknown>;
  readonly buildDrivePayload?: (extra?: unknown) => Record<string, unknown>;
  readonly modelFetch?: (req: DraculaModelFetchRequest) => Promise<string | Uint8Array>;
  readonly httpGet?: (req: DraculaHttpGetRequest) => Promise<string>;
  readonly hostCaps?: () => number;
  readonly layerCall?: (req: DraculaLayerCallRequest) => Promise<unknown>;
  readonly onEvent?: (runId: string, event: Record<string, unknown>) => void;
  readonly onSpan?: (span: DraculaSpanRecord) => void;
}

interface PendingSteer {
  readonly id: string;
  readonly key: string;
  readonly instruction: string;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Stream an OpenAI-compatible chat/responses endpoint, forwarding live text & reasoning deltas. */
export async function defaultModelFetch(
  req: DraculaModelFetchRequest,
  apiKey?: string,
): Promise<string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const signal = req.signal ? AbortSignal.any([timeoutSignal, req.signal]) : timeoutSignal;
  const resp = await fetch(req.url, { method: "POST", headers, body: req.body, signal });
  if (!resp.ok) {
    throw new Error(`Model HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  }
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

/** Adapt Cloudflare Workers AI (`env.AI`) into OpenAI SSE frames for Blood's parser. */
export async function workersAiModelFetch(
  ai: { run(model: string, input: Record<string, unknown>): Promise<unknown> } | undefined,
  req: DraculaModelFetchRequest,
): Promise<string> {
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

export class DraculaHost {
  private readonly opts: DraculaHostOptions;
  private runtimePromise?: Promise<DraculaRuntime>;
  private driving: Promise<void> | null = null;
  private driveAbort: AbortController | null = null;
  private activeRunId: string | null = null;
  private memSteers: PendingSteer[] = [];

  constructor(opts: DraculaHostOptions) {
    this.opts = opts;
    initDraculaSchema(opts.storage);
  }

  private getRuntime(): Promise<DraculaRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = getRuntime(this.opts.wasm);
    }
    return this.runtimePromise;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private loadPendingSteers(): PendingSteer[] {
    if (this.opts.storage.kv) {
      return this.opts.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
    }
    return this.memSteers;
  }

  private savePendingSteers(list: PendingSteer[]): void {
    if (this.opts.storage.kv) {
      this.opts.storage.kv.put(STEER_INBOX_KEY, list);
    } else {
      this.memSteers = list;
    }
  }

  private queueSteer(steer: PendingSteer): void {
    const list = this.loadPendingSteers();
    if (list.some((s) => s.id === steer.id && s.key === steer.key)) return;
    this.savePendingSteers([...list, steer]);
  }

  private clearSteers(runId: string): void {
    const list = this.loadPendingSteers();
    if (list.length === 0) return;
    this.savePendingSteers(list.filter((s) => s.id !== runId));
  }

  private async drainSteers(): Promise<boolean> {
    const pending = this.loadPendingSteers();
    if (pending.length === 0) return false;
    this.savePendingSteers([]);
    const rt = await this.getRuntime();
    let applied = false;
    for (const item of pending) {
      try {
        await rt(this.callbacks(), "steer", item);
        applied = true;
      } catch {}
    }
    return applied;
  }

  private callbacks(signal?: AbortSignal) {
    let liveStreamed = false;
    return {
      storage: this.opts.storage,
      now: () => this.now(),
      monoNs: () => performance.now() * 1_000_000,
      onProgress: (runId: string, raw: unknown) => {
        this.activeRunId = runId;
        const ev = (raw ?? {}) as Record<string, unknown>;
        if (ev.kind === "trace_span" && ev.span) {
          this.opts.onSpan?.(ev.span as DraculaSpanRecord);
          return;
        }
        if (ev.kind === "model_started") liveStreamed = false;
        if (liveStreamed && (ev.kind === "text_delta" || ev.kind === "reasoning_delta")) return;
        this.opts.onEvent?.(runId, ev);
      },
      modelFetch: async (req: {
        readonly url: string;
        readonly body: Uint8Array;
        readonly timeoutMs: number;
        readonly maxBytes: number;
      }) => {
        const onDelta = (kind: "text_delta" | "reasoning_delta", text: string) => {
          liveStreamed = true;
          this.opts.onEvent?.(this.activeRunId ?? "live", { kind, text, live: true });
        };
        if (this.opts.modelFetch) {
          return this.opts.modelFetch({ ...req, signal, onDelta });
        }
        return defaultModelFetch({ ...req, signal, onDelta }, this.opts.apiKey?.());
      },
      httpGet: this.opts.httpGet
        ? (req: { readonly url: string; readonly maxBytes: number }) =>
            this.opts.httpGet!({ ...req, signal })
        : undefined,
      hostCaps: this.opts.hostCaps,
      layerCall: this.opts.layerCall,
      toolExec: this.opts.agent
        ? async (req: DraculaToolExecRequest): Promise<DraculaToolExecResponse> => {
            const agent = this.opts.agent!;
            for (const plugin of agent.plugins) {
              const check = await plugin.beforeTool?.(req);
              if (check?.block) {
                return { kind: "failed", value: `blocked: ${check.block}` };
              }
            }
            const tool = agent.tools.get(req.name);
            if (!tool) {
              return { kind: "rejected", reason: `unknown tool: ${req.name}` };
            }
            return await tool.execute(req.arguments, req);
          }
        : undefined,
    };
  }

  /** Invoke any op on the underlying Blood Wasm module through the shared pooled runtime. */
  async call<T = unknown>(op: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    const rt = await this.getRuntime();
    return rt<T>(this.callbacks(signal), op, payload);
  }

  async runtimeStats(): Promise<{ readonly pooled: number; readonly memory: readonly number[] }> {
    const rt = await this.getRuntime();
    return rt.stats();
  }

  async wake(): Promise<DraculaWakeSchedule> {
    return this.call<DraculaWakeSchedule>("wake", {});
  }

  async arm(wake: DraculaWakeSchedule, clockOffsetMs = 0): Promise<void> {
    const heartbeatMs = this.opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const heartbeat = wake.active ? Date.now() + heartbeatMs : undefined;
    const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at - clockOffsetMs;
    const at =
      heartbeat === undefined || sleep === undefined
        ? (heartbeat ?? sleep)
        : Math.min(heartbeat, sleep);
    if (at === undefined) {
      await this.opts.storage.deleteAlarm?.();
    } else {
      await this.opts.storage.setAlarm?.(at);
    }
  }

  private buildDrivePayload(extra?: unknown): Record<string, unknown> {
    const resolvedExtra = extra ?? this.opts.storage.kv?.get(LAST_EXTRA_KEY);
    if (this.opts.buildDrivePayload) {
      return this.opts.buildDrivePayload(resolvedExtra);
    }
    if (!this.opts.agent) {
      throw new Error("DraculaHost requires either `agent` or `buildDrivePayload`");
    }
    return { agents: [this.opts.agent.binding], limit: 16 };
  }

  private kickDrive(clockOffsetMs = 0, extra?: unknown): Promise<void> {
    if (extra !== undefined) this.opts.storage.kv?.put(LAST_EXTRA_KEY, extra);
    if (this.driving) return this.driving;
    const task = this.driveLoop(clockOffsetMs, extra)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Stale")) console.error("dracula drive error:", err);
      })
      .finally(() => {
        if (this.driving === task) this.driving = null;
        this.driveAbort = null;
      });
    this.driving = task;
    return task;
  }

  private async driveLoop(clockOffsetMs: number, extra?: unknown): Promise<void> {
    const rt = await this.getRuntime();
    const payload = this.buildDrivePayload(extra);
    for (let pass = 0; pass < 8; pass += 1) {
      await this.drainSteers();
      const abort = new AbortController();
      this.driveAbort = abort;
      let wake: DraculaWakeSchedule;
      try {
        const res = await rt<{ readonly wake: DraculaWakeSchedule }>(
          this.callbacks(abort.signal),
          "drive_all",
          payload,
        );
        wake = res.wake;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          wake = await this.wake();
          await this.arm(wake, clockOffsetMs);
          if (!wake.active) return;
          continue;
        }
        throw err;
      } finally {
        if (this.driveAbort === abort) this.driveAbort = null;
      }
      if (await this.drainSteers()) {
        const nextWake = await this.wake();
        await this.arm(nextWake, clockOffsetMs);
        if (nextWake.active) continue;
        return;
      }
      await this.arm(wake, clockOffsetMs);
      return;
    }
  }

  async submit(
    params: DraculaSubmitParams,
  ): Promise<{ readonly id: string; readonly wake: DraculaWakeSchedule; readonly steered: boolean }> {
    const whenBusy = params.whenBusy ?? "reject";
    const clockOffsetMs = params.clockOffsetMs ?? 0;
    if (params.extra !== undefined) this.opts.storage.kv?.put(LAST_EXTRA_KEY, params.extra);

    // If a turn is actively in flight and the caller wants to steer on busy, queue the steer
    // cleanly against the active run without racing the in-flight model call's revision.
    if (this.driving && whenBusy === "steer") {
      const active = await this.call<{ readonly id: string | null }>("active_run", {
        conversation: params.conversation,
      });
      if (active.id) {
        const instruction = typeof params.input === "string" ? params.input : JSON.stringify(params.input);
        const steered = await this.steer(active.id, params.key, instruction);
        return { id: active.id, wake: steered.wake, steered: true };
      }
    }

    await this.arm({ ...(await this.wake()), active: true }, clockOffsetMs);
    const payload = this.opts.buildSubmitPayload
      ? this.opts.buildSubmitPayload({
          conversation: params.conversation,
          key: params.key,
          input: params.input,
          expiresAtMs: params.expiresAtMs ?? null,
          traceparent: params.traceparent ?? null,
          whenBusy,
          extra: params.extra,
        })
      : {
          agent: this.opts.agent?.binding,
          conversation: params.conversation,
          key: params.key,
          input: params.input,
          expires_at_ms: params.expiresAtMs ?? null,
          traceparent: params.traceparent ?? null,
          when_busy: whenBusy,
        };

    const res = await this.call<{
      readonly id: string;
      readonly wake: DraculaWakeSchedule;
      readonly steered?: boolean;
    }>("submit", payload);
    this.activeRunId = res.id;
    await this.arm(res.wake, clockOffsetMs);
    if (res.steered) {
      const instruction = typeof params.input === "string" ? params.input : JSON.stringify(params.input);
      this.opts.onEvent?.(res.id, { kind: "steer_queued", text: instruction });
    }
    if (params.drive !== false && res.wake.active) {
      void this.kickDrive(clockOffsetMs, params.extra);
    }
    return { id: res.id, wake: res.wake, steered: Boolean(res.steered) };
  }

  async steer(
    id: string,
    key: string,
    instruction: string,
  ): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    if (this.driving) {
      this.queueSteer({ id, key, instruction });
      this.opts.onEvent?.(id, { kind: "steer_queued", text: instruction });
      return this.status(id);
    }
    const res = await this.call<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      "steer",
      { id, key, instruction },
    );
    this.opts.onEvent?.(id, { kind: "steer_queued", text: instruction });
    await this.arm(res.wake);
    return res;
  }

  async resolve(
    id: string,
    callId: string,
    resolution: Record<string, unknown>,
    clockOffsetMs = 0,
  ): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    await this.arm({ ...(await this.wake()), active: true }, clockOffsetMs);
    const res = await this.call<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      "resolve",
      { id, call_id: callId, resolution },
    );
    await this.arm(res.wake, clockOffsetMs);
    if (res.wake.active) void this.kickDrive(clockOffsetMs);
    return res;
  }

  async deliverSignal(
    id: string,
    name: string,
    key: string,
    value: unknown,
    clockOffsetMs = 0,
  ): Promise<{ readonly delivery: DraculaSignalDelivery; readonly wake: DraculaWakeSchedule }> {
    const res = await this.call<{ readonly delivery: DraculaSignalDelivery; readonly wake: DraculaWakeSchedule }>(
      "deliver_signal",
      { id, name, key, value },
    );
    await this.arm(res.wake, clockOffsetMs);
    if (res.wake.active) void this.kickDrive(clockOffsetMs);
    return res;
  }

  async cancel(id: string): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    const res = await this.call<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      "cancel",
      { id },
    );
    this.driveAbort?.abort("cancelled");
    this.clearSteers(id);
    this.opts.onEvent?.(id, { kind: "cancelled" });
    await this.arm(res.wake);
    return res;
  }

  async status(id: string): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    return this.call<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      "status",
      { id },
    );
  }

  async history(conversation: string): Promise<readonly unknown[]> {
    return this.call<readonly unknown[]>("history", { conversation });
  }

  async onAlarm(clockOffsetMs = 0): Promise<void> {
    await this.arm({ ...(await this.wake()), active: true }, clockOffsetMs);
    await this.kickDrive(clockOffsetMs);
  }

  async waitIdle(): Promise<void> {
    if (this.driving) await this.driving;
  }

  storageStats(): DraculaStorageStats {
    return readDraculaStorageStats(this.opts.storage);
  }
}
