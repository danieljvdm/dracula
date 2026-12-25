// Cloudflare Durable Objects runtime for `@dracula/effect` (Blood wasm32 + JSPI).
// Provides:
// - `storageFromState`: adapts a Cloudflare `DurableObjectState` into `@dracula/effect` `Storage`
// - `workersAi`: adapts Cloudflare Workers AI (`env.AI`) into `@dracula/effect` `Model`
// - `toDurableObject`: zero-boilerplate Cloudflare `DurableObject` class factory from an Effect Layer
import { DurableObject } from "cloudflare:workers";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import {
  Model,
  Storage,
  type AgentRuntime,
  type DraculaSqlStorage,
  type ModelFetchRequest,
  type ResolutionInput,
  type StorageService,
  type SubmitParams,
  type WasmSource,
} from "@dracula/effect";

const dec = new TextDecoder();
const DEFAULT_HEARTBEAT_MS = 60_000;

export interface CloudflareStorageOptions {
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly wasm?: WasmSource;
  readonly httpGet?: StorageService["httpGet"];
}

/** Adapt a native Cloudflare `DurableObjectState` into a `@dracula/effect` `Storage` Layer. */
export function storageFromState(
  ctx: DurableObjectState,
  options: CloudflareStorageOptions = {},
): Layer.Layer<Storage> {
  const storage = ctx.storage as unknown as DraculaSqlStorage & {
    readonly kv?: { get<T = unknown>(k: string): T | undefined; put(k: string, v: unknown): void };
    getAlarm(): Promise<number | null>;
    setAlarm(t: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };

  return Storage.layer({
    sql: storage,
    kv: storage.kv,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    now: options.now,
    wasm: options.wasm,
    httpGet: options.httpGet,
    getAlarm: () => storage.getAlarm(),
    setAlarm: (at) => storage.setAlarm(at),
    deleteAlarm: () => storage.deleteAlarm(),
    broadcast: (runId, event) => {
      const payload = JSON.stringify({ runId, event });
      for (const ws of ctx.getWebSockets()) {
        try {
          ws.send(payload);
        } catch {}
      }
    },
  });
}

interface WorkersAiLike {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Adapt Cloudflare Workers AI (`env.AI`) into a `@dracula/effect` `Model` Layer. */
export function workersAi(
  ai: WorkersAiLike | undefined,
  opts: { readonly model: string },
): Layer.Layer<Model> {
  return Model.layer({
    config: {
      model: opts.model,
      baseUrl: "https://workers-ai.internal/v1",
      api: "Llama",
    },
    fetch: (req: ModelFetchRequest) =>
      Effect.tryPromise(async () => {
        if (!ai) throw new Error("Workers AI binding missing");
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
      }),
  });
}

/**
 * Create a standard Cloudflare `DurableObject` class from a `@dracula/effect` `Agent.Service`
 * and its Effect `Layer` — no `extends`, no `override`, no `bindEffectAgent`.
 */
export function toDurableObject<
  I,
  TEnv = Record<string, unknown>,
  E = never,
  Input = unknown,
  Output = unknown,
>(
  agentTag: Context.Service<I, AgentRuntime<Input, Output>>,
  layer:
    | Layer.Layer<I, E, Storage>
    | ((env: TEnv, ctx: DurableObjectState) => Layer.Layer<I, E, Storage>),
  options: CloudflareStorageOptions = {},
) {
  return class DraculaCloudflareDO extends DurableObject<TEnv> {
    readonly #runtime: ManagedRuntime.ManagedRuntime<I, E>;

    constructor(ctx: DurableObjectState, env: TEnv) {
      super(ctx, env);
      const userLayer = typeof layer === "function" ? layer(env, ctx) : layer;
      const fullLayer = Layer.provide(userLayer, storageFromState(ctx, options));
      this.#runtime = ManagedRuntime.make(fullLayer);

      void ctx.blockConcurrencyWhile(async () => {
        const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
        const fallback = Date.now() + heartbeatMs;
        const current = await ctx.storage.getAlarm();
        if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
        await this.#runtime.runPromise(
          Effect.gen(function* () {
            const agent = yield* agentTag;
            const w = yield* agent.wake;
            yield* agent.arm(w);
          }),
        );
      });
    }

    override async alarm(): Promise<void> {
      await this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.onAlarm()));
    }

    override async fetch(request: Request): Promise<Response> {
      if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: client });
      }
      return new Response("DraculaDO", { status: 200 });
    }

    wake() {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.wake));
    }

    submit(params: SubmitParams<Input>) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.submit(params)));
    }

    steer(id: string, key: string, instruction: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.steer(id, key, instruction)));
    }

    resolve(id: string, callId: string, resolution: ResolutionInput) {
      return this.#runtime.runPromise(
        Effect.flatMap(agentTag, (a) => a.resolve(id, callId, resolution)),
      );
    }

    deliverSignal(id: string, name: string, key: string, value: unknown) {
      return this.#runtime.runPromise(
        Effect.flatMap(agentTag, (a) => a.deliverSignal(id, name, key, value)),
      );
    }

    cancel(id: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.cancel(id)));
    }

    status(id: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.status(id)));
    }

    outcome(id: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.outcome(id)));
    }

    output(id: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.output(id)));
    }

    history(conversation: string) {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.history(conversation)));
    }

    waitIdle() {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.waitIdle));
    }

    stats() {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.storageStats));
    }

    wasmStats() {
      return this.#runtime.runPromise(Effect.flatMap(agentTag, (a) => a.wasmStats));
    }
  };
}
