// Native Alchemy v2 (`@alchemy.run/cloudflare`) Durable Object adapter for `@dracula/effect`.
//
// Lets you define a Dracula agent directly as an Alchemy `Cloudflare.DurableObject`:
// ```ts
// export class MyAgentDO extends Cloudflare.DurableObject<MyAgentDO>()(
//   "MyAgentDO",
//   DraculaAlchemy.durableObject(MyAgent, MyAgentLive),
// ) {}
// ```
// Or compose with extra Alchemy bindings (R2, D1, KV, Secrets) & custom RPCs via `handlers(...)`.
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { upgrade } from "@alchemy.run/cloudflare/Workers/WebSocket";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import {
  Storage,
  type AgentRuntime,
  type SubmitParams,
} from "@dracula/effect";
import { storageFromState, type CloudflareStorageOptions } from "./Cloudflare.ts";

const DEFAULT_HEARTBEAT_MS = 60_000;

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
 * One-liner two-stage Alchemy `Cloudflare.DurableObject` implementation:
 * ```ts
 * export class MyAgentDO extends Cloudflare.DurableObject<MyAgentDO>()(
 *   "MyAgentDO",
 *   DraculaAlchemy.durableObject(MyAgent, MyAgentLive),
 * ) {}
 * ```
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

export const DraculaAlchemy = {
  fromDurableObjectState,
  storageLayer,
  agentHandlers,
  handlers,
  durableObject,
} as const;
