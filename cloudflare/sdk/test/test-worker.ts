import { DurableObject } from "cloudflare:workers";
import {
  DraculaHost,
  defineAgent,
  defineModel,
  definePlugin,
  defineTool,
  type DraculaSpanRecord,
} from "../src/index.ts";

export type ScriptStep =
  | { readonly type: "final"; readonly value: string }
  | { readonly type: "tool"; readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }
  | { readonly type: "error"; readonly message?: string }
  | { readonly type: "hang" };

function encodeSse(step: Exclude<ScriptStep, { type: "hang" } | { type: "error" }>): string {
  const frames: string[] = [];
  if (step.type === "final") {
    frames.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: step.value }, finish_reason: null }] })}\n\n`);
    frames.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  } else {
    frames.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    frames.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  }
  frames.push(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 16, completion_tokens: 8 } })}\n\n`);
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

export class TestAgentDO extends DurableObject {
  #offset = 0;
  readonly spans: DraculaSpanRecord[] = [];
  readonly hanging = Promise.withResolvers<void>();
  readonly host: DraculaHost;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.#offset = ctx.storage.kv.get<number>("offset") ?? 0;

    const testPlugin = definePlugin({
      name: "ops",
      instructions: "Test tools plugin.",
      tools: [
        defineTool({
          name: "sleep",
          description: "Sleep for ms",
          retry: "ReadOnly",
          execution: "Sequential",
          execute: (args) => ({ kind: "wait_until", at_ms: this.now() + Number(args.ms ?? 1000) }),
        }),
        defineTool({
          name: "wait_gate",
          description: "Wait for a durable signal",
          retry: "ReadOnly",
          execution: "Sequential",
          execute: (args) => ({
            kind: "wait_signal",
            signal_name: String(args.name ?? "deploy"),
            signal_key: String(args.key ?? "k1"),
            deadline_ms: args.ttl_ms ? this.now() + Number(args.ttl_ms) : null,
          }),
        }),
        defineTool({
          name: "mutate_once",
          description: "Non-retryable mutation",
          retry: "Never",
          execution: "Sequential",
          execute: async (args) => {
            const count = (this.ctx.storage.kv.get<number>("side_effects") ?? 0) + 1;
            this.ctx.storage.kv.put("side_effects", count);
            if (args.hang) {
              this.hanging.resolve();
              return await new Promise(() => {});
            }
            return { kind: "complete", value: `mutated:${count}` };
          },
        }),
        defineTool({
          name: "mcp__sentry__search_issues",
          description: "Search Sentry error issues",
          deferred: true,
          group: "sentry",
          retry: "ReadOnly",
          outputLimits: { maxLines: 2, retain: "Tail" },
          execute: () => ({ kind: "complete", value: "line1\nline2\nerr-a\nerr-b" }),
        }),
      ],
    });

    const scout = defineAgent({
      id: "test-scout",
      instructions: "Read-only scout.",
      model: defineModel({ api: "Llama", model: "scripted", baseUrl: "https://scripted.local/v1" }),
      limits: { maxModelCalls: 6, maxToolCalls: 8, maxTokens: 40_000, activeBudgetMs: 120_000 },
      tools: [
        defineTool({
          name: "ping",
          description: "Ping",
          retry: "ReadOnly",
          execute: () => ({ kind: "complete", value: "pong" }),
        }),
      ],
    });

    const agent = defineAgent({
      id: "sdk-test-agent",
      instructions: "Be concise.",
      model: defineModel({ api: "Llama", model: "scripted", baseUrl: "https://scripted.local/v1" }),
      retry: { maxRetries: 2, initialDelayMs: 1_000, maxDelayMs: 5_000, multiplier: 2 },
      plugins: [testPlugin],
      subagents: [{ name: "scout", description: "Delegate research", agent: scout }],
    });

    this.host = new DraculaHost({
      storage: ctx.storage,
      agent,
      now: () => this.now(),
      onSpan: (span) => {
        this.spans.push(span);
      },
      modelFetch: async ({ signal }) => {
        const script = this.ctx.storage.kv.get<{ steps: ScriptStep[]; next: number }>("script");
        if (!script || script.next >= script.steps.length) {
          throw new Error("script exhausted");
        }
        const step = script.steps[script.next];
        script.next += 1;
        this.ctx.storage.kv.put("script", script);
        if (step.type === "hang") {
          this.hanging.resolve();
          return await new Promise<string>((_res, rej) => {
            signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          });
        }
        if (step.type === "error") {
          await Promise.resolve();
          throw new Error(step.message ?? "upstream 503");
        }
        return encodeSse(step);
      },
    });
  }

  now(): number {
    return Date.now() + this.#offset;
  }

  offset(): number {
    return this.#offset;
  }

  advance(ms: number): void {
    this.#offset += ms;
    this.ctx.storage.kv.put("offset", this.#offset);
  }

  scriptModel(steps: ScriptStep[]): void {
    this.ctx.storage.kv.put("script", { steps, next: 0 });
  }

  sideEffects(): number {
    return this.ctx.storage.kv.get<number>("side_effects") ?? 0;
  }

  override async alarm(): Promise<void> {
    await this.host.onAlarm(this.#offset);
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("ok");
  },
};
