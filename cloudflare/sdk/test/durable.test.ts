import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TestAgentDO } from "./test-worker.ts";

const typedEnv = env as unknown as { AGENTS: DurableObjectNamespace<TestAgentDO> };
const fresh = () => typedEnv.AGENTS.get(typedEnv.AGENTS.newUniqueId());

function completedValue(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Completed?.["0"];
}

describe("@dracula/cloudflare zero-dep Blood Wasm DO SDK", () => {
  it("sleeps across eviction on Waiting(.Until) and finishes from DO alarm", async () => {
    const stub = fresh();
    const id = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "c1", name: "sleep", arguments: { ms: 60_000 } },
        { type: "final", value: "woke-after-eviction" },
      ]);
      const sub = await inst.host.submit({ conversation: "c-sleep", key: "k1", input: "sleep" });
      await inst.host.waitIdle();
      const st = await inst.host.status(sub.id);
      expect(st.wake.active).toBe(false);
      expect(st.wake.at).not.toBeNull();
      return sub.id;
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.advance(65_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      await inst.host.waitIdle();
      return completedValue((await inst.host.status(id)).state);
    });
    expect(out).toBe("woke-after-eviction");
  });

  it("delivers typed durable signals across eviction and rejects duplicates", async () => {
    const stub = fresh();
    const id = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "sg1", name: "wait_gate", arguments: { name: "deploy", key: "pr-42", ttl_ms: 120_000 } },
        { type: "final", value: "signal-received" },
      ]);
      const sub = await inst.host.submit({ conversation: "c-sig", key: "k1", input: "wait" });
      await inst.host.waitIdle();
      return sub.id;
    });

    await evictDurableObject(stub);
    const result = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      const d1 = await inst.host.deliverSignal(id, "deploy", "pr-42", { ok: true });
      const d2 = await inst.host.deliverSignal(id, "deploy", "pr-42", { ok: true });
      await inst.host.waitIdle();
      return { d1: d1.delivery, d2: d2.delivery, out: completedValue((await inst.host.status(id)).state) };
    });
    expect(result).toEqual({ d1: "Delivered", d2: "Duplicate", out: "signal-received" });
  });

  it("retries transient model errors durably via Phase.RetryWait and DO alarm", async () => {
    const stub = fresh();
    const id = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.scriptModel([
        { type: "error", message: "503 unavailable" },
        { type: "final", value: "recovered-after-retry" },
      ]);
      const sub = await inst.host.submit({ conversation: "c-retry", key: "k1", input: "hi" });
      await inst.host.waitIdle();
      const st = await inst.host.status(sub.id);
      expect(st.wake.active).toBe(false);
      expect(st.wake.at).not.toBeNull();
      return sub.id;
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.advance(2_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      await inst.host.waitIdle();
      return completedValue((await inst.host.status(id)).state);
    });
    expect(out).toBe("recovered-after-retry");
  });

  it("discovers deferred tools via BM25 tool_search, enforces OutputLimits, and emits W3C trace spans", async () => {
    const stub = fresh();
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const res = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "ts1", name: "tool_search", arguments: { query: "search_issues" } },
        { type: "tool", id: "sn1", name: "mcp__sentry__search_issues", arguments: {} },
        { type: "final", value: "sentry-checked" },
      ]);
      const sub = await inst.host.submit({
        conversation: "c-bm25",
        key: "k1",
        input: "check sentry",
        traceparent,
      });
      await inst.host.waitIdle();
      const history = await inst.host.history("c-bm25");
      return {
        out: completedValue((await inst.host.status(sub.id)).state),
        historyJson: JSON.stringify(history),
        spans: inst.spans,
        stats: inst.host.storageStats(),
      };
    });

    expect(res.out).toBe("sentry-checked");
    expect(res.historyJson).toContain("2 earlier lines omitted");
    expect(res.historyJson).toContain("err-a\\nerr-b");
    expect(res.spans.length).toBeGreaterThanOrEqual(4);
    expect(res.spans.every((s) => s.trace_id === "4bf92f3577b34da6a3ce929d0e0e4736")).toBe(true);
    expect(res.stats.openRecords).toBe(0);
  });

  it("halts retry:Never tool as Unknown across eviction, reconciles cleanly, and delegates to scout subagent", async () => {
    const stub = fresh();
    const id = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      inst.scriptModel([
        { type: "tool", id: "m1", name: "mutate_once", arguments: { hang: true } },
        { type: "tool", id: "sc1", name: "scout", arguments: { q: "ping" } },
        { type: "tool", id: "p1", name: "ping", arguments: {} },
        { type: "final", value: "scout-saw-pong" },
        { type: "final", value: "all-done" },
      ]);
      const sub = await inst.host.submit({ conversation: "c-rec", key: "k1", input: "go" });
      await inst.hanging.promise;
      return sub.id;
    });

    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const out = await runInDurableObject(stub, async (inst: TestAgentDO) => {
      await inst.host.waitIdle();
      expect(inst.sideEffects()).toBe(1);
      await inst.host.resolve(id, "m1", {
        Reconcile: { "0": { call_id: "m1", value: "confirmed", is_error: false } },
      });
      await inst.host.waitIdle();
      return completedValue((await inst.host.status(id)).state);
    });
    expect(out).toBe("all-done");
  });
});
