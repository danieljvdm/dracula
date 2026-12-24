import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { LayeredAgentDO, OpsAgentDO } from "./test-worker.ts";

const typedEnv = env as unknown as {
  OPS: DurableObjectNamespace<OpsAgentDO>;
  LAYERED: DurableObjectNamespace<LayeredAgentDO>;
};

const freshOps = () => typedEnv.OPS.get(typedEnv.OPS.newUniqueId());
const freshLayered = () => typedEnv.LAYERED.get(typedEnv.LAYERED.newUniqueId());

function completedValue(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Completed?.["0"];
}

function failedReason(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Failed?.["0"];
}

describe("@dracula/effect + @dracula/cf — effect/ai Toolkits & Blood Wasm DO runtime", () => {
  it("sleeps across eviction on Wait.until and finishes from DO alarm", async () => {
    const stub = freshOps();
    const id = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "c1", name: "sleep", arguments: { ms: 60_000 } },
        { type: "final", value: "woke-after-eviction" },
      ]);
      const sub = await inst.submit({ conversation: "c-sleep", key: "k1", input: "sleep" });
      await inst.waitIdle();
      const st = await inst.status(sub.id);
      expect(st.wake.active).toBe(false);
      expect(st.wake.at).not.toBeNull();
      return sub.id;
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.advance(65_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      await inst.waitIdle();
      return completedValue((await inst.status(id)).state);
    });
    expect(out).toBe("woke-after-eviction");
  });

  it("delivers typed durable signals across eviction and rejects duplicates", async () => {
    const stub = freshOps();
    const id = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.scriptModel([
        {
          type: "tool",
          id: "sg1",
          name: "wait_gate",
          arguments: { name: "deploy", key: "pr-42", ttl_ms: 120_000 },
        },
        { type: "final", value: "signal-received" },
      ]);
      const sub = await inst.submit({ conversation: "c-sig", key: "k1", input: "wait" });
      await inst.waitIdle();
      return sub.id;
    });

    await evictDurableObject(stub);
    const result = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      const d1 = await inst.deliverSignal(id, "deploy", "pr-42", { ok: true });
      const d2 = await inst.deliverSignal(id, "deploy", "pr-42", { ok: true });
      await inst.waitIdle();
      return { d1: d1.delivery, d2: d2.delivery, out: completedValue((await inst.status(id)).state) };
    });
    expect(result).toEqual({ d1: "Delivered", d2: "Duplicate", out: "signal-received" });
  });

  it("retries transient model errors durably via Phase.RetryWait and DO alarm", async () => {
    const stub = freshOps();
    const id = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.scriptModel([
        { type: "error", message: "503 unavailable" },
        { type: "final", value: "recovered-after-retry" },
      ]);
      const sub = await inst.submit({ conversation: "c-retry", key: "k1", input: "hi" });
      await inst.waitIdle();
      const st = await inst.status(sub.id);
      expect(st.wake.active).toBe(false);
      expect(st.wake.at).not.toBeNull();
      return sub.id;
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.advance(2_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      await inst.waitIdle();
      return completedValue((await inst.status(id)).state);
    });
    expect(out).toBe("recovered-after-retry");
  });

  it("discovers Tool.DeferLoading tools via BM25 tool_search, enforces OutputLimits, and emits W3C spans", async () => {
    const stub = freshOps();
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const res = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "ts1", name: "tool_search", arguments: { query: "search_issues" } },
        { type: "tool", id: "sn1", name: "mcp__sentry__search_issues", arguments: {} },
        { type: "final", value: "sentry-checked" },
      ]);
      const sub = await inst.submit({
        conversation: "c-bm25",
        key: "k1",
        input: "check sentry",
        traceparent,
      });
      await inst.waitIdle();
      const history = await inst.history("c-bm25");
      return {
        out: completedValue((await inst.status(sub.id)).state),
        historyJson: JSON.stringify(history),
        spans: inst.spans,
        stats: await inst.storageStats(),
      };
    });

    expect(res.out).toBe("sentry-checked");
    expect(res.historyJson).toContain("2 earlier lines omitted");
    expect(res.historyJson).toContain("err-a\\nerr-b");
    expect(res.spans.length).toBeGreaterThanOrEqual(4);
    expect(res.spans.every((s) => s.trace_id === "4bf92f3577b34da6a3ce929d0e0e4736")).toBe(true);
    expect(res.stats.openRecords).toBe(0);
  });

  it("halts retry:Never tool across eviction, reconciles cleanly, and delegates to effect/ai scout subagent", async () => {
    const stub = freshOps();
    const id = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "m1", name: "mutate_once", arguments: { hang: true } },
        { type: "tool", id: "sc1", name: "scout", arguments: { q: "ping" } },
        { type: "tool", id: "p1", name: "ping", arguments: {} },
        { type: "final", value: "scout-saw-pong" },
        { type: "final", value: "all-done" },
      ]);
      const sub = await inst.submit({ conversation: "c-rec", key: "k1", input: "go" });
      await inst.hanging.promise;
      return sub.id;
    });

    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: OpsAgentDO) => {
      await inst.waitIdle();
      expect(inst.sideEffects()).toBe(1);
      await inst.resolve(id, "m1", {
        Reconcile: { "0": { call_id: "m1", value: "confirmed", is_error: false } },
      });
      await inst.waitIdle();
      return completedValue((await inst.status(id)).state);
    });
    expect(out).toBe("all-done");
  });
});

