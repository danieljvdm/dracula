// Native Alchemy v2 (`@alchemy.run/cloudflare`) Durable Object adapter for `@dracula/effect`
// and Blood-native custom `.wasm` apps (like `coding_agent.wasm`).
//
// Effect-configured agent (`dracula.wasm`):
// ```ts
// export class MyAgentDO extends Cloudflare.DurableObject<MyAgentDO>()(
//   "MyAgentDO",
//   DraculaAlchemy.durableObject(MyAgent, MyAgentLive),
// ) {}
// ```
//
// Blood-native custom Wasm agent (`coding_agent.wasm`):
// ```ts
// export class CodingAgentDO extends Cloudflare.DurableObject<CodingAgentDO>()(
//   "CodingAgentDO",
//   Effect.gen(function* () {
//     const state = yield* DurableObjectState;
//     const apiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"));
//     return DraculaAlchemy.wasmHandlers(state, { wasm: codingAgentWasm, ... });
//   }),
// ) {}
// ```
import type { AIClient } from "@alchemy.run/cloudflare/Workers/AI";
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { upgrade } from "@alchemy.run/cloudflare/Workers/WebSocket";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  createDraculaRuntime,
  initDraculaSchema,
  readDraculaStorageStats,
  Storage,
  streamOpenAiFetch,
  type AgentRuntime,
  type DraculaRuntime,
  type DraculaStorageStats,
  type ModelFetchRequest,
  type ResolutionInput,
  type SubmitParams,
} from "@dracula/effect";
import { storageFromState, type CloudflareStorageOptions } from "./Cloudflare.ts";

const dec = new TextDecoder();
const DEFAULT_HEARTBEAT_MS = 60_000;
const STEER_INBOX_KEY = "dracula_steer_inbox";
const LAST_CFG_KEY = "dracula_last_cfg";

const wasmRuntimePool = new WeakMap<WebAssembly.Module, DraculaRuntime>();

function getPooledWasmRuntime(mod: WebAssembly.Module): DraculaRuntime {
  let rt = wasmRuntimePool.get(mod);
  if (!rt) {
    rt = createDraculaRuntime(mod);
    wasmRuntimePool.set(mod, rt);
  }
  return rt;
}

export function getWasmPoolStats(
  mod?: WebAssembly.Module,
): { readonly pooled: number; readonly memory: readonly number[] } {
  const rt = mod ? wasmRuntimePool.get(mod) : undefined;
  return rt ? rt.stats() : { pooled: 0, memory: [] };
}

/** Adapt Alchemy's `Cloudflare.DurableObjectState` into a `@dracula/effect` `Storage` Layer. */
export function fromDurableObjectState(
  state: DurableObjectState["Service"],
  options: CloudflareStorageOptions = {},
): Layer.Layer<Storage> {
  return storageFromState(state.raw as unknown as globalThis.DurableObjectState, options);
}

/** Layer that automatically reads Alchemy's `Cloudflare.DurableObjectState` from the Effect context. */
export function storageLayer(
  options: CloudflareStorageOptions = {},
): Layer.Layer<Storage, never, DurableObjectState> {
  return Layer.unwrap(
    Effect.map(DurableObjectState, (state) => fromDurableObjectState(state, options)),
  );
}

/** Standard Effect RPC + alarm + WebSocket handlers backed by a Dracula `AgentRuntime`. */
export function agentHandlers<Input = unknown, Output = unknown>(
  agent: AgentRuntime<Input, Output>,
) {
  return {
    fetch: Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const upg = req.headers["upgrade"] ?? "";
      if (upg.toLowerCase() === "websocket") {
        const [response] = yield* upgrade();
        return response;
      }
      return HttpServerResponse.text("Dracula Alchemy DurableObject");
    }),
    alarm: () => agent.onAlarm(),
    wake: () => agent.wake,
    submit: (params: SubmitParams<Input>) => agent.submit(params),
    steer: (id: string, key: string, instruction: string) => agent.steer(id, key, instruction),
    resolve: (id: string, callId: string, resolution: ResolutionInput) =>
      agent.resolve(id, callId, resolution),
    deliverSignal: (id: string, name: string, key: string, value: unknown) =>
      agent.deliverSignal(id, name, key, value),
    cancel: (id: string) => agent.cancel(id),
    status: (id: string) => agent.status(id),
    outcome: (id: string) => agent.outcome(id),
    history: (conversation: string) => agent.history(conversation),
    waitIdle: () => agent.waitIdle,
    stats: () => agent.storageStats,
    wasmStats: () => agent.wasmStats,
  };
}

