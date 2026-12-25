import { DurableObject } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as AiTool from "effect/ai/Tool";
import * as AiToolkit from "effect/ai/Toolkit";
import {
  Agent,
  Authorizer,
  Compaction,
  DraculaTool,
  Hooks,
  Memory,
  Model,
  Progress,
  Tracer,
  Wait,
  storageFromState,
  toDurableObject,
  type CompactionInput,
  type FailureReport,
  type ResolutionInput,
  type SpanRecord,
} from "../src/index.ts";

export type ScriptStep =
  | { readonly type: "final"; readonly value: string }
  | {
      readonly type: "tool";
      readonly id: string;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }
  | { readonly type: "error"; readonly message?: string }
  | { readonly type: "hang" };

function encodeSse(step: Exclude<ScriptStep, { type: "hang" } | { type: "error" }>): string {
  const frames: string[] = [];
  if (step.type === "final") {
    frames.push(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: step.value }, finish_reason: null }] })}\n\n`,
    );
    frames.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  } else {
    frames.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: step.id,
                  type: "function",
                  function: { name: step.name, arguments: JSON.stringify(step.arguments) },
                },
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

// ---------------------------------------------------------------------------
// 1. OpsAgent: standard `effect/ai` Tool/Toolkit + signals + alarms + retries + BM25 + subagents
// ---------------------------------------------------------------------------

const SleepTool = AiTool.make("sleep", {
  description: "Sleep across DO alarm for ms",
  parameters: Schema.Struct({ ms: Schema.Number }),
  success: Wait.Schema,
}).annotate(AiTool.Readonly, true);

const WaitGateTool = AiTool.make("wait_gate", {
  description: "Wait for a durable signal",
  parameters: Schema.Struct({
    name: Schema.String,
    key: Schema.String,
    ttl_ms: Schema.optional(Schema.Number),
  }),
  success: Wait.Schema,
}).annotate(AiTool.Readonly, true);

const MutateOnceTool = AiTool.make("mutate_once", {
  description: "Non-retryable side-effecting mutation",
  parameters: Schema.Struct({ hang: Schema.optional(Schema.Boolean) }),
  success: Schema.String,
}); // No Readonly/Idempotent annotation -> Blood `retry: "Never"`

const SentrySearchTool = AiTool.make("mcp__sentry__search_issues", {
  description: "Search Sentry error issues",
  parameters: Schema.Struct({}),
  success: Schema.String,
})
  .annotate(AiTool.Readonly, true)
  .annotate(AiTool.DeferLoading, true)
  .annotate(DraculaTool.Group, "sentry")
  .annotate(DraculaTool.OutputLimits, { maxLines: 2, retain: "Tail" });

const PingTool = AiTool.make("ping", {
  description: "Ping",
  parameters: Schema.Struct({}),
  success: Schema.String,
}).annotate(AiTool.Readonly, true);

const OpsToolkit = AiToolkit.make(SleepTool, WaitGateTool, MutateOnceTool, SentrySearchTool);
const ScoutToolkit = AiToolkit.make(PingTool);

const ScoutSubagent = Agent.subagent({
  id: "test-scout",
  description: "Delegate research",
  instructions: "Read-only scout.",
  toolkit: ScoutToolkit,
  limits: { maxModelCalls: 6, maxToolCalls: 8, maxTokens: 40_000, activeBudgetMs: 120_000 },
});

class OpsAgent extends Agent.Service<OpsAgent>()("test/OpsAgent", {
  id: "ops-effect-agent",
  instructions: "Be concise.",
  toolkit: OpsToolkit,
  subagents: { scout: ScoutSubagent },
  retry: { maxRetries: 2, initialDelayMs: 1_000, maxDelayMs: 5_000, multiplier: 2 },
}) {}

export class OpsAgentDO extends DurableObject {
  #offset = 0;
  readonly spans: SpanRecord[] = [];
  readonly hanging = Promise.withResolvers<void>();
  readonly #runtime: ManagedRuntime.ManagedRuntime<OpsAgent, never>;

  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    this.#offset = ctx.storage.kv.get<number>("offset") ?? 0;

    const opsHandlers = OpsToolkit.toLayer({
      sleep: ({ ms }) => Effect.sync(() => Wait.until(this.now() + ms)),
      wait_gate: ({ name, key, ttl_ms }) =>
        Effect.sync(() =>
          Wait.signal({ name, key, deadlineMs: ttl_ms ? this.now() + ttl_ms : null }),
        ),
      mutate_once: ({ hang }) =>
        Effect.promise(async () => {
          const count = (this.ctx.storage.kv.get<number>("side_effects") ?? 0) + 1;
          this.ctx.storage.kv.put("side_effects", count);
          if (hang) {
            this.hanging.resolve();
            return await new Promise<string>(() => {});
          }
          return `mutated:${count}`;
        }),
      mcp__sentry__search_issues: () => Effect.succeed("line1\nline2\nerr-a\nerr-b"),
    });

    const scoutHandlers = ScoutToolkit.toLayer({
      ping: () => Effect.succeed("pong"),
    });

    const scriptedModel = Model.layer({
      config: { model: "scripted", baseUrl: "https://scripted.local/v1", api: "Llama" },
      fetch: ({ signal }) =>
        Effect.tryPromise(async () => {
          const script = this.ctx.storage.kv.get<{ steps: ScriptStep[]; next: number }>("script");
          if (!script || script.next >= script.steps.length) {
            await Promise.resolve();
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
        }),
    });

    const agentLayer = OpsAgent.layer.pipe(
      Layer.provide(opsHandlers),
      Layer.provide(scoutHandlers),
      Layer.provide(scriptedModel),
      Layer.provide(
        Tracer.layer((span) =>
          Effect.sync(() => {
            this.spans.push(span);
          }),
        ),
      ),
      Layer.provide(storageFromState(ctx, { now: () => this.now() })),
    );

    this.#runtime = ManagedRuntime.make(agentLayer);
  }

  now(): number {
    return Date.now() + this.#offset;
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

  submit(params: Parameters<OpsAgent["Service"]["submit"]>[0]) {
    return this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.submit(params)));
  }

  resolve(id: string, callId: string, resolution: ResolutionInput) {
    return this.#runtime.runPromise(
      Effect.flatMap(OpsAgent, (a) => a.resolve(id, callId, resolution, this.#offset)),
    );
  }

  deliverSignal(id: string, name: string, key: string, value: unknown) {
    return this.#runtime.runPromise(
      Effect.flatMap(OpsAgent, (a) => a.deliverSignal(id, name, key, value, this.#offset)),
    );
  }

  status(id: string) {
    return this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.status(id)));
  }

  history(conversation: string) {
    return this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.history(conversation)));
  }

  waitIdle() {
    return this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.waitIdle));
  }

  storageStats() {
    return this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.storageStats));
  }

  override async alarm(): Promise<void> {
    await this.#runtime.runPromise(Effect.flatMap(OpsAgent, (a) => a.onAlarm(this.#offset)));
  }
}

// ---------------------------------------------------------------------------
// 2. LayeredAgent: pure `toDurableObject` + Effect DI + 1-to-1 Blood layer overrides
// ---------------------------------------------------------------------------

class GreetingService extends Context.Service<
  GreetingService,
  { readonly greet: (name: string) => Effect.Effect<string> }
>()("test/GreetingService") {
  static readonly layer = Layer.succeed(GreetingService, {
    greet: (name) => Effect.succeed(`hello:${name}`),
  });
}

const GreetTool = AiTool.make("greet", {
  description: "Greet someone by name",
  parameters: Schema.Struct({ name: Schema.String }),
  success: Schema.String,
}).annotate(AiTool.Readonly, true);

const HookBlockedTool = AiTool.make("hook_blocked", {
  description: "Tool blocked by Effect Hooks layer",
  parameters: Schema.Struct({}),
  success: Schema.String,
}).annotate(AiTool.Readonly, true);

const AuthDeniedTool = AiTool.make("auth_denied", {
  description: "Tool denied by Effect Authorizer layer",
  parameters: Schema.Struct({}),
  success: Schema.String,
}).annotate(AiTool.Readonly, true);

const LayeredToolkit = AiToolkit.make(GreetTool, HookBlockedTool, AuthDeniedTool);

const LayeredToolkitLive = LayeredToolkit.toLayer(
  Effect.gen(function* () {
    const greeter = yield* GreetingService;
    return {
      greet: ({ name }) => greeter.greet(name),
      hook_blocked: () => Effect.succeed("should-not-run"),
      auth_denied: () => Effect.succeed("should-not-run"),
    };
  }),
);

class LayeredAgent extends Agent.Service<LayeredAgent>()("test/LayeredAgent", {
  id: "layered-effect-agent",
  instructions: "Base Effect instructions.",
  toolkit: LayeredToolkit,
  memory: { maxBytes: 4096, maxItems: 4, sentences: 2 },
}) {}

const dec = new TextDecoder();

export class LayeredAgentDO extends toDurableObject(LayeredAgent, (_env, ctx) => {
  const scriptedModel = Model.layer({
    config: { model: "scripted", baseUrl: "https://scripted.local/v1", api: "Llama" },
    fetch: (req) =>
      Effect.tryPromise(async () => {
        const parsed = JSON.parse(dec.decode(req.body)) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        const sysMsg = parsed.messages?.find((m) => m.role === "system" || m.role === "developer");
        const reqs =
          ctx.storage.kv.get<Array<{ instructions: string; messages: unknown[] }>>("seen_reqs") ?? [];
        reqs.push({
          instructions:
            typeof sysMsg?.content === "string" ? sysMsg.content : JSON.stringify(sysMsg?.content ?? ""),
          messages: parsed.messages ?? [],
        });
        ctx.storage.kv.put("seen_reqs", reqs);

        const script = ctx.storage.kv.get<{ steps: ScriptStep[]; next: number }>("script");
        if (!script || script.next >= script.steps.length) {
          await Promise.resolve();
          throw new Error("script exhausted");
        }
        const step = script.steps[script.next];
        script.next += 1;
        ctx.storage.kv.put("script", script);
        if (step.type === "error") {
          await Promise.resolve();
          throw new Error(step.message ?? "upstream 503");
        }
        return encodeSse(step as Exclude<ScriptStep, { type: "hang" } | { type: "error" }>);
      }),
  });

  const customCompaction = Compaction.layer((input: CompactionInput) =>
    Effect.sync(() => {
      const count = (ctx.storage.kv.get<number>("compaction_calls") ?? 0) + 1;
      ctx.storage.kv.put("compaction_calls", count);
      const mode = ctx.storage.kv.get<string>("compaction_mode") ?? "default";
      if (mode === "apply" && input.entryCount >= 2) {
        return Compaction.apply({ summary: "effect-compacted-summary", kept: 1 });
      }
      if (mode === "summarize" && input.entryCount >= 2) {
        return Compaction.summarize({
          kept: 1,
          summaryTokens: 512,
          prompt: "Effect custom summarize prompt",
        });
      }
      if (mode === "skip") return Compaction.skip;
      return Compaction.default;
    }),
  );

  const customHooks = Hooks.layer({
    beforeRequest: (req) =>
      Effect.succeed(
        Hooks.rewrite({
          instructions: `${req.instructions}\n[effect-hook-injected]`,
          extraContext: [{ source: "effect-hook", turn: req.turn }],
        }),
      ),
    beforeTool: (call) =>
      Effect.succeed(call.name === "hook_blocked" ? Hooks.block("blocked-by-effect-hook") : Hooks.allow),
    afterTool: (call, out) =>
      Effect.succeed(
        call.name === "greet" && out.kind === "complete" && typeof out.value === "string"
          ? Hooks.replace(`${out.value}:post-hook`)
          : Hooks.continue,
      ),
    afterModelFailure: (report: FailureReport) =>
      Effect.sync(() => {
        const list = ctx.storage.kv.get<FailureReport[]>("failures") ?? [];
        list.push(report);
        ctx.storage.kv.put("failures", list);
      }),
  });

  const customAuthorizer = Authorizer.layer((call) => Effect.succeed(call.name !== "auth_denied"));

  const customMemory = Memory.layer((conversation) =>
    Effect.succeed([{ memory_source: "effect-layer", conversation }]),
  );

  const customTracer = Tracer.layer((span) =>
    Effect.sync(() => {
      const list = ctx.storage.kv.get<SpanRecord[]>("spans") ?? [];
      list.push(span);
      ctx.storage.kv.put("spans", list);
    }),
  );

  const customProgress = Progress.layer((_runId, ev) =>
    Effect.sync(() => {
      if (typeof ev.kind === "string") {
        const list = ctx.storage.kv.get<string[]>("progress") ?? [];
        list.push(ev.kind);
        ctx.storage.kv.put("progress", list);
      }
    }),
  );

  return LayeredAgent.layer.pipe(
    Layer.provide(LayeredToolkitLive),
    Layer.provide(GreetingService.layer),
    Layer.provide(customCompaction),
    Layer.provide(customHooks),
    Layer.provide(customAuthorizer),
    Layer.provide(customMemory),
    Layer.provide(customTracer),
    Layer.provide(customProgress),
    Layer.provide(scriptedModel),
  );
}) {
  scriptModel(steps: ScriptStep[]): void {
    this.ctx.storage.kv.put("script", { steps, next: 0 });
  }

  setCompactionMode(mode: "default" | "apply" | "summarize" | "skip"): void {
    this.ctx.storage.kv.put("compaction_mode", mode);
  }

  inspect() {
    return {
      seenRequests:
        this.ctx.storage.kv.get<Array<{ instructions: string; messages: unknown[] }>>("seen_reqs") ?? [],
      spans: this.ctx.storage.kv.get<SpanRecord[]>("spans") ?? [],
      progressKinds: this.ctx.storage.kv.get<string[]>("progress") ?? [],
      compactionCalls: this.ctx.storage.kv.get<number>("compaction_calls") ?? 0,
    };
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response("ok");
  },
};
