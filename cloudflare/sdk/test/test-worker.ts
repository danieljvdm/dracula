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

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  bindEffectAgent,
  defineEffectAgent,
  defineEffectPlugin,
  defineEffectTool,
  DraculaAuthorizer,
  DraculaCompactionStrategy,
  DraculaEffectDO,
  DraculaHooks,
  DraculaMemory,
  DraculaModel,
  DraculaProgress,
  DraculaToolRejected,
  DraculaTracer,
  type DraculaCompactionInput,
  type DraculaFailureReport,
} from "../src/effect-do.ts";

class GreetingService extends Context.Service<
  GreetingService,
  { readonly greet: (name: string) => Effect.Effect<string> }
>()("test/GreetingService") {
  static readonly layer = Layer.succeed(GreetingService, {
    greet: (name) => Effect.succeed(`hello:${name}`),
  });
}

export class EffectAgentDO extends DraculaEffectDO {
  readonly seenRequests: Array<{ instructions: string; messages: unknown[] }> = [];
  readonly spans: DraculaSpanRecord[] = [];
  readonly progressKinds: string[] = [];
  readonly compactionInputs: DraculaCompactionInput[] = [];
  readonly failures: DraculaFailureReport[] = [];

  scriptModel(steps: ScriptStep[]): void {
    this.ctx.storage.kv.put("effect_script", { steps, next: 0 });
  }

  setCompactionMode(mode: "default" | "apply" | "summarize" | "skip"): void {
    this.ctx.storage.kv.put("compaction_mode", mode);
  }

  protected override effectAgent() {
    const plugin = defineEffectPlugin({
      name: "demo",
      instructions: "Effect-configured plugin.",
      tools: [
        defineEffectTool({
          name: "greet",
          description: "Greet someone by name",
          schema: Schema.Struct({ name: Schema.String }),
          retry: "ReadOnly",
          execute: ({ name }) =>
            name === "bad"
              ? Effect.fail(new DraculaToolRejected({ reason: "name not allowed" }))
              : GreetingService.use((svc) => svc.greet(name)),
        }),
        defineEffectTool({
          name: "hook_blocked",
          description: "Tool blocked by Effect DraculaHooks layer",
          parameters: { type: "object", properties: {} },
          retry: "ReadOnly",
          execute: () => Effect.succeed("should-not-run"),
        }),
        defineEffectTool({
          name: "auth_denied",
          description: "Tool denied by Effect DraculaAuthorizer layer",
          parameters: { type: "object", properties: {} },
          retry: "ReadOnly",
          execute: () => Effect.succeed("should-not-run"),
        }),
      ],
    });

    const agent = defineEffectAgent({
      id: "effect-layer-agent",
      instructions: "Base Effect instructions.",
      model: defineModel({ api: "Llama", model: "scripted", baseUrl: "https://scripted.local/v1" }),
      memory: { maxBytes: 4096, maxItems: 4, sentences: 2 },
      plugins: [plugin],
    });

    const dec = new TextDecoder();
    const layers = Layer.mergeAll(
      GreetingService.layer,
      DraculaCompactionStrategy.layer({
        plan: (input) =>
          Effect.sync(() => {
            this.compactionInputs.push(input);
            const mode = this.ctx.storage.kv.get<string>("compaction_mode") ?? "default";
            if (mode === "apply" && input.entry_count >= 2) {
              return { _tag: "Apply" as const, summary: "effect-compacted-summary", kept: 1 };
            }
            if (mode === "summarize" && input.entry_count >= 2) {
              return {
                _tag: "Summarize" as const,
                kept: 1,
                summaryTokens: 512,
                prompt: "Effect custom summarize prompt",
              };
            }
            if (mode === "skip") return { _tag: "Skip" as const };
            return { _tag: "Default" as const };
          }),
      }),
      DraculaHooks.layer({
        beforeRequest: (req) =>
          Effect.succeed({
            _tag: "Rewrite",
            instructions: `${req.instructions}\n[effect-hook-injected]`,
            extraContext: [{ source: "effect-hook", turn: req.turn }],
          }),
        beforeTool: (ctx) =>
          Effect.succeed(
            ctx.name === "hook_blocked"
              ? { _tag: "Block", reason: "blocked-by-effect-hook" }
              : { _tag: "Allow" },
          ),
        afterTool: (ctx, output) =>
          Effect.succeed(
            ctx.name === "greet" && output.output_kind === "complete" && typeof output.value === "string"
              ? { _tag: "Replace", value: `${output.value}:post-hook` }
              : { _tag: "Continue" },
          ),
        afterModelFailure: (report) =>
          Effect.sync(() => {
            this.failures.push(report);
          }),
      }),
      DraculaAuthorizer.layer({
        authorize: (ctx) => Effect.succeed(ctx.name !== "auth_denied"),
      }),
      DraculaMemory.layer({
        recall: (conversation) =>
          Effect.succeed([{ memory_source: "effect-layer", conversation }]),
      }),
      DraculaTracer.layer({
        record: (span) =>
          Effect.sync(() => {
            this.spans.push(span);
          }),
      }),
      DraculaProgress.layer({
        emit: (_runId, ev) =>
          Effect.sync(() => {
            if (typeof ev.kind === "string") this.progressKinds.push(ev.kind);
          }),
      }),
      DraculaModel.layer({
        fetch: (req) =>
          Effect.tryPromise(async () => {
            const parsed = JSON.parse(dec.decode(req.body)) as { messages?: Array<{ role: string; content: unknown }> };
            const sysMsg = parsed.messages?.find((m) => m.role === "system" || m.role === "developer");
            this.seenRequests.push({
              instructions: typeof sysMsg?.content === "string" ? sysMsg.content : JSON.stringify(sysMsg?.content ?? ""),
              messages: parsed.messages ?? [],
            });
            const script = this.ctx.storage.kv.get<{ steps: ScriptStep[]; next: number }>("effect_script");
            if (!script || script.next >= script.steps.length) {
              await Promise.resolve();
              throw new Error("effect script exhausted");
            }
            const step = script.steps[script.next];
            script.next += 1;
            this.ctx.storage.kv.put("effect_script", script);
            if (step.type === "error") {
              await Promise.resolve();
              throw new Error(step.message ?? "upstream 503");
            }
            if (step.type === "hang") {
              return await new Promise<string>((_res, rej) => {
                req.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
              });
            }
            return encodeSse(step);
          }),
      }),
    );

    return bindEffectAgent(agent, layers);
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("ok");
  },
};