/**
 * Build the inner per-instance Effect for an Alchemy `Cloudflare.DurableObject`, wiring fallback
 * heartbeat alarms, Blood SQLite schema init, and Dracula's standard RPC + alarm + WebSocket handlers.
 */
export function handlers<
  I,
  E,
  Input = unknown,
  Output = unknown,
  Extra extends Record<string, unknown> = Record<never, never>,
>(
  agentTag: Context.Service<I, AgentRuntime<Input, Output>>,
  agentLayer: Layer.Layer<I, E, Storage>,
  state: DurableObjectState["Service"],
  extra?: Extra | ((agent: AgentRuntime<Input, Output>) => Extra),
  options: CloudflareStorageOptions = {},
) {
  const fullLayer = Layer.provide(agentLayer, fromDurableObjectState(state, options));
  return Effect.gen(function* () {
    const raw = state.raw as unknown as globalThis.DurableObjectState;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const now = yield* Clock.currentTimeMillis;
    const fallback = now + heartbeatMs;
    const current = yield* Effect.promise(() => raw.storage.getAlarm());
    if (current === null || current > fallback) {
      yield* Effect.promise(() => raw.storage.setAlarm(fallback));
    }

    const agent = yield* agentTag;
    const w = yield* agent.wake;
    yield* agent.arm(w);

    const base = agentHandlers(agent);
    const custom = typeof extra === "function" ? extra(agent) : extra;
    return { ...base, ...(custom ?? {}) };
  }).pipe(Effect.provide(fullLayer));
}

/**
 * One-liner two-stage Alchemy `Cloudflare.DurableObject` implementation for `@dracula/effect` agents.
 */
export function durableObject<I, E = never, Input = unknown, Output = unknown>(
  agentTag: Context.Service<I, AgentRuntime<Input, Output>>,
  agentLayer: Layer.Layer<I, E, Storage>,
  options: CloudflareStorageOptions = {},
) {
  return Effect.gen(function* () {
    const state = yield* DurableObjectState;
    return handlers(agentTag, agentLayer, state, undefined, options);
  });
}

// ---------------------------------------------------------------------------
// Blood-native custom `.wasm` Durable Object helpers for Alchemy v2
// ---------------------------------------------------------------------------

export class WorkersAiMissingError extends Schema.TaggedError<WorkersAiMissingError>()(
  "WorkersAiMissingError",
  { message: Schema.String },
) {}

export interface WasmWakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

export interface WasmHttpGetRequest {
  readonly url: string;
  readonly maxBytes: number;
}

export interface WasmSubmitParams {
  readonly conversation: string;
  readonly key: string;
  readonly input: unknown;
  readonly expiresAtMs?: number | null;
  readonly whenBusy?: "reject" | "steer";
  readonly drive?: boolean;
  readonly configOptions?: Record<string, unknown>;
}

export interface WasmContext {
  readonly callWasm: <T = unknown>(op: string, payload?: unknown) => Effect.Effect<T>;
  readonly broadcast: (runId: string, event: unknown) => Effect.Effect<void, never, RuntimeContext>;
  readonly wake: Effect.Effect<WasmWakeSchedule>;
  readonly stats: Effect.Effect<DraculaStorageStats>;
  readonly wasmStats: Effect.Effect<{ readonly pooled: number; readonly memory: readonly number[] }>;
}

export interface WasmHandlersOptions {
  readonly wasm: WebAssembly.Module;
  readonly config: (options?: Record<string, unknown>) => unknown;
  readonly apiKey?: string | Redacted.Redacted;
  readonly ai?: AIClient;
  readonly heartbeatMs?: number;
  readonly httpGet?: (req: WasmHttpGetRequest) => Effect.Effect<string, unknown>;
}

interface PendingSteer {
  readonly id: string;
  readonly key: string;
  readonly instruction: string;
}

