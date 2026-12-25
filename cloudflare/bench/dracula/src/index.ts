// Standalone Cloudflare Durable Object benchmark worker for Dracula (Blood wasm32 + JSPI).
import { DurableObject } from "cloudflare:workers";
import draculaWasm from "../../../packages/effect/src/dracula.wasm";
import { createDraculaRuntime, initDraculaSchema as initSchema } from "../../../packages/effect/src/shim.ts";
import { fingerprint, next, payload, type Message, type Step, type Turn } from "../../src/plan";
import {
  serve,
  tables,
  type BenchEnv,
  type BenchSeedResult,
  type BenchStatsResult,
  type BenchTurnResult,
  type BenchWakeResult,
} from "../../src/serve";

const invokeDracula = createDraculaRuntime(draculaWasm);
const dec = new TextDecoder();

const CONVERSATION_ID = "bench";

const BENCH_AGENT = {
  id: "dracula-bench-agent",
  instructions: "You are a deterministic benchmark agent.",
  config: {
    model: "scripted-1",
    temperature: null,
    route: JSON.stringify({ api: "Llama", base_url: "https://bench.invalid/v1" }),
    reasoning_effort: null,
  },
  limits: {
    max_model_calls: 64,
    max_tool_calls: 64,
    max_tokens: 1_000_000,
    max_parallel_tools: 4,
    max_response_bytes: 1_048_576,
    max_tool_output_bytes: 262_144,
    max_context_bytes: 4_194_304,
    operation_timeout_ms: 30_000,
    cleanup_timeout_ms: 1_000,
    active_budget_ms: 600_000,
  },
  tools: [
    {
      name: "lookup",
      version: "1",
      description: "Look up record n",
      input_schema: {
        type: "object",
        required: ["n"],
        properties: {
          n: { type: "integer" },
        },
      },
      retry: "ReadOnly",
      execution: "Sequential",
      requires_approval: false,
    },
  ],
  subagents: [],
  context_window: null,
  memory: null,
  input_schema: true,
  output_schema: { type: "string" },
} as const;

interface OpenAIChatMessage {
  role?: string;
  content?: string | null;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: {
      name?: string;
      arguments?: string;
    };
  }>;
}

function extractSeenFromOpenAI(rawMessages: readonly OpenAIChatMessage[]): Message[] {
  const out: Message[] = [];
  for (const msg of rawMessages) {
    if (msg.role === "system" || msg.role === "developer") continue;
    if (msg.role === "user") {
      out.push({
        role: "user",
        text: typeof msg.content === "string" ? msg.content : "",
      });
    } else if (msg.role === "assistant") {
      const text = typeof msg.content === "string" ? msg.content : "";
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length > 0) {
        const calls: number[] = [];
        for (const tc of toolCalls) {
          const parsed = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          calls.push(Number(parsed.n));
        }
        out.push({ role: "assistant", text, calls });
      } else {
        out.push({ role: "assistant", text });
      }
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        text: typeof msg.content === "string" ? msg.content : "",
      });
    }
  }
  return out;
}

// Encodes OpenAI Chat Completions SSE compatible with agent/stream.blood for Api.Llama
// + output_schema {"type":"string"} (raw plain-text final answer, usage frame, [DONE]).
function encodeLlamaSse(step: Step): string {
  const frames: string[] = [];
  if ("call" in step) {
    frames.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${step.call}`,
                  type: "function",
                  function: {
                    name: "lookup",
                    arguments: JSON.stringify({ n: step.call }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      })}\n\n`,
    );
  } else {
    frames.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { content: step.answer },
            finish_reason: "stop",
          },
        ],
      })}\n\n`,
    );
  }
  frames.push(
    `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 16, completion_tokens: 8 },
    })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

function completedValue(state: Record<string, unknown>): unknown {
  const phase = state.phase as Record<
    string,
    Record<string, Record<string, Record<string, unknown>>>
  >;
  return phase?.Settled?.["0"]?.Completed?.["0"];
}

export class DraculaBenchDO extends DurableObject<BenchEnv> {
  #seen: Message[] = [];

  constructor(ctx: DurableObjectState, env: BenchEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      initSchema(ctx.storage);
    });
  }

  #host() {
    return {
      storage: this.ctx.storage,
      now: () => Date.now(),
      monoNs: () => performance.now() * 1_000_000,
      modelFetch: async (req: {
        url: string;
        body: Uint8Array;
        timeoutMs: number;
        maxBytes: number;
      }) => {
        const parsed = JSON.parse(dec.decode(req.body)) as {
          messages?: OpenAIChatMessage[];
        };
        const seen = extractSeenFromOpenAI(parsed.messages ?? []);
        this.#seen = seen;
        const step = next(seen);
        return encodeLlamaSse(step);
      },
      toolExec: async (req: {
        name: string;
        arguments: { n?: number };
      }) => {
        if (req.name === "lookup") {
          return { kind: "complete", value: payload(Number(req.arguments?.n ?? 0)) };
        }
        return { kind: "failed", value: `unknown tool ${req.name}` };
      },
    };
  }

  async wake(): Promise<BenchWakeResult> {
    const t0 = performance.now();
    await invokeDracula(this.#host(), "wake", {});
    return { ok: true, durationMs: performance.now() - t0 };
  }

  async turn(t: Turn): Promise<BenchTurnResult> {
    const t0 = performance.now();
    const host = this.#host();
    const submitted = (await invokeDracula(host, "submit", {
      agent: BENCH_AGENT,
      conversation: CONVERSATION_ID,
      key: t.id,
      input: t.text,
      expires_at_ms: null,
    })) as { id: string };
    const driven = (await invokeDracula(host, "drive", {
      agent: BENCH_AGENT,
      id: submitted.id,
    })) as { state: Record<string, unknown> };
    const answer = completedValue(driven.state);
    if (typeof answer !== "string") {
      throw new Error(
        `Dracula turn ${t.id} did not settle Completed(string): ${JSON.stringify(driven.state.phase)}`,
      );
    }
    const durationMs = performance.now() - t0;
    return {
      id: t.id,
      answer,
      fingerprint: await fingerprint(this.#seen),
      durationMs,
    };
  }

  async seed(turns: Turn[]): Promise<BenchSeedResult> {
    const t0 = performance.now();
    for (const t of turns) {
      await this.turn(t);
    }
    const durationMs = performance.now() - t0;
    return {
      turns: turns.length,
      fingerprint: await fingerprint(this.#seen),
      durationMs,
    };
  }

  async stats(): Promise<BenchStatsResult> {
    return {
      bytes: this.ctx.storage.sql.databaseSize,
      tables: tables(this.ctx.storage.sql),
      pool: invokeDracula.stats(),
    };
  }
}

export default serve("dracula");
