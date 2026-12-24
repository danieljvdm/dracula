// Ready-to-subclass Cloudflare Durable Object base class for Dracula (Blood wasm32 + JSPI).
// Handles fallback alarms, schema setup, WebSocket progress streaming, Workers AI fallback,
// durable mid-drive steering, and pooled Wasm execution so app DOs stay purely declarative.
import { DurableObject } from "cloudflare:workers";
import type { CompiledAgent } from "./config.ts";
import {
  DraculaHost,
  defaultModelFetch,
  getDraculaRuntimeStats,
  workersAiModelFetch,
  type DraculaHttpGetRequest,
  type DraculaModelFetchRequest,
  type DraculaSignalDelivery,
  type DraculaSpanRecord,
  type DraculaSubmitParams,
  type DraculaWakeSchedule,
  type DraculaWasmSource,
} from "./host.ts";
import type { DraculaLayerCallRequest, DraculaStorageStats } from "./shim.ts";

export { defaultModelFetch, getDraculaRuntimeStats, workersAiModelFetch };
export type {
  DraculaHttpGetRequest,
  DraculaModelFetchRequest,
  DraculaSignalDelivery,
  DraculaSpanRecord,
  DraculaStorageStats,
  DraculaSubmitParams,
  DraculaWakeSchedule,
};

const DEFAULT_HEARTBEAT_MS = 60_000;

interface WorkersAiLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export abstract class DraculaDO<TEnv = Record<string, unknown>> extends DurableObject<TEnv> {
  #host?: DraculaHost;

  constructor(ctx: DurableObjectState, env: TEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + this.heartbeatMs();
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
      await this.host.arm(await this.host.wake());
    });
  }

  /** Blood Wasm module for this Durable Object (e.g. `@dracula/cloudflare/wasm` or a custom Blood app). */
  protected abstract wasm(): DraculaWasmSource;

  /** Agent configuration for the default `dracula.wasm` runtime. */
  protected agent(): CompiledAgent | undefined {
    return undefined;
  }

  /** Custom per-call config object for Blood-native Wasm apps (passed as `cfg` to `submit` / `drive_all`). */
  protected wasmConfig(_options?: Record<string, unknown>): unknown {
    return undefined;
  }

  /** Bearer token for external OpenAI-compatible endpoints (defaults to `env.OPENAI_API_KEY`). */
  protected apiKey(): string | undefined {
    const rec = this.env as Record<string, unknown> | undefined;
    return typeof rec?.OPENAI_API_KEY === "string" ? rec.OPENAI_API_KEY : undefined;
  }

  protected heartbeatMs(): number {
    return DEFAULT_HEARTBEAT_MS;
  }

  protected now(): number {
    return Date.now();
  }

  protected modelFetch(req: DraculaModelFetchRequest): Promise<string | Uint8Array> {
    if (req.url.startsWith("https://workers-ai.internal/")) {
      const ai = (this.env as { AI?: WorkersAiLike } | undefined)?.AI;
      return workersAiModelFetch(ai, req);
    }
    return defaultModelFetch(req, this.apiKey());
  }

  protected httpGet?: (req: DraculaHttpGetRequest) => Promise<string>;

  protected hostCaps(): number {
    return 0;
  }

  protected layerCall?: (req: DraculaLayerCallRequest) => Promise<unknown>;

  protected onSpan(_span: DraculaSpanRecord): void {}

  protected onEvent(runId: string, event: Record<string, unknown>): void {
    this.broadcast(runId, event);
  }

  protected get host(): DraculaHost {
    if (!this.#host) {
      const customWasm = this.wasm();
      const compiledAgent = this.agent();
      this.#host = new DraculaHost({
        storage: this.ctx.storage,
        wasm: customWasm,
        agent: compiledAgent,
        heartbeatMs: this.heartbeatMs(),
        now: () => this.now(),
        apiKey: () => this.apiKey(),
        modelFetch: (req) => this.modelFetch(req),
        httpGet: this.httpGet ? (req) => this.httpGet!(req) : undefined,
        hostCaps: () => this.hostCaps(),
        layerCall: this.layerCall ? (req) => this.layerCall!(req) : undefined,
        onEvent: (runId, ev) => this.onEvent(runId, ev),
        onSpan: (span) => this.onSpan(span),
        buildSubmitPayload: compiledAgent
          ? undefined
          : (p) => ({
              cfg: p.extra ?? this.wasmConfig(),
              conversation: p.conversation,
              key: p.key,
              input: p.input,
              expires_at_ms: p.expiresAtMs,
              when_busy: p.whenBusy,
            }),
        buildDrivePayload: compiledAgent
          ? undefined
          : (extra) => ({
              cfg: extra ?? this.wasmConfig(),
              limit: 16,
            }),
      });
    }
    return this.#host;
  }

  protected callWasm<T = unknown>(op: string, payload: unknown = {}): Promise<T> {
    return this.host.call<T>(op, payload);
  }

  protected broadcast(runId: string, event: unknown): void {
    const payload = JSON.stringify({ runId, event });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {}
    }
  }

  override async alarm(): Promise<void> {
    await this.host.onAlarm();
  }

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("DraculaDO", { status: 200 });
  }

  wake(): Promise<DraculaWakeSchedule> {
    return this.host.wake();
  }

  submit(
    params: Omit<DraculaSubmitParams, "extra"> & { readonly configOptions?: Record<string, unknown> },
  ): Promise<{ readonly id: string; readonly wake: DraculaWakeSchedule; readonly steered: boolean }> {
    const extra = this.agent() ? undefined : this.wasmConfig(params.configOptions);
    return this.host.submit({ ...params, extra });
  }

  steer(id: string, key: string, instruction: string) {
    return this.host.steer(id, key, instruction);
  }

  resolve(id: string, callId: string, resolution: Record<string, unknown>) {
    return this.host.resolve(id, callId, resolution);
  }

  deliverSignal(id: string, name: string, key: string, value: unknown) {
    return this.host.deliverSignal(id, name, key, value);
  }

  cancel(id: string) {
    return this.host.cancel(id);
  }

  status(id: string) {
    return this.host.status(id);
  }

  history(conversation: string) {
    return this.host.history(conversation);
  }

  waitIdle(): Promise<void> {
    return this.host.waitIdle();
  }

  stats(): DraculaStorageStats {
    return this.host.storageStats();
  }

  wasmStats() {
    return this.host.runtimeStats();
  }
}
