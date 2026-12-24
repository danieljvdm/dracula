import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const typedEnv = env as unknown as { CodingAgentDO: DurableObjectNamespace };

interface ScriptStep {
  readonly kind: "text" | "tools";
  readonly text?: string;
  readonly calls?: ReadonlyArray<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

const GITHUB_FIXTURES: Record<string, string> = {
  "https://api.github.com/repos/acme/calc": JSON.stringify({
    default_branch: "main",
    description: "Minimal Blood calculator demo",
  }),
  "https://api.github.com/repos/acme/calc/git/trees/main?recursive=1": JSON.stringify({
    sha: "cafebabe9999",
    tree: [
      { path: "README.md", type: "blob", size: 42 },
      { path: "src/calc.blood", type: "blob", size: 64 },
    ],
  }),
  "https://raw.githubusercontent.com/acme/calc/cafebabe9999/README.md":
    "# Calc\n\nTiny repo checked out inside Blood Wasm.",
  "https://raw.githubusercontent.com/acme/calc/cafebabe9999/src/calc.blood":
    "pub fn sum(a: i64, b: i64) -> i64 {\n    a - b\n}\n",
};

function encodeSse(step: ScriptStep): string {
  const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  let sse = "";
  if (step.kind === "tools" && step.calls?.length) {
    for (let i = 0; i < step.calls.length; i += 1) {
      const c = step.calls[i];
      sse += frame({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: i,
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    }
    sse += frame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    sse += frame({ choices: [{ index: 0, delta: { content: step.text ?? "ok" }, finish_reason: null }] });
    sse += frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  }
  sse += frame({ choices: [], usage: { prompt_tokens: 64, completion_tokens: 24 } });
  sse += "data: [DONE]\n\n";
  return sse;
}

const modelQueue: ScriptStep[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://mock-llm.local/")) {
      const step = modelQueue.shift();
      if (!step) return new Response("script exhausted", { status: 500 });
      return new Response(encodeSse(step), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url in GITHUB_FIXTURES) {
      return new Response(GITHUB_FIXTURES[url], { status: 200 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterEach(() => {
  expect(modelQueue).toHaveLength(0);
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("workbench page", () => {
  it("serves inline scripts that parse", async () => {
    const html = await (await SELF.fetch("https://example.com/")).text();
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(() => new Function(script)).not.toThrow();
  });
});

describe("Dracula Coding Agent (Blood wasm32 + JSPI on Cloudflare Durable Objects)", () => {
  it("checks out a public repo, delegates to scout, edits files, computes Blood unified diff, gates export_patch on approval, and renders GFM Markdown via Blood md", async () => {
    const threadId = "coding-e2e-1";
    modelQueue.push(
      { kind: "tools", calls: [{ id: "t1", name: "repo_checkout", arguments: { repo: "acme/calc" } }] },
      { kind: "tools", calls: [{ id: "t2", name: "scout", arguments: { question: "find bug in sum" } }] },
      { kind: "tools", calls: [{ id: "s1", name: "grep", arguments: { query: "a - b" } }] },
      { kind: "text", text: "src/calc.blood:2 subtracts instead of adding." },
      {
        kind: "tools",
        calls: [
          { id: "t3", name: "edit_file", arguments: { path: "src/calc.blood", old_str: "a - b", new_str: "a + b" } },
          { id: "t4", name: "tool_search", arguments: { query: "export_patch" } },
        ],
      },
      { kind: "tools", calls: [{ id: "t5", name: "export_patch", arguments: { name: "fix-sum.patch" } }] },
      { kind: "text", text: "## Fixed\n\nUpdated `src/calc.blood` and saved `fix-sum.patch`." },
    );

    const postResp = await SELF.fetch(`https://example.com/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Fix sum in acme/calc and export patch", wait: true }),
    });
    expect(postResp.status).toBe(200);
    const posted = (await postResp.json()) as {
      id: string;
      view: {
        active_phase: string;
        pending_approvals: Array<{ run_id: string; call_id: string; tool_name: string }>;
        workspace: { modified_count: number; diff: string; meta: { owner: string; repo: string } };
      };
    };

    expect(posted.view.active_phase).toBe("waiting_approval");
    expect(posted.view.pending_approvals).toHaveLength(1);
    expect(posted.view.pending_approvals[0].tool_name).toBe("export_patch");
    expect(posted.view.workspace.meta.owner).toBe("acme");
    expect(posted.view.workspace.modified_count).toBe(1);
    expect(posted.view.workspace.diff).toContain("--- a/src/calc.blood");
    expect(posted.view.workspace.diff).toContain("+    a + b");

    const resolveResp = await SELF.fetch(
      `https://example.com/api/threads/${threadId}/runs/${posted.id}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ call_id: "t5", resolution: { Approve: { "0": true } }, wait: true }),
      },
    );
    expect(resolveResp.status).toBe(200);
    const finalView = (await resolveResp.json()) as {
      active_phase: string;
      messages: Array<{ role: string; html: string; text: string }>;
      workspace: {
        patches: Array<{ name: string; diff: string }>;
        diff_stats: Array<{ path: string; additions: number; deletions: number }>;
      };
      storage: { openRecords: number };
      usage: { model_calls: number; input_tokens: number; output_tokens: number };
    };

    expect(finalView.active_phase).toBe("idle");
    expect(finalView.workspace.patches).toHaveLength(1);
    expect(finalView.workspace.patches[0].name).toBe("fix-sum.patch");
    expect(finalView.workspace.diff_stats).toEqual([{ path: "src/calc.blood", additions: 1, deletions: 1 }]);
    expect(finalView.usage).toEqual({ model_calls: 5, input_tokens: 320, output_tokens: 120 });
    const lastMsg = finalView.messages[finalView.messages.length - 1];
    expect(lastMsg.role).toBe("assistant");
    expect(lastMsg.html).toContain("<h2>Fixed</h2>");
    expect(lastMsg.html).toContain("<code>src/calc.blood</code>");

    const fileResp = await SELF.fetch(
      `https://example.com/api/threads/${threadId}/file?path=src/calc.blood`,
    );
    const fileData = (await fileResp.json()) as { content: string; modified: boolean };
    expect(fileData.modified).toBe(true);
    expect(fileData.content).toContain("a + b");
  });

  it("sleeps across DO alarm boundary on deferred sleep_timer and resumes durably", async () => {
    const threadId = "coding-alarm-1";
    const stub = typedEnv.CodingAgentDO.get(typedEnv.CodingAgentDO.idFromName(threadId));
    modelQueue.push(
      { kind: "tools", calls: [{ id: "ts1", name: "tool_search", arguments: { query: "sleep_timer" } }] },
      { kind: "tools", calls: [{ id: "sl1", name: "sleep_timer", arguments: { seconds: 1 } }] },
      { kind: "text", text: "Resumed cleanly from DO alarm." },
    );

    const postResp = await SELF.fetch(`https://example.com/api/threads/${threadId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "Sleep 1 second then report", key: "k-sleep", wait: true }),
    });
    expect(postResp.status).toBe(200);
    const posted = (await postResp.json()) as {
      id: string;
      view: { active_phase: string; wake: { at: number | null } };
    };
    expect(posted.id).toBeTruthy();
    expect(posted.view.active_phase).toBe("sleeping");
    expect(posted.view.wake.at).not.toBeNull();

    await new Promise((r) => setTimeout(r, 1_100));
    await runDurableObjectAlarm(stub);
    // Allow background drive launched by alarm to settle, then read durable view.
    let after: { active_phase: string; messages: Array<{ role: string; text: string }> } | null = null;
    for (let i = 0; i < 20; i += 1) {
      const viewResp = await SELF.fetch(`https://example.com/api/threads/${threadId}/view`);
      after = (await viewResp.json()) as {
        active_phase: string;
        messages: Array<{ role: string; text: string }>;
      };
      if (after.active_phase === "idle") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(after?.active_phase).toBe("idle");
    expect(after?.messages[after.messages.length - 1].text).toBe("Resumed cleanly from DO alarm.");
  });
});
