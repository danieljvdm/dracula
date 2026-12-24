import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { EffectAgentDO } from "./test-worker.ts";

const typedEnv = env as unknown as { EFFECT_AGENTS: DurableObjectNamespace<EffectAgentDO> };
const fresh = () => typedEnv.EFFECT_AGENTS.get(typedEnv.EFFECT_AGENTS.newUniqueId());

function completedValue(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Completed?.["0"];
}

function failedReason(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Failed?.["0"];
}

describe("@dracula/cloudflare/effect — Effect v4 config + 1-to-1 Blood layer bridge", () => {
  it("bridges Effect Context.Service DI, Schema tools, Hooks, Memory, Tracer, and Progress directly into Blood Wasm layers", async () => {
    const stub = fresh();
    const res = await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "c1", name: "greet", arguments: { name: "dan" } },
        { type: "tool", id: "c2", name: "hook_blocked", arguments: {} },
        { type: "final", value: "all-effect-layers-wired" },
      ]);
      const sub = await inst.submit({
        conversation: "c-effect-1",
        key: "k1",
        input: "run effect layer check",
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      });
      await inst.waitIdle();
      const status = await inst.status(sub.id);
      const history = await inst.history("c-effect-1");
      return {
        out: completedValue(status.state),
        historyJson: JSON.stringify(history),
        firstReq: inst.seenRequests[0],
        spans: inst.spans,
        progressKinds: inst.progressKinds,
      };
    });

    expect(res.out).toBe("all-effect-layers-wired");
    // Effect `DraculaHooks.beforeRequest` rewrote system instructions + injected extraContext.
    expect(res.firstReq.instructions).toContain("[effect-hook-injected]");
    expect(JSON.stringify(res.firstReq.messages)).toContain("effect-hook");
    // Effect `DraculaMemory.recall` injected custom memory into Blood's derived context.
    expect(JSON.stringify(res.firstReq.messages)).toContain("effect-layer");
    // Effect `GreetingService` DI + `DraculaHooks.afterTool` wrapped result.
    expect(res.historyJson).toContain("hello:dan:post-hook");
    // Effect `DraculaHooks.beforeTool` blocked `hook_blocked` while continuing the run.
    expect(res.historyJson).toContain("blocked: blocked-by-effect-hook");
    // Effect `DraculaTracer` received W3C Blood spans with preserved trace_id.
    expect(res.spans.length).toBeGreaterThanOrEqual(4);
    expect(res.spans.every((s) => s.trace_id === "4bf92f3577b34da6a3ce929d0e0e4736")).toBe(true);
    // Effect `DraculaProgress` observed Blood lifecycle events.
    expect(res.progressKinds).toContain("model_started");
    expect(res.progressKinds).toContain("settled");
  });

  it("maps an Effect DraculaAuthorizer layer onto Blood Authorizer to halt unauthorized tool calls", async () => {
    const stub = fresh();
    const res = await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.scriptModel([{ type: "tool", id: "c-auth", name: "auth_denied", arguments: {} }]);
      const sub = await inst.submit({ conversation: "c-auth", key: "k1", input: "try denied tool" });
      await inst.waitIdle();
      return failedReason((await inst.status(sub.id)).state);
    });

    expect(String(res)).toContain("Unauthorized");
  });

  it("maps an Effect DraculaCompactionStrategy layer (Apply) onto Blood compaction and persists across DO eviction", async () => {
    const stub = fresh();
    await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.setCompactionMode("default");
      inst.scriptModel([{ type: "final", value: "first-reply" }]);
      await inst.submit({ conversation: "c-cmp", key: "k1", input: "turn one" });
      await inst.waitIdle();
    });

    await evictDurableObject(stub);

    const res = await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.setCompactionMode("apply");
      inst.scriptModel([{ type: "final", value: "second-reply-after-effect-compaction" }]);
      const sub = await inst.submit({ conversation: "c-cmp", key: "k2", input: "turn two" });
      await inst.waitIdle();
      const status = await inst.status(sub.id);
      const history = await inst.history("c-cmp");
      return {
        out: completedValue(status.state),
        historyJson: JSON.stringify(history),
        compactionCount: inst.compactionInputs.length,
        progressKinds: inst.progressKinds,
      };
    });

    expect(res.out).toBe("second-reply-after-effect-compaction");
    expect(res.compactionCount).toBeGreaterThanOrEqual(1);
    expect(res.historyJson).toContain("effect-compacted-summary");
    expect(res.progressKinds).toContain("compacted");
  });

  it("maps an Effect DraculaCompactionStrategy layer (Summarize) onto Blood model-driven compaction", async () => {
    const stub = fresh();
    await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.setCompactionMode("default");
      inst.scriptModel([{ type: "final", value: "turn-1-done" }]);
      await inst.submit({ conversation: "c-cmp-sum", key: "k1", input: "initial context" });
      await inst.waitIdle();
    });

    const res = await runInDurableObject(stub, async (inst: EffectAgentDO) => {
      inst.setCompactionMode("summarize");
      inst.scriptModel([
        // First model call on turn 2 is Blood's durable compaction summary turn triggered by Effect layer.
        { type: "final", value: "model-generated-effect-summary" },
        // Second model call on turn 2 is the actual answer using the compacted context.
        { type: "final", value: "final-after-model-summary" },
      ]);
      const sub = await inst.submit({ conversation: "c-cmp-sum", key: "k2", input: "next question" });
      await inst.waitIdle();
      return {
        out: completedValue((await inst.status(sub.id)).state),
        compactReqMessages: JSON.stringify(inst.seenRequests[1]?.messages ?? []),
        historyJson: JSON.stringify(await inst.history("c-cmp-sum")),
      };
    });

    expect(res.out).toBe("final-after-model-summary");
    expect(res.compactReqMessages).toContain("Effect custom summarize prompt");
    expect(res.historyJson).toContain("model-generated-effect-summary");
  });
});
