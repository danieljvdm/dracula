// Local workerd test bridge wrapping the real Alchemy v2 Worker + Durable Objects.
// In `alchemy dev` / `alchemy deploy`, Alchemy generates this exact bridge automatically.
import { makeDurableObjectBridge } from "@alchemy.run/cloudflare/Workers/DurableObjectBridge";
import { makeWorkerBridge } from "@alchemy.run/cloudflare/Workers/WorkerBridge";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import entrypoint from "../src/index.ts";

const stack = { name: "DraculaCodingAgent", stage: "test" };
const makeDO = makeDurableObjectBridge(DurableObject, { entrypoint: entrypoint as any, stack });
const INNER = Symbol("alchemy.do.inner");

// `@cloudflare/vitest-plugin` requires DO RPC methods to exist on `Cls.prototype` rather than
// only via a `Proxy` get trap; this tiny wrapper delegates prototype calls to Alchemy's DO bridge.
function bridgeDO(className: string, methods: readonly string[]) {
  const Bridge = makeDO(className);
  class TestDO extends DurableObject {
    readonly [INNER]: Record<string, (...a: unknown[]) => unknown>;
    constructor(state: DurableObjectState, env: any) {
      super(state, env);
      this[INNER] = new (Bridge as any)(state, env);
    }
    override fetch(request: Request) {
      return (this[INNER] as any).fetch(request);
    }
    override alarm(info?: AlarmInvocationInfo) {
      return (this[INNER] as any).alarm(info);
    }
  }
  for (const name of methods) {
    Object.defineProperty(TestDO.prototype, name, {
      configurable: true,
      writable: true,
      value(this: TestDO, ...args: unknown[]) {
        return this[INNER][name](...args);
      },
    });
  }
  return TestDO;
}

export const CodingAgentDO = bridgeDO("CodingAgentDO", [
  "wake",
  "submit",
  "steer",
  "resolve",
  "cancel",
  "status",
  "waitIdle",
  "stats",
  "wasmStats",
  "checkout",
  "readFile",
  "revertFile",
  "threadView",
]);
export const RouterDO = bridgeDO("RouterDO", ["record", "list"]);
export default makeWorkerBridge(WorkerEntrypoint, { entrypoint, stack });
