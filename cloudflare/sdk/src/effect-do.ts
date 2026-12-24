// Ready-to-subclass Cloudflare Durable Object base class for Effect v4 + Blood Wasm (`dracula.wasm`).
// Subclasses return `{ agent, layer }` from `effectAgent()`; any Blood engine service provided in
// `layer` (`DraculaCompactionStrategy`, `DraculaHooks`, `DraculaAuthorizer`, `DraculaMemory`,
// `DraculaModel`, `DraculaTracer`, `DraculaProgress`) automatically overrides its Blood layer.
import { DurableObject } from "cloudflare:workers";
import type * as Layer from "effect/Layer";
import {
  DraculaEffectHost,
  type DraculaAuthorizer,
  type DraculaCompactionStrategy,
  type DraculaEngineServices,
  type DraculaHooks,
  type DraculaMemory,
  type DraculaModel,
  type DraculaProgress,
  type DraculaTracer,
  type EffectAgentDefinition,
} from "./effect.ts";
import {
  defaultModelFetch,
  workersAiModelFetch,
  type DraculaHttpGetRequest,
  type DraculaModelFetchRequest,
  type DraculaSpanRecord,
  type DraculaSubmitParams,
  type DraculaWakeSchedule,
  type DraculaWasmSource,
} from "./host.ts";
import type { DraculaStorageStats } from "./shim.ts";

export * from "./effect.ts";

const DEFAULT_HEARTBEAT_MS = 60_000;

interface WorkersAiLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export abstract class DraculaEffectDO<
  TEnv = Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  R = any,
  E = unknown,
> extends DurableObject<TEnv> {
  #host?: DraculaEffectHost<R, E>;

  constructor(ctx: DurableObjectState, env: TEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + this.heartbeatMs();
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
      await this.effectHost.arm(await this.effectHost.wake());
    });
  }

  protected abstract effectAgent(): {
    readonly agent: EffectAgentDefinition<R>;
    readonly layer: Layer.Layer<R, E, never>;
  };

  protected wasm(): DraculaWasmSource | undefined {
    return undefined;
  }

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

  protected onSpan(_span: DraculaSpanRecord): void {}

  protected onEvent(runId: string, event: Record<string, unknown>): void {
    this.broadcast(runId, event);
  }

  protected get effectHost(): DraculaEffectHost<R, E> {
    if (!this.#host) {
      const { agent, layer } = this.effectAgent();
      this.#host = new DraculaEffectHost({
        storage: this.ctx.storage,
        agent,
        layer,
        wasm: this.wasm(),
        apiKey: () => this.apiKey(),
        heartbeatMs: this.heartbeatMs(),
        now: () => this.now(),
        modelFetch: (req) => this.modelFetch(req),
        httpGet: this.httpGet ? (req) => this.httpGet!(req) : undefined,
        onEvent: (runId, ev) => this.onEvent(runId, ev),
        onSpan: (span) => this.onSpan(span),
      });
    }
    return this.#host;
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
    await this.effectHost.onAlarm();
  }

  override async fetch(request: Request): Promise<Response> {
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("DraculaEffectDO", { status: 200 });
  }

  wake(): Promise<DraculaWakeSchedule> {
    return this.effectHost.wake();
  }

  submit(params: Omit<DraculaSubmitParams, "extra">) {
    return this.effectHost.submit(params);
  }

  steer(id: string, key: string, instruction: string) {
    return this.effectHost.steer(id, key, instruction);
  }

  resolve(id: string, callId: string, resolution: Record<string, unknown>) {
    return this.effectHost.resolve(id, callId, resolution);
  }

  deliverSignal(id: string, name: string, key: string, value: unknown) {
    return this.effectHost.deliverSignal(id, name, key, value);
  }

  cancel(id: string) {
    return this.effectHost.cancel(id);
  }

  status(id: string) {
    return this.effectHost.status(id);
  }

  history(conversation: string) {
    return this.effectHost.history(conversation);
  }

  waitIdle(): Promise<void> {
    return this.effectHost.waitIdle();
  }

  stats(): Promise<DraculaStorageStats> {
    return this.effectHost.storageStats();
  }
}

export type {
  DraculaAuthorizer,
  DraculaCompactionStrategy,
  DraculaEngineServices,
  DraculaHooks,
  DraculaMemory,
  DraculaModel,
  DraculaProgress,
  DraculaTracer,
};