describe("@dracula/effect — 1-to-1 Effect Layer <-> Blood Layer bridge (toDurableObject)", () => {
  it("maps Effect Context.Service DI, Hooks, Memory, Tracer, and Progress directly into Blood Wasm layers", async () => {
    const stub = freshLayered();
    const res = await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "c1", name: "greet", arguments: { name: "dan" } },
        { type: "tool", id: "c2", name: "hook_blocked", arguments: {} },
        { type: "final", value: "all-effect-layers-wired" },
      ]);
      const sub = await inst.submit({
        conversation: "c-eff",
        key: "k1",
        input: "run layer check",
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      });
      await inst.waitIdle();
      return {
        out: completedValue((await inst.status(sub.id)).state),
        historyJson: JSON.stringify(await inst.history("c-eff")),
        ...inst.inspect(),
      };
    });

    expect(res.out).toBe("all-effect-layers-wired");
    expect(res.seenRequests[0].instructions).toContain("[effect-hook-injected]");
    expect(JSON.stringify(res.seenRequests[0].messages)).toContain("effect-hook");
    expect(JSON.stringify(res.seenRequests[0].messages)).toContain("effect-layer");
    expect(res.historyJson).toContain("hello:dan:post-hook");
    expect(res.historyJson).toContain("blocked: blocked-by-effect-hook");
    expect(res.spans.length).toBeGreaterThanOrEqual(4);
    expect(res.spans.every((s) => s.trace_id === "4bf92f3577b34da6a3ce929d0e0e4736")).toBe(true);
    expect(res.progressKinds).toContain("model_started");
    expect(res.progressKinds).toContain("settled");
  });

  it("maps Effect Authorizer.layer onto Blood Authorizer to halt unauthorized calls", async () => {
    const stub = freshLayered();
    const res = await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.scriptModel([{ type: "tool", id: "c-auth", name: "auth_denied", arguments: {} }]);
      const sub = await inst.submit({ conversation: "c-auth", key: "k1", input: "try denied" });
      await inst.waitIdle();
      return failedReason((await inst.status(sub.id)).state);
    });
    expect(String(res)).toContain("Unauthorized");
  });

  it("maps Effect Compaction.layer (Apply) onto Blood compaction across DO eviction", async () => {
    const stub = freshLayered();
    await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.setCompactionMode("default");
      inst.scriptModel([{ type: "final", value: "first-reply" }]);
      await inst.submit({ conversation: "c-cmp", key: "k1", input: "turn one" });
      await inst.waitIdle();
    });

    await evictDurableObject(stub);

    const res = await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.setCompactionMode("apply");
      inst.scriptModel([{ type: "final", value: "second-reply-after-effect-compaction" }]);
      const sub = await inst.submit({ conversation: "c-cmp", key: "k2", input: "turn two" });
      await inst.waitIdle();
      return {
        out: completedValue((await inst.status(sub.id)).state),
        historyJson: JSON.stringify(await inst.history("c-cmp")),
        ...inst.inspect(),
      };
    });

    expect(res.out).toBe("second-reply-after-effect-compaction");
    expect(res.compactionCalls).toBeGreaterThanOrEqual(1);
    expect(res.historyJson).toContain("effect-compacted-summary");
    expect(res.progressKinds).toContain("compacted");
  });

  it("maps Effect Compaction.layer (Summarize) onto Blood model-driven compaction", async () => {
    const stub = freshLayered();
    await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.setCompactionMode("default");
      inst.scriptModel([{ type: "final", value: "turn-1-done" }]);
      await inst.submit({ conversation: "c-cmp-sum", key: "k1", input: "initial context" });
      await inst.waitIdle();
    });

    const res = await runInDurableObject(stub, async (inst: LayeredAgentDO) => {
      inst.setCompactionMode("summarize");
      inst.scriptModel([
        { type: "final", value: "model-generated-effect-summary" },
        { type: "final", value: "final-after-model-summary" },
      ]);
      const sub = await inst.submit({ conversation: "c-cmp-sum", key: "k2", input: "next question" });
      await inst.waitIdle();
      const info = inst.inspect();
      return {
        out: completedValue((await inst.status(sub.id)).state),
        compactReqMessages: JSON.stringify(info.seenRequests[1]?.messages ?? []),
        historyJson: JSON.stringify(await inst.history("c-cmp-sum")),
      };
    });

    expect(res.out).toBe("final-after-model-summary");
    expect(res.compactReqMessages).toContain("Effect custom summarize prompt");
    expect(res.historyJson).toContain("model-generated-effect-summary");
  });
});
