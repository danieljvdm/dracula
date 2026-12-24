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
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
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
export function agentHandlers(agent: AgentRuntime) {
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
    submit: (params: SubmitParams) => agent.submit(params),
    steer: (id: string, key: string, instruction: string) => agent.steer(id, key, instruction),
    resolve: (id: string, callId: string, resolution: Record<string, unknown>) =>
      agent.resolve(id, callId, resolution),
    deliverSignal: (id: string, name: string, key: string, value: unknown) =>
      agent.deliverSignal(id, name, key, value),
    cancel: (id: string) => agent.cancel(id),
    status: (id: string) => agent.status(id),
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
export function handlers<I, E, Extra extends Record<string, unknown> = Record<never, never>>(
  agentTag: Context.Service<I, AgentRuntime>,
  agentLayer: Layer.Layer<I, E, Storage>,
  state: DurableObjectState["Service"],
  extra?: Extra | ((agent: AgentRuntime) => Extra),
  options: CloudflareStorageOptions = {},
) {
  const fullLayer = Layer.provide(agentLayer, fromDurableObjectState(state, options));
  return Effect.gen(function* () {
    const raw = state.raw as unknown as globalThis.DurableObjectState;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const fallback = Date.now() + heartbeatMs;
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
export function durableObject<I, E = never>(
  agentTag: Context.Service<I, AgentRuntime>,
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

export interface WasmWakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

export interface WasmHttpGetRequest {
  readonly url: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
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
  readonly broadcast: (runId: string, event: unknown) => void;
  readonly wake: Effect.Effect<WasmWakeSchedule>;
  readonly stats: () => DraculaStorageStats;
  readonly wasmStats: () => { readonly pooled: number; readonly memory: readonly number[] };
}

export interface WasmHandlersOptions {
  readonly wasm: WebAssembly.Module;
  readonly config: (options?: Record<string, unknown>) => unknown;
  readonly apiKey?: () => string | undefined;
  readonly ai?: AIClient;
  readonly heartbeatMs?: number;
  readonly httpGet?: (req: WasmHttpGetRequest) => Promise<string>;
}

interface PendingSteer {
  readonly id: string;
  readonly key: string;
  readonly instruction: string;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function runWorkersAiFallback(
  rawAi: { run(model: string, input: Record<string, unknown>): Promise<unknown> } | undefined,
  req: ModelFetchRequest,
): Promise<string> {
  if (!rawAi) throw new Error("Workers AI binding missing and no external API key configured");
  const parsed = JSON.parse(dec.decode(req.body)) as {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    tools?: unknown[];
  };
  const res = (await rawAi.run(parsed.model, {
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
    const rawAi = options.ai ? yield* options.ai.raw : undefined;
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const runtime = getPooledWasmRuntime(options.wasm);

    let driving: Promise<void> | null = null;
    let driveAbort: AbortController | null = null;
    let activeRunId: string | null = null;

    const broadcast = (runId: string, event: unknown) => {
      const payload = JSON.stringify({ runId, event });
      for (const ws of raw.getWebSockets()) {
        try {
          ws.send(payload);
        } catch {}
      }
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
          broadcast(runId, ev);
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
              broadcast(activeRunId ?? "live", { kind, text, live: true });
            },
          };
          if (req.url.startsWith("https://workers-ai.internal/")) {
            return runWorkersAiFallback(rawAi as any, full);
          }
          return streamOpenAiFetch(full, options.apiKey?.());
        },
        httpGet: options.httpGet
          ? (req: { readonly url: string; readonly maxBytes: number }) =>
              options.httpGet!({ ...req, signal })
          : undefined,
      };
    };

    const callWasmAsync = <T = unknown>(op: string, payload: unknown = {}, signal?: AbortSignal) =>
      runtime<T>(callbacks(signal), op, payload);

    const arm = async (wake: WasmWakeSchedule) => {
      const heartbeat = wake.active ? Date.now() + heartbeatMs : undefined;
      const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at;
      const at =
        heartbeat === undefined || sleep === undefined
          ? (heartbeat ?? sleep)
          : Math.min(heartbeat, sleep);
      if (at === undefined) await raw.storage.deleteAlarm();
      else await raw.storage.setAlarm(at);
    };

    const drainSteers = async (): Promise<boolean> => {
      const pending = raw.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
      if (pending.length === 0) return false;
      raw.storage.kv.put(STEER_INBOX_KEY, []);
      let applied = false;
      for (const item of pending) {
        try {
          await callWasmAsync("steer", item);
          applied = true;
        } catch {}
      }
      return applied;
    };

    const driveLoop = async (cfg: unknown) => {
      for (let pass = 0; pass < 8; pass += 1) {
        await drainSteers();
        const abort = new AbortController();
        driveAbort = abort;
        let wake: WasmWakeSchedule;
        try {
          const res = await callWasmAsync<{ readonly wake: WasmWakeSchedule }>(
            "drive_all",
            { cfg, limit: 16 },
            abort.signal,
          );
          wake = res.wake;
        } catch (err) {
          const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
          if (drac?.Store?.["0"] === "Stale") {
            wake = await callWasmAsync<WasmWakeSchedule>("wake", {});
            await arm(wake);
            if (!wake.active) return;
            continue;
          }
          throw err;
        } finally {
          if (driveAbort === abort) driveAbort = null;
        }
        if (await drainSteers()) {
          const nextWake = await callWasmAsync<WasmWakeSchedule>("wake", {});
          await arm(nextWake);
          if (nextWake.active) continue;
          return;
        }
        await arm(wake);
        return;
      }
    };

    const kickDrive = (cfg?: unknown): Promise<void> => {
      if (cfg !== undefined) raw.storage.kv.put(LAST_CFG_KEY, cfg);
      if (driving) return driving;
      const resolvedCfg = cfg ?? raw.storage.kv.get(LAST_CFG_KEY) ?? options.config();
      const task = driveLoop(resolvedCfg)
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("Stale")) console.error("dracula wasm drive error:", err);
        })
        .finally(() => {
          if (driving === task) driving = null;
          driveAbort = null;
        });
      driving = task;
      return task;
    };

    const steerAsync = async (id: string, key: string, instruction: string) => {
      if (driving) {
        const list = raw.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
        if (!list.some((s) => s.id === id && s.key === key)) {
          raw.storage.kv.put(STEER_INBOX_KEY, [...list, { id, key, instruction }]);
        }
        broadcast(id, { kind: "steer_queued", text: instruction });
        return callWasmAsync<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
          "status",
          { id },
        );
      }
      const res = await callWasmAsync<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
        "steer",
        { id, key, instruction },
      );
      broadcast(id, { kind: "steer_queued", text: instruction });
      await arm(res.wake);
      return res;
    };

    // Init schema + fallback alarm + initial wake arming inside Alchemy's blockConcurrencyWhile.
    const fallback = Date.now() + heartbeatMs;
    const current = yield* Effect.promise(() => raw.storage.getAlarm());
    if (current === null || current > fallback) {
      yield* Effect.promise(() => raw.storage.setAlarm(fallback));
    }
    initDraculaSchema(raw.storage);
    yield* Effect.promise(async () => arm(await callWasmAsync<WasmWakeSchedule>("wake", {})));

    const ctx: WasmContext = {
      callWasm: <T = unknown>(op: string, payload: unknown = {}) =>
        Effect.promise(() => callWasmAsync<T>(op, payload)),
      broadcast,
      wake: Effect.promise(() => callWasmAsync<WasmWakeSchedule>("wake", {})),
      stats: () => readDraculaStorageStats(raw.storage),
      wasmStats: () => runtime.stats(),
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
      alarm: () =>
        Effect.promise(async () => {
          await arm({ ...(await callWasmAsync<WasmWakeSchedule>("wake", {})), active: true });
          await kickDrive();
        }),
      wake: () => ctx.wake,
      submit: (params: WasmSubmitParams) =>
        Effect.promise(async () => {
          const whenBusy = params.whenBusy ?? "reject";
          const cfg = options.config(params.configOptions);
          raw.storage.kv.put(LAST_CFG_KEY, cfg);

          if (driving && whenBusy === "steer") {
            const active = await callWasmAsync<{ readonly id: string | null }>("active_run", {
              conversation: params.conversation,
            });
            if (active.id) {
              const instruction =
                typeof params.input === "string" ? params.input : JSON.stringify(params.input);
              const steered = await steerAsync(active.id, params.key, instruction);
              return { id: active.id, wake: steered.wake, steered: true };
            }
          }

          await arm({ ...(await callWasmAsync<WasmWakeSchedule>("wake", {})), active: true });
          const res = await callWasmAsync<{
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
          await arm(res.wake);
          if (res.steered) {
            const instruction =
              typeof params.input === "string" ? params.input : JSON.stringify(params.input);
            broadcast(res.id, { kind: "steer_queued", text: instruction });
          }
          if (params.drive !== false && res.wake.active) void kickDrive(cfg);
          return { id: res.id, wake: res.wake, steered: Boolean(res.steered) };
        }),
      steer: (id: string, key: string, instruction: string) =>
        Effect.promise(() => steerAsync(id, key, instruction)),
      resolve: (id: string, callId: string, resolution: Record<string, unknown>) =>
        Effect.promise(async () => {
          await arm({ ...(await callWasmAsync<WasmWakeSchedule>("wake", {})), active: true });
          const res = await callWasmAsync<{
            readonly state: Record<string, unknown>;
            readonly wake: WasmWakeSchedule;
          }>("resolve", { id, call_id: callId, resolution });
          await arm(res.wake);
          if (res.wake.active) void kickDrive();
          return res;
        }),
      cancel: (id: string) =>
        Effect.promise(async () => {
          const res = await callWasmAsync<{
            readonly state: Record<string, unknown>;
            readonly wake: WasmWakeSchedule;
          }>("cancel", { id });
          driveAbort?.abort("cancelled");
          const list = raw.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? [];
          if (list.length > 0) raw.storage.kv.put(STEER_INBOX_KEY, list.filter((s) => s.id !== id));
          broadcast(id, { kind: "cancelled" });
          await arm(res.wake);
          return res;
        }),
      status: (id: string) =>
        Effect.promise(() =>
          callWasmAsync<{ readonly state: Record<string, unknown>; readonly wake: WasmWakeSchedule }>(
            "status",
            { id },
          ),
        ),
      waitIdle: () =>
        Effect.promise(async () => {
          if (driving) await driving;
        }),
      stats: () => Effect.sync(() => ctx.stats()),
      wasmStats: () => Effect.sync(() => ctx.wasmStats()),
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