const sseFrame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const isStaleStoreError = (err: unknown): boolean => {
  if (!Predicate.isObject(err)) return false;
  const drac = (err as { dracula?: { Store?: { "0"?: unknown } } }).dracula;
  return drac?.Store?.["0"] === "Stale";
};

const runWorkersAiFallback = Effect.fnUntraced(function* (
  ai: AIClient | undefined,
  req: ModelFetchRequest,
) {
  if (!ai) {
    return yield* new WorkersAiMissingError({
      message: "Workers AI binding missing and no external API key configured",
    });
  }
  const parsed = JSON.parse(dec.decode(req.body)) as {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    tools?: unknown[];
  };
  const res = (yield* (ai.run as (model: string, input: Record<string, unknown>) => Effect.Effect<unknown, unknown, RuntimeContext>)(
    parsed.model,
    {
      messages: parsed.messages,
      ...(parsed.tools ? { tools: parsed.tools } : {}),
    },
  )) as {
    response?: string;
    tool_calls?: Array<{ name: string; arguments?: Record<string, unknown> }>;
  };

  const now = yield* Clock.currentTimeMillis;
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
                  id: `wai_${now}_${i}`,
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
});

/**
 * Build the inner per-instance Effect for an Alchemy `Cloudflare.DurableObject` running a
 * Blood-native custom `.wasm` module (such as `coding_agent.wasm`), with optional domain RPCs.
 */
