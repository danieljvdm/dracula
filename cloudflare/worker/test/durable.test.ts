import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ConversationDO } from "../src/index.ts";

const fresh = () => env.AGENTS.get(env.AGENTS.newUniqueId());

const CHAT_ROUTE = JSON.stringify({ api: "Chat", base_url: "https://api.openai.com/v1" });

function makeAgent(
  tools: Array<Record<string, unknown>> = [],
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "worker-agent",
    instructions: "Be concise.",
    config: { model: "gpt-6-sol", temperature: null, route: CHAT_ROUTE, reasoning_effort: null },
    limits: {
      max_model_calls: 16,
      max_tool_calls: 16,
      max_tokens: 50_000,
      max_parallel_tools: 4,
      max_response_bytes: 1_048_576,
      max_tool_output_bytes: 262_144,
      max_context_bytes: 2_097_152,
      operation_timeout_ms: 30_000,
      cleanup_timeout_ms: 1_000,
      active_budget_ms: 600_000,
    },
    tools,
    subagents: [],
    context_window: null,
    memory: null,
    input_schema: true,
    output_schema: { type: "string" },
    ...overrides,
  };
}

function completedValue(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
  return phase?.Settled?.["0"]?.Completed?.["0"];
}

describe("Dracula hosted on a Cloudflare Durable Object (Blood wasm32 + JSPI, format v3)", () => {
  it("sleeps through an eviction on Waiting(.Until) and finishes from its alarm", async () => {
    const stub = fresh();
    const sleepMs = 600_000;
    const agent = makeAgent([
      {
        name: "sleep",
        version: "1",
        description: "Wait until a future time",
        input_schema: true,
        retry: "ReadOnly",
        execution: "Sequential",
        requires_approval: false,
      },
    ]);

    const { id, wakeAt } = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      instance.scriptModel([
        { type: "tool_call", id: "c1", name: "sleep", arguments: { ms: sleepMs } },
        { type: "final", value: "woke up after eviction" },
      ]);
      const submitted = await instance.submit({
        agent,
        conversation: "conv-sleep",
        key: "req-sleep",
        input: "remind me later",
      });
      await instance.waitIdle();
      const after = await instance.status(submitted.id);
      expect(after.wake.active).toBe(false);
      expect(after.wake.at).not.toBeNull();
      expect(await state.storage.getAlarm()).toBe(after.wake.at);
      return { id: submitted.id, wakeAt: after.wake.at! };
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      expect(await instance.wake()).toEqual({ active: false, at: wakeAt });
      expect(await state.storage.getAlarm()).toBe(wakeAt);
      instance.advance(sleepMs);
    });

    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const settled = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      await instance.waitIdle();
      const res = await instance.status(id);
      return { state: res.state, wake: res.wake, alarm: await state.storage.getAlarm() };
    });

    expect(completedValue(settled.state)).toBe("woke up after eviction");
    expect(settled.wake).toEqual({ active: false, at: null });
    expect(settled.alarm).toBeNull();
  });

  it("recovers a turn evicted mid-JSPI model stream via the heartbeat alarm", async () => {
    const stub = fresh();
    const agent = makeAgent();

    const id = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      instance.scriptModel([
        { type: "hang" },
        { type: "final", value: "recovered after eviction" },
      ]);
      const submitted = await instance.submit({
        agent,
        conversation: "conv-recover",
        key: "turn-1",
        input: "hello",
      });
      await instance.hanging.promise;
      expect((await instance.wake()).active).toBe(true);
      expect(await state.storage.getAlarm()).not.toBeNull();
      return submitted.id;
    });

    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const result = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      await instance.waitIdle();
      const again = await instance.submit({
        agent,
        conversation: "conv-recover",
        key: "turn-1",
        input: "hello",
      });
      expect(again.id).toBe(id);
      const res = await instance.status(id);
      return { state: res.state, wake: res.wake, alarm: await state.storage.getAlarm() };
    });

    expect(completedValue(result.state)).toBe("recovered after eviction");
    expect(result.wake).toEqual({ active: false, at: null });
    expect(result.alarm).toBeNull();
  });

  it("halts retry:Never tool as Unknown across mid-tool eviction and completes after reconciliation", async () => {
    const stub = fresh();
    const agent = makeAgent([
      {
        name: "hang_tool",
        version: "1",
        description: "Non-idempotent side-effecting tool",
        input_schema: true,
        retry: "Never",
        execution: "Sequential",
        requires_approval: false,
      },
    ]);

    const id = await runInDurableObject(stub, async (instance: ConversationDO) => {
      instance.scriptModel([
        { type: "tool_call", id: "op-1", name: "hang_tool", arguments: { target: "prod" } },
        { type: "final", value: "reconciled cleanly" },
      ]);
      const submitted = await instance.submit({
        agent,
        conversation: "conv-unknown",
        key: "k-unknown",
        input: "run dangerous op",
      });
      await instance.hanging.promise;
      return submitted.id;
    });

    await evictDurableObject(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      await instance.waitIdle();
      const res = await instance.status(id);
      const ops = res.state.operations as Array<Record<string, unknown>>;
      expect(ops[0]?.status).toEqual({
        Unknown: { "0": "dispatched without a recorded outcome" },
      });
      expect(res.wake).toEqual({ active: false, at: null });
      expect(await state.storage.getAlarm()).toBeNull();

      await instance.resolve(id, "op-1", {
        Reconcile: {
          "0": { call_id: "op-1", value: { reconciled: true }, is_error: false },
        },
      });
      await instance.waitIdle();
      const done = await instance.status(id);
      expect(completedValue(done.state)).toBe("reconciled cleanly");
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("aborts an in-flight model call via cancel() without overwriting Settled(Cancelled)", async () => {
    const stub = fresh();
    const agent = makeAgent();

    await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      instance.scriptModel([{ type: "hang" }]);
      const sub = await instance.submit({
        agent,
        conversation: "conv-cancel",
        key: "k-cancel",
        input: "start long request",
      });
      await instance.hanging.promise;

      const cancelled = await instance.cancel(sub.id);
      expect(cancelled.state.phase).toEqual({ Settled: { "0": "Cancelled" } });
      await instance.waitIdle();

      const after = await instance.status(sub.id);
      expect(after.state.phase).toEqual({ Settled: { "0": "Cancelled" } });
      expect(after.wake).toEqual({ active: false, at: null });
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("buffers live steering (whenBusy: steer) during an active turn and delivers it cleanly", async () => {
    const stub = fresh();
    const agent = makeAgent([
      {
        name: "echo",
        version: "1",
        description: "Echo arguments",
        input_schema: true,
        retry: "ReadOnly",
        execution: "Sequential",
        requires_approval: false,
      },
    ]);

    await runInDurableObject(stub, async (instance: ConversationDO) => {
      instance.scriptModel([
        { type: "tool_call", id: "e1", name: "echo", arguments: { step: 1 } },
        { type: "final", value: "final after steer" },
      ]);
      // Submit without driving yet, steer durably, then drive — and also verify whenBusy: steer.
      const sub = await instance.submit({
        agent,
        conversation: "conv-steer",
        key: "k1",
        input: "initial goal",
        drive: false,
      });
      const busySteer = await instance.submit({
        agent,
        conversation: "conv-steer",
        key: "k2",
        input: "keep it extra brief",
        whenBusy: "steer",
      });
      expect(busySteer.steered).toBe(true);
      expect(busySteer.id).toBe(sub.id);

      await instance.resume();
      await instance.waitIdle();
      const done = await instance.status(sub.id);
      expect(completedValue(done.state)).toBe("final after steer");
      const history = (await instance.history("conv-steer")) as Array<Record<string, unknown>>;
      expect(history.some((h) => "Steering" in h)).toBe(true);
    });
  });

  it("stores multi-turn history in append-only agent_entries with O(1) done=0 scan and no prior_context bloat", async () => {
    const stub = fresh();
    const agent = makeAgent();

    await runInDurableObject(stub, async (instance: ConversationDO) => {
      instance.scriptModel([
        { type: "final", value: "turn 1 answer" },
        { type: "final", value: "turn 2 answer" },
        { type: "final", value: "turn 3 answer" },
      ]);
      for (let i = 1; i <= 3; i += 1) {
        const sub = await instance.submit({
          agent,
          conversation: "conv-append",
          key: `k-${i}`,
          input: `turn ${i} prompt`,
        });
        await instance.waitIdle();
        const st = await instance.status(sub.id);
        expect(completedValue(st.state)).toBe(`turn ${i} answer`);
      }

      const stats = instance.stats();
      // 3 runs + 3 accepted = 6 records, ALL marked done=1 -> 0 open records!
      expect(stats.records).toBe(6);
      expect(stats.openRecords).toBe(0);
      // 3 inputs + 3 exchanges = 6 append-only entries in agent_entries (written once each!).
      expect(stats.entries).toBe(6);

      const history = await instance.history("conv-append");
      expect(history.length).toBe(6);
    });

    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance: ConversationDO) => {
      const history = await instance.history("conv-append");
      expect(history.length).toBe(6);
      expect(await instance.wake()).toEqual({ active: false, at: null });
    });
  });

  it("delegates to a child subagent (scout) across checkpoints and returns structured ChildResult", async () => {
    const stub = fresh();
    const workerSchema = {
      type: "object",
      required: ["question"],
      properties: { question: { type: "string" } },
      additionalProperties: false,
    };
    const worker = makeAgent([], {
      id: "scout-worker",
      input_schema: workerSchema,
      limits: {
        max_model_calls: 4,
        max_tool_calls: 4,
        max_tokens: 10_000,
        max_parallel_tools: 2,
        max_response_bytes: 256_000,
        max_tool_output_bytes: 32_768,
        max_context_bytes: 128_000,
        operation_timeout_ms: 15_000,
        cleanup_timeout_ms: 1_000,
        active_budget_ms: 60_000,
      },
    });
    const parent = makeAgent(
      [
        {
          name: "scout",
          version: "scout-worker",
          description: "Read-only research scout",
          input_schema: workerSchema,
          retry: "Never",
          execution: "Sequential",
          requires_approval: false,
        },
      ],
      {
        subagents: [{ name: "scout", worker }],
      },
    );

    await runInDurableObject(stub, async (instance: ConversationDO) => {
      instance.scriptModel([
        { type: "tool_call", id: "sub-1", name: "scout", arguments: { question: "find version" } },
        { type: "final", value: "scout found v0.0.19" },
        { type: "final", value: "Parent summary: v0.0.19" },
      ]);
      const sub = await instance.submit({
        agent: parent,
        conversation: "conv-subagent",
        key: "k-sub",
        input: "use scout to check version",
      });
      await instance.waitIdle();
      const done = await instance.status(sub.id);
      expect(completedValue(done.state)).toBe("Parent summary: v0.0.19");
      expect((done.state.children as unknown[]).length).toBe(1);
    });
  });

  it("runs Lokl-bot-lite SQLite notes + approval-gated merge_pr through HTTP and RouterDO", async () => {
    const threadId = `lokl-${crypto.randomUUID().slice(0, 8)}`;
    const stub = env.AGENTS.get(env.AGENTS.idFromName(threadId));

    await runInDurableObject(stub, async (instance: ConversationDO) => {
      instance.scriptModel([
        {
          type: "tool_call",
          id: "note-1",
          name: "notes_write",
          arguments: { key: "triage", content: "PR #42 looks clean" },
          reasoning: "Let me record a note before proposing the merge.",
        },
        {
          type: "tool_call",
          id: "merge-1",
          name: "merge_pr",
          arguments: { owner: "anomalyco", repo: "blood", pr_number: 42, reason: "CI green" },
        },
        { type: "final", value: "Merged PR #42 after human approval.", raw: true },
      ]);
    });

    const { SELF } = await import("cloudflare:test");
    const submitRes = await SELF.fetch(`https://lokl.invalid/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Triage and merge PR #42", key: "k-lokl-1", wait: true }),
    });
    expect(submitRes.status).toBe(200);
    const created = (await submitRes.json()) as {
      id: string;
      state: Record<string, unknown>;
      wake: { active: boolean; at: number | null };
    };
    expect((created.state.operations as Array<Record<string, unknown>>)[0]?.status).toBe("Approval");
    expect(created.wake).toEqual({ active: false, at: null });

    const threadsRes = await SELF.fetch("https://lokl.invalid/api/threads");
    const threadsBody = (await threadsRes.json()) as {
      threads: Array<{ id: string; status: string }>;
    };
    expect(threadsBody.threads.find((t) => t.id === threadId)?.status).toBe("waiting_approval");

    await evictDurableObject(stub);
    const approveRes = await SELF.fetch(
      `https://lokl.invalid/api/threads/${threadId}/runs/${created.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ call_id: "merge-1", resolution: { Approve: { "0": true } }, wait: true }),
      },
    );
    expect(approveRes.status).toBe(200);
    const finished = (await approveRes.json()) as { state: Record<string, unknown> };
    expect(completedValue(finished.state)).toBe("Merged PR #42 after human approval.");

    const histRes = await SELF.fetch(`https://lokl.invalid/api/threads/${threadId}/history`);
    const histBody = (await histRes.json()) as { history: unknown[] };
    expect(histBody.history.length).toBe(4);
  });
});
