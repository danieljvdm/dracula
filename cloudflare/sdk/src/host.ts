// Minimal, zero-dependency Cloudflare Durable Object host controller for Blood `dracula.wasm`.
// Owns only the Cloudflare platform boundary: DO alarm arming, credential-bearing model `fetch()`,
// WebSocket progress broadcast, and plugin tool dispatch. All durable state lives in Blood.
import type { CompiledAgent } from "./config.ts";
import {
  createDraculaRuntime,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaRuntime,
  type DraculaSqlStorage,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";
import { loadDraculaWasm } from "./wasm-loader.ts";

const dec = new TextDecoder();
const DEFAULT_HEARTBEAT_MS = 60_000;

let sharedRuntimePromise: Promise<DraculaRuntime> | undefined;

async function getRuntime(explicitWasm?: WebAssembly.Module): Promise<DraculaRuntime> {
  if (explicitWasm) return createDraculaRuntime(explicitWasm);
  if (!sharedRuntimePromise) {
    sharedRuntimePromise = loadDraculaWasm().then((mod) => createDraculaRuntime(mod));
  }
  return sharedRuntimePromise;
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

export interface DraculaHostOptions {
  readonly storage: DraculaSqlStorage & {
    getAlarm?(): Promise<number | null>;
    setAlarm?(scheduledTime: number): Promise<void>;
    deleteAlarm?(): Promise<void>;
  };
  readonly agent: CompiledAgent;
  readonly apiKey?: () => string | undefined;
  readonly wasm?: WebAssembly.Module;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly modelFetch?: (req: {
    readonly url: string;
    readonly body: Uint8Array;
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
    readonly onDelta: (kind: "text_delta" | "reasoning_delta", text: string) => void;
  }) => Promise<string | Uint8Array>;
  readonly onEvent?: (runId: string, event: Record<string, unknown>) => void;
  readonly onSpan?: (span: DraculaSpanRecord) => void;
}

async function defaultModelFetch(
  req: {
    readonly url: string;
    readonly body: Uint8Array;
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
    readonly onDelta: (kind: "text_delta" | "reasoning_delta", text: string) => void;
  },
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

export class DraculaHost {
  private readonly opts: DraculaHostOptions;
  private runtimePromise?: Promise<DraculaRuntime>;
  private driving: Promise<void> | null = null;
  private driveAbort: AbortController | null = null;
  private activeRunId: string | null = null;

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
      toolExec: async (req: DraculaToolExecRequest): Promise<DraculaToolExecResponse> => {
        for (const plugin of this.opts.agent.plugins) {
          const check = await plugin.beforeTool?.(req);
          if (check?.block) {
            return { kind: "failed", value: `blocked: ${check.block}` };
          }
        }
        const tool = this.opts.agent.tools.get(req.name);
        if (!tool) {
          return { kind: "rejected", reason: `unknown tool: ${req.name}` };
        }
        return await tool.execute(req.arguments, req);
      },
    };
  }

  async wake(): Promise<DraculaWakeSchedule> {
    const rt = await this.getRuntime();
    return rt<DraculaWakeSchedule>(this.callbacks(), "wake", {});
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

  private kickDrive(clockOffsetMs = 0): Promise<void> {
    if (this.driving) return this.driving;
    const task = this.driveLoop(clockOffsetMs)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Stale")) throw err;
      })
      .finally(() => {
        if (this.driving === task) this.driving = null;
        this.driveAbort = null;
      });
    this.driving = task;
    return task;
  }

  private async driveLoop(clockOffsetMs: number): Promise<void> {
    const rt = await this.getRuntime();
    for (let pass = 0; pass < 8; pass += 1) {
      const abort = new AbortController();
      this.driveAbort = abort;
      try {
        const res = await rt<{ readonly wake: DraculaWakeSchedule }>(
          this.callbacks(abort.signal),
          "drive_all",
          { agents: [this.opts.agent.binding], limit: 16 },
        );
        await this.arm(res.wake, clockOffsetMs);
        return;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          const w = await this.wake();
          await this.arm(w, clockOffsetMs);
          if (!w.active) return;
          continue;
        }
        throw err;
      } finally {
        if (this.driveAbort === abort) this.driveAbort = null;
      }
    }
  }

  async submit(params: {
    readonly conversation: string;
    readonly key: string;
    readonly input: unknown;
    readonly expiresAtMs?: number | null;
    readonly traceparent?: string | null;
    readonly drive?: boolean;
    readonly clockOffsetMs?: number;
  }): Promise<{ readonly id: string; readonly wake: DraculaWakeSchedule }> {
    const rt = await this.getRuntime();
    const res = await rt<{ readonly id: string; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
      "submit",
      {
        agent: this.opts.agent.binding,
        conversation: params.conversation,
        key: params.key,
        input: params.input,
        expires_at_ms: params.expiresAtMs ?? null,
        traceparent: params.traceparent ?? null,
      },
    );
    this.activeRunId = res.id;
    await this.arm(res.wake, params.clockOffsetMs ?? 0);
    if (params.drive !== false && res.wake.active) {
      void this.kickDrive(params.clockOffsetMs ?? 0);
    }
    return res;
  }

  async steer(id: string, key: string, instruction: string): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    const rt = await this.getRuntime();
    const res = await rt<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
      "steer",
      { id, key, instruction },
    );
    await this.arm(res.wake);
    return res;
  }

  async resolve(
    id: string,
    callId: string,
    resolution: Record<string, unknown>,
    clockOffsetMs = 0,
  ): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    const rt = await this.getRuntime();
    const res = await rt<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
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
    const rt = await this.getRuntime();
    const res = await rt<{ readonly delivery: DraculaSignalDelivery; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
      "deliver_signal",
      { id, name, key, value },
    );
    await this.arm(res.wake, clockOffsetMs);
    if (res.wake.active) void this.kickDrive(clockOffsetMs);
    return res;
  }

  async cancel(id: string): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    const rt = await this.getRuntime();
    const res = await rt<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
      "cancel",
      { id },
    );
    this.driveAbort?.abort("cancelled");
    await this.arm(res.wake);
    return res;
  }

  async status(id: string): Promise<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }> {
    const rt = await this.getRuntime();
    return rt<{ readonly state: Record<string, unknown>; readonly wake: DraculaWakeSchedule }>(
      this.callbacks(),
      "status",
      { id },
    );
  }

  async history(conversation: string): Promise<readonly unknown[]> {
    const rt = await this.getRuntime();
    return rt<readonly unknown[]>(this.callbacks(), "history", { conversation });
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