export function wasmHandlers<Extra extends Record<string, unknown> = Record<never, never>>(
  state: DurableObjectState["Service"],
  options: WasmHandlersOptions,
  extra?: (ctx: WasmContext) => Extra,
) {
  return Effect.gen(function* () {
    const raw = state.raw as unknown as globalThis.DurableObjectState;
    const services = yield* Effect.context<RuntimeContext>();
    const runWithServices = Effect.runPromiseWith(services);
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const runtime = getPooledWasmRuntime(options.wasm);

    let drivingFiber: Fiber.Fiber<void, never> | null = null;
    let driveAbort: AbortController | null = null;
    let activeRunId: string | null = null;

    const broadcast = Effect.fnUntraced(function* (runId: string, event: unknown) {
      const payload = JSON.stringify({ runId, event });
      const sockets = yield* state.getWebSockets();
      yield* Effect.forEach(sockets, (ws) => ws.send(payload).pipe(Effect.ignore), {
        discard: true,
      });
    });

    const broadcastBestEffort = (runId: string, event: unknown) => {
      void runWithServices(broadcast(runId, event));
    };

    const callbacks = (signal?: AbortSignal) => {
      let liveStreamed = false;
      return {
        storage: raw.storage,
        now: () => Date.now(),
        monoNs: () => performance.now() * 1_000_000,
        onProgress: (runId: string, evRaw: unknown) => {
          activeRunId = runId;
          const ev = (evRaw ?? {}) as Record<string, unknown>;
          if (ev.kind === "model_started") liveStreamed = false;
          if (liveStreamed && (ev.kind === "text_delta" || ev.kind === "reasoning_delta")) return;
          broadcastBestEffort(runId, ev);
        },
        modelFetch: (req: {
          readonly url: string;
          readonly body: Uint8Array;
          readonly timeoutMs: number;
          readonly maxBytes: number;
        }) => {
          const full: ModelFetchRequest = {
            ...req,
            signal,
            onDelta: (kind, text) => {
              liveStreamed = true;
              broadcastBestEffort(activeRunId ?? "live", { kind, text, live: true });
            },
          };
          const effect = req.url.startsWith("https://workers-ai.internal/")
            ? runWorkersAiFallback(options.ai, full)
            : streamOpenAiFetch(full, options.apiKey).pipe(Effect.provide(FetchHttpClient.layer));
          return runWithServices(effect, { signal });
        },
        httpGet: options.httpGet
          ? (req: { readonly url: string; readonly maxBytes: number }) =>
              runWithServices(options.httpGet!(req), { signal })
          : undefined,
      };
    };

    const callWasmTry = <T = unknown>(op: string, payload: unknown = {}, signal?: AbortSignal) =>
      Effect.tryPromise({
        try: () => runtime<T>(callbacks(signal), op, payload),
        catch: (cause) => cause,
      });

    const callWasm = <T = unknown>(op: string, payload: unknown = {}, signal?: AbortSignal) =>
      callWasmTry<T>(op, payload, signal).pipe(Effect.orDie);

    const readWake = callWasm<WasmWakeSchedule>("wake", {});

    const arm = Effect.fnUntraced(function* (wake: WasmWakeSchedule) {
      const now = yield* Clock.currentTimeMillis;
      const heartbeat = wake.active ? now + heartbeatMs : undefined;
      const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at;
      const at =
        heartbeat === undefined || sleep === undefined
          ? (heartbeat ?? sleep)
          : Math.min(heartbeat, sleep);
      if (at === undefined) {
        yield* state.storage.deleteAlarm();
      } else {
        yield* state.storage.setAlarm(at);
      }
    });

    const drainSteers = Effect.fnUntraced(function* () {
      const pending = state.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
      if (pending.length === 0) return false;
      state.storage.kv.put(STEER_INBOX_KEY, []);
      let applied = false;
      for (const item of pending) {
        const exit = yield* Effect.exit(callWasmTry("steer", item));
        if (Exit.isSuccess(exit)) applied = true;
      }
      return applied;
    });

    const driveLoop = Effect.fnUntraced(function* (cfg: unknown) {
      for (let pass = 0; pass < 8; pass += 1) {
        yield* drainSteers();
        const abort = new AbortController();
        driveAbort = abort;

        const exit = yield* Effect.exit(
          callWasmTry<{ readonly wake: WasmWakeSchedule }>(
            "drive_all",
            { cfg, limit: 16 },
            abort.signal,
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (driveAbort === abort) driveAbort = null;
            }),
          ),
        );

        let wake: WasmWakeSchedule;
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          if (isStaleStoreError(failure)) {
            wake = yield* readWake;
            yield* arm(wake);
            if (!wake.active) return;
            continue;
          }
          if (!Cause.hasInterruptsOnly(exit.cause)) {
            yield* Effect.logError("dracula wasm drive failed", exit.cause);
          }
          return;
        } else {
          wake = exit.value.wake;
        }

        if (yield* drainSteers()) {
          const nextWake = yield* readWake;
          yield* arm(nextWake);
          if (nextWake.active) continue;
          return;
        }
        yield* arm(wake);
        return;
      }
    });

    const kickDrive = Effect.fnUntraced(function* (cfg?: unknown) {
      if (cfg !== undefined) state.storage.kv.put(LAST_CFG_KEY, cfg);
      if (drivingFiber) return drivingFiber;
      const resolvedCfg = cfg ?? state.storage.kv.get(LAST_CFG_KEY) ?? options.config();
      const fiber: Fiber.Fiber<void, never> = yield* Effect.forkDetach(
        driveLoop(resolvedCfg).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (drivingFiber === fiber) drivingFiber = null;
              driveAbort = null;
            }),
          ),
        ),
      );
      drivingFiber = fiber;
      return fiber;
    });

    const steerImpl = Effect.fn("DraculaAlchemy.wasm.steer")(function* (
      id: string,
      key: string,
      instruction: string,
    ) {
      if (drivingFiber) {
        const list = state.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
        if (!list.some((s) => s.id === id && s.key === key)) {
          state.storage.kv.put(STEER_INBOX_KEY, [...list, { id, key, instruction }]);
        }
        yield* broadcast(id, { kind: "steer_queued", text: instruction });
        return yield* callWasm<{
          readonly state: Record<string, unknown>;
          readonly wake: WasmWakeSchedule;
        }>("status", { id });
      }
      const res = yield* callWasm<{
        readonly state: Record<string, unknown>;
        readonly wake: WasmWakeSchedule;
      }>("steer", { id, key, instruction });
      yield* broadcast(id, { kind: "steer_queued", text: instruction });
      yield* arm(res.wake);
      return res;
    });

    // Init schema + fallback alarm + initial wake arming inside Alchemy's blockConcurrencyWhile.
    const now = yield* Clock.currentTimeMillis;
    const fallback = now + heartbeatMs;
    const current = yield* state.storage.getAlarm();
    if (current === null || current > fallback) {
      yield* state.storage.setAlarm(fallback);
    }
    initDraculaSchema(raw.storage);
    yield* arm(yield* readWake);

    const ctx: WasmContext = {
      callWasm: <T = unknown>(op: string, payload: unknown = {}) => callWasm<T>(op, payload),
      broadcast,
      wake: readWake,
      stats: Effect.sync(() => readDraculaStorageStats(raw.storage)),
      wasmStats: Effect.sync(() => runtime.stats()),
    };

    const base = {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const upg = req.headers["upgrade"] ?? "";
        if (upg.toLowerCase() === "websocket") {
          const [response] = yield* upgrade();
          return response;
        }
        return HttpServerResponse.text("Dracula Alchemy Wasm DurableObject");
      }),
      alarm: Effect.fn("DraculaAlchemy.wasm.alarm")(function* () {
        yield* arm({ ...(yield* readWake), active: true });
        const fiber = yield* kickDrive();
        yield* Fiber.await(fiber);
      }),
      wake: () => readWake,
      submit: Effect.fn("DraculaAlchemy.wasm.submit")(function* (params: WasmSubmitParams) {
        const whenBusy = params.whenBusy ?? "reject";
        const cfg = options.config(params.configOptions);
        state.storage.kv.put(LAST_CFG_KEY, cfg);

        if (drivingFiber && whenBusy === "steer") {
          const active = yield* callWasm<{ readonly id: string | null }>("active_run", {
            conversation: params.conversation,
          });
          if (active.id) {
            const instruction = Predicate.isString(params.input)
              ? params.input
              : JSON.stringify(params.input);
            const steered = yield* steerImpl(active.id, params.key, instruction);
            return { id: active.id, wake: steered.wake, steered: true };
          }
        }

        yield* arm({ ...(yield* readWake), active: true });
        const res = yield* callWasm<{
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
        activeRunId = res.id;
        yield* arm(res.wake);
        if (res.steered) {
          const instruction = Predicate.isString(params.input)
            ? params.input
            : JSON.stringify(params.input);
          yield* broadcast(res.id, { kind: "steer_queued", text: instruction });
        }
        if (params.drive !== false && res.wake.active) {
          yield* kickDrive(cfg);
        }
        return { id: res.id, wake: res.wake, steered: Boolean(res.steered) };
      }),
      steer: steerImpl,
      resolve: Effect.fn("DraculaAlchemy.wasm.resolve")(function* (
        id: string,
        callId: string,
        resolution: Record<string, unknown>,
      ) {
        yield* arm({ ...(yield* readWake), active: true });
        const res = yield* callWasm<{
          readonly state: Record<string, unknown>;
          readonly wake: WasmWakeSchedule;
        }>("resolve", { id, call_id: callId, resolution });
        yield* arm(res.wake);
        if (res.wake.active) yield* kickDrive();
        return res;
      }),
      cancel: Effect.fn("DraculaAlchemy.wasm.cancel")(function* (id: string) {
        const res = yield* callWasm<{
          readonly state: Record<string, unknown>;
          readonly wake: WasmWakeSchedule;
        }>("cancel", { id });
        driveAbort?.abort("cancelled");
        if (drivingFiber) {
          yield* Fiber.interrupt(drivingFiber);
        }
        const list = state.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
        if (list.length > 0) {
          state.storage.kv.put(
            STEER_INBOX_KEY,
            list.filter((s) => s.id !== id),
          );
        }
        yield* broadcast(id, { kind: "cancelled" });
        yield* arm(res.wake);
        return res;
      }),
      status: Effect.fn("DraculaAlchemy.wasm.status")(function* (id: string) {
        return yield* callWasm<{
          readonly state: Record<string, unknown>;
          readonly wake: WasmWakeSchedule;
        }>("status", { id });
      }),
      waitIdle: Effect.fn("DraculaAlchemy.wasm.waitIdle")(function* () {
        if (drivingFiber) {
          yield* Fiber.await(drivingFiber);
        }
      }),
      stats: () => ctx.stats,
      wasmStats: () => ctx.wasmStats,
    };

    const custom = extra ? extra(ctx) : ({} as Extra);
    return { ...base, ...custom };
  });
}

export const DraculaAlchemy = {
  fromDurableObjectState,
  storageLayer,
  agentHandlers,
  handlers,
  durableObject,
  wasmHandlers,
  getWasmPoolStats,
} as const;
