// Effect v4 configuration & Blood-layer bridge for `@dracula/cloudflare` (`dracula.wasm`).
//
// Maps Effect `Context.Service` + `Layer` 1-to-1 onto Blood's typed service layers across Wasm+JSPI:
// - `DraculaCompactionStrategy` <-> Blood `agent.CompactionStrategy`
// - `DraculaHooks`              <-> Blood `agent.Hooks`
// - `DraculaAuthorizer`         <-> Blood `agent.Authorizer`
// - `DraculaMemory`             <-> Blood `agent.Memory`
// - `DraculaModel`              <-> Blood `agent.Model`
// - `DraculaTracer`             <-> Blood `agent.Tracer`
// - `DraculaProgress`           <-> Blood `agent.Progress`
//
// Any Blood layer NOT provided in your Effect `Layer` stays 100% native inside Blood Wasm with
// zero JSPI boundary crossings. Tool `Schema` definitions compile lazily on first use.
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  defineAgent,
  defineModel,
  definePlugin,
  defineTool,
  type CompiledAgent,
  type ContextWindowInput,
  type LimitsInput,
  type ModelConfigInput,
  type OutputLimitsInput,
  type RetryPolicyInput,
  type ToolRetryInput,
} from "./config.ts";
import {
  DraculaHost as DraculaHostBase,
  defaultModelFetch,
  type DraculaHostStorage,
  type DraculaHttpGetRequest,
  type DraculaModelFetchRequest,
  type DraculaSignalDelivery,
  type DraculaSpanRecord,
  type DraculaSubmitParams,
  type DraculaWakeSchedule,
  type DraculaWasmSource,
} from "./host.ts";
import {
  DRACULA_CAP_AUTHORIZER,
  DRACULA_CAP_COMPACTION,
  DRACULA_CAP_HOOKS,
  DRACULA_CAP_MEMORY,
  type DraculaLayerCallRequest,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";
import { loadDraculaWasm } from "./wasm-loader.ts";

export { defineModel };

// ---------------------------------------------------------------------------
// Typed Effect tool errors
// ---------------------------------------------------------------------------

export class DraculaToolRejected extends Data.TaggedError("DraculaToolRejected")<{
  readonly reason: string;
}> {}

export class DraculaToolFailed extends Data.TaggedError("DraculaToolFailed")<{
  readonly value: unknown;
}> {}

// ---------------------------------------------------------------------------
// 1-to-1 Effect Service bridges for Blood engine layers
// ---------------------------------------------------------------------------

export interface DraculaCompactionInput {
  readonly run_id: string;
  readonly conversation_id: string;
  readonly turn: number;
  readonly estimated_tokens: number;
  readonly history_bytes: number;
  readonly entry_count: number;
  readonly window?: {
    readonly tokens: number;
    readonly reserve_tokens: number;
    readonly keep_recent_tokens: number;
    readonly summary_tokens: number;
  } | null;
  readonly remaining_tokens: number;
  readonly default_compact: boolean;
  readonly default_kept: number;
  readonly default_summary_tokens: number;
  readonly default_prompt: string;
  readonly history: readonly unknown[];
}

export type DraculaCompactionDecision =
  | { readonly _tag: "Default" }
  | { readonly _tag: "Skip" }
  | {
      readonly _tag: "Summarize";
      readonly kept: number;
      readonly summaryTokens: number;
      readonly prompt: string;
    }
  | {
      readonly _tag: "Apply";
      readonly summary: string;
      readonly kept: number;
    };

export interface DraculaCompactionStrategyService {
  readonly plan: (input: DraculaCompactionInput) => Effect.Effect<DraculaCompactionDecision>;
}

/** Maps 1-to-1 onto Blood `agent.CompactionStrategy`. */
export class DraculaCompactionStrategy extends Context.Service<
  DraculaCompactionStrategy,
  DraculaCompactionStrategyService
>()("@dracula/cloudflare/CompactionStrategy") {
  static layer(impl: DraculaCompactionStrategyService): Layer.Layer<DraculaCompactionStrategy> {
    return Layer.succeed(DraculaCompactionStrategy, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaCompactionStrategyService, E, R>,
  ): Layer.Layer<DraculaCompactionStrategy, E, R> {
    return Layer.effect(DraculaCompactionStrategy, effect);
  }
}

export interface DraculaBeforeRequest {
  readonly run_id: string;
  readonly instructions: string;
  readonly model: string;
  readonly turn: number;
  readonly remaining_tokens: number;
  readonly timeout_ms: number;
  readonly allow_tool_calls: boolean;
  readonly history_count: number;
  readonly derived_context_count: number;
}

export type DraculaRequestAction =
  | { readonly _tag: "Continue" }
  | {
      readonly _tag: "Rewrite";
      readonly instructions?: string;
      readonly extraContext?: readonly unknown[];
    };

export type DraculaToolAction =
  | { readonly _tag: "Allow" }
  | { readonly _tag: "Block"; readonly reason: string };

export interface DraculaAfterToolOutput {
  readonly output_kind: "complete" | "failed" | "wait";
  readonly value?: unknown;
}

export type DraculaPostToolAction =
  | { readonly _tag: "Continue" }
  | { readonly _tag: "Replace"; readonly value: unknown }
  | { readonly _tag: "Fail"; readonly message: string };

export interface DraculaFailureReport {
  readonly run_id: string;
  readonly model: string;
  readonly turn: number;
  readonly reason: string;
  readonly retryable: boolean;
}

export interface DraculaHooksService {
  readonly beforeRequest?: (req: DraculaBeforeRequest) => Effect.Effect<DraculaRequestAction>;
  readonly beforeTool?: (ctx: DraculaToolExecRequest) => Effect.Effect<DraculaToolAction>;
  readonly afterTool?: (
    ctx: DraculaToolExecRequest,
    output: DraculaAfterToolOutput,
  ) => Effect.Effect<DraculaPostToolAction>;
  readonly afterModelFailure?: (report: DraculaFailureReport) => Effect.Effect<void>;
}

/** Maps 1-to-1 onto Blood `agent.Hooks` (`Model.WithHooks` + `Tools.WithHooks`). */
export class DraculaHooks extends Context.Service<DraculaHooks, DraculaHooksService>()(
  "@dracula/cloudflare/Hooks",
) {
  static layer(impl: DraculaHooksService): Layer.Layer<DraculaHooks> {
    return Layer.succeed(DraculaHooks, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaHooksService, E, R>,
  ): Layer.Layer<DraculaHooks, E, R> {
    return Layer.effect(DraculaHooks, effect);
  }
}

export interface DraculaAuthorizerService {
  readonly authorize: (ctx: DraculaToolExecRequest) => Effect.Effect<boolean>;
}

/** Maps 1-to-1 onto Blood `agent.Authorizer`. */
export class DraculaAuthorizer extends Context.Service<
  DraculaAuthorizer,
  DraculaAuthorizerService
>()("@dracula/cloudflare/Authorizer") {
  static layer(impl: DraculaAuthorizerService): Layer.Layer<DraculaAuthorizer> {
    return Layer.succeed(DraculaAuthorizer, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaAuthorizerService, E, R>,
  ): Layer.Layer<DraculaAuthorizer, E, R> {
    return Layer.effect(DraculaAuthorizer, effect);
  }
}

export interface DraculaMemoryPolicy {
  readonly max_bytes: number;
  readonly max_items: number;
  readonly sentences: number;
}

export interface DraculaMemoryService {
  readonly recall: (
    conversation: string,
    policy: DraculaMemoryPolicy,
  ) => Effect.Effect<readonly unknown[]>;
}

/** Maps 1-to-1 onto Blood `agent.Memory` (overrides `agent.Memory.Stored` when provided). */
export class DraculaMemory extends Context.Service<DraculaMemory, DraculaMemoryService>()(
  "@dracula/cloudflare/Memory",
) {
  static layer(impl: DraculaMemoryService): Layer.Layer<DraculaMemory> {
    return Layer.succeed(DraculaMemory, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaMemoryService, E, R>,
  ): Layer.Layer<DraculaMemory, E, R> {
    return Layer.effect(DraculaMemory, effect);
  }
}

export interface DraculaModelService {
  readonly fetch: (req: DraculaModelFetchRequest) => Effect.Effect<string | Uint8Array, unknown>;
}

/** Maps 1-to-1 onto Blood `agent.Model` (`Model.Worker` transport). */
export class DraculaModel extends Context.Service<DraculaModel, DraculaModelService>()(
  "@dracula/cloudflare/Model",
) {
  static layer(impl: DraculaModelService): Layer.Layer<DraculaModel> {
    return Layer.succeed(DraculaModel, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaModelService, E, R>,
  ): Layer.Layer<DraculaModel, E, R> {
    return Layer.effect(DraculaModel, effect);
  }
}

export interface DraculaTracerService {
  readonly record: (span: DraculaSpanRecord) => Effect.Effect<void>;
}

/** Maps 1-to-1 onto Blood `agent.Tracer` (`Tracer.Worker`). */
export class DraculaTracer extends Context.Service<DraculaTracer, DraculaTracerService>()(
  "@dracula/cloudflare/Tracer",
) {
  static layer(impl: DraculaTracerService): Layer.Layer<DraculaTracer> {
    return Layer.succeed(DraculaTracer, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaTracerService, E, R>,
  ): Layer.Layer<DraculaTracer, E, R> {
    return Layer.effect(DraculaTracer, effect);
  }
}

export interface DraculaProgressService {
  readonly emit: (runId: string, event: Record<string, unknown>) => Effect.Effect<void>;
}

/** Maps 1-to-1 onto Blood `agent.Progress` (`Progress.Worker`). */
export class DraculaProgress extends Context.Service<DraculaProgress, DraculaProgressService>()(
  "@dracula/cloudflare/Progress",
) {
  static layer(impl: DraculaProgressService): Layer.Layer<DraculaProgress> {
    return Layer.succeed(DraculaProgress, impl);
  }
  static layerEffect<E, R>(
    effect: Effect.Effect<DraculaProgressService, E, R>,
  ): Layer.Layer<DraculaProgress, E, R> {
    return Layer.effect(DraculaProgress, effect);
  }
}

export type DraculaEngineServices =
  | DraculaCompactionStrategy
  | DraculaHooks
  | DraculaAuthorizer
  | DraculaMemory
  | DraculaModel
  | DraculaTracer
  | DraculaProgress;

// ---------------------------------------------------------------------------
// Effect Tool / Plugin / Agent declarative builders
// ---------------------------------------------------------------------------

export type EffectToolResult =
  | DraculaToolExecResponse
  | string
  | number
  | boolean
  | null
  | Record<string, unknown>
  | readonly unknown[];

interface BaseEffectToolConfig {
  readonly name: string;
  readonly version?: string;
  readonly description: string;
  readonly retry?: ToolRetryInput;
  readonly execution?: "Parallel" | "Sequential";
  readonly requiresApproval?: boolean;
  readonly deferred?: boolean;
  readonly group?: string;
  readonly outputLimits?: OutputLimitsInput;
}

export interface SchemaEffectToolConfig<S extends Schema.Top, E, R> extends BaseEffectToolConfig {
  readonly schema: S;
  readonly parameters?: never;
  readonly execute: (
    args: S["Type"],
    ctx: DraculaToolExecRequest,
  ) => Effect.Effect<EffectToolResult, E, R>;
}

export interface JsonEffectToolConfig<E, R> extends BaseEffectToolConfig {
  readonly schema?: never;
  readonly parameters?: Record<string, unknown>;
  readonly execute: (
    args: Record<string, unknown>,
    ctx: DraculaToolExecRequest,
  ) => Effect.Effect<EffectToolResult, E, R>;
}

export interface EffectToolDefinition<R = never> {
  readonly _tag: "EffectToolDefinition";
  readonly name: string;
  readonly version?: string;
  readonly description: string;
  readonly retry?: ToolRetryInput;
  readonly execution?: "Parallel" | "Sequential";
  readonly requiresApproval?: boolean;
  readonly deferred?: boolean;
  readonly group?: string;
  readonly outputLimits?: OutputLimitsInput;
  readonly schema?: Schema.Top;
  readonly parameters?: Record<string, unknown>;
  readonly execute: (
    args: unknown,
    ctx: DraculaToolExecRequest,
  ) => Effect.Effect<EffectToolResult, unknown, R>;
}

export function defineEffectTool<S extends Schema.Top, E = never, R = never>(
  config: SchemaEffectToolConfig<S, E, R>,
): EffectToolDefinition<R>;
export function defineEffectTool<E = never, R = never>(
  config: JsonEffectToolConfig<E, R>,
): EffectToolDefinition<R>;
export function defineEffectTool(
  config: SchemaEffectToolConfig<Schema.Top, unknown, unknown> | JsonEffectToolConfig<unknown, unknown>,
): EffectToolDefinition<unknown> {
  return {
    _tag: "EffectToolDefinition",
    name: config.name,
    version: config.version,
    description: config.description,
    retry: config.retry,
    execution: config.execution,
    requiresApproval: config.requiresApproval,
    deferred: config.deferred,
    group: config.group,
    outputLimits: config.outputLimits,
    schema: "schema" in config ? config.schema : undefined,
    parameters: "parameters" in config ? config.parameters : undefined,
    execute: config.execute as (args: unknown, ctx: DraculaToolExecRequest) => Effect.Effect<EffectToolResult, unknown, unknown>,
  };
}

export interface EffectPluginDefinition<R = never> {
  readonly _tag: "EffectPluginDefinition";
  readonly name: string;
  readonly instructions?: string;
  readonly tools?: ReadonlyArray<EffectToolDefinition<R>>;
  readonly beforeTool?: (
    req: DraculaToolExecRequest,
  ) => Effect.Effect<{ readonly block?: string } | void, never, R>;
}

export function defineEffectPlugin<R = never>(config: {
  readonly name: string;
  readonly instructions?: string;
  readonly tools?: ReadonlyArray<EffectToolDefinition<R>>;
  readonly beforeTool?: (
    req: DraculaToolExecRequest,
  ) => Effect.Effect<{ readonly block?: string } | void, never, R>;
}): EffectPluginDefinition<R> {
  return { _tag: "EffectPluginDefinition", ...config };
}

export interface EffectSubagentDefinition<R = never> {
  readonly name: string;
  readonly description: string;
  readonly agent: EffectAgentDefinition<R>;
}

export interface EffectAgentDefinition<R = never> {
  readonly _tag: "EffectAgentDefinition";
  readonly id: string;
  readonly instructions: string;
  readonly model: ModelConfigInput;
  readonly limits?: LimitsInput;
  readonly retry?: RetryPolicyInput;
  readonly contextWindow?: ContextWindowInput | null;
  readonly memory?: { readonly maxBytes?: number; readonly maxItems?: number; readonly sentences?: number } | null;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly tools?: ReadonlyArray<EffectToolDefinition<R>>;
  readonly plugins?: ReadonlyArray<EffectPluginDefinition<R>>;
  readonly subagents?: ReadonlyArray<EffectSubagentDefinition<R>>;
}

export function defineEffectAgent<R = never>(config: {
  readonly id: string;
  readonly instructions: string;
  readonly model: ModelConfigInput;
  readonly limits?: LimitsInput;
  readonly retry?: RetryPolicyInput;
  readonly contextWindow?: ContextWindowInput | null;
  readonly memory?: { readonly maxBytes?: number; readonly maxItems?: number; readonly sentences?: number } | null;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly tools?: ReadonlyArray<EffectToolDefinition<R>>;
  readonly plugins?: ReadonlyArray<EffectPluginDefinition<R>>;
  readonly subagents?: ReadonlyArray<EffectSubagentDefinition<R>>;
}): EffectAgentDefinition<R> {
  return { _tag: "EffectAgentDefinition", ...config };
}

// ---------------------------------------------------------------------------
// Compilation + Effect-to-Blood layer bridge runtime
// ---------------------------------------------------------------------------

function normalizeToolResult(res: EffectToolResult): DraculaToolExecResponse {
  if (
    typeof res === "object" &&
    res !== null &&
    "kind" in res &&
    typeof (res as { kind?: unknown }).kind === "string"
  ) {
    return res as DraculaToolExecResponse;
  }
  return { kind: "complete", value: res };
}

function compileToolWithRuntime<R>(
  tool: EffectToolDefinition<R>,
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
) {
  // Compile Schema lazily here (when the DO/host initializes, never at Worker module top-level).
  const inputSchema = tool.schema
    ? Schema.toJsonSchemaDocument(tool.schema).schema
    : tool.parameters;
  const decode = tool.schema ? Schema.decodeUnknownEffect(tool.schema) : null;

  return defineTool({
    name: tool.name,
    version: tool.version,
    description: tool.description,
    inputSchema,
    retry: tool.retry,
    execution: tool.execution,
    requiresApproval: tool.requiresApproval,
    deferred: tool.deferred,
    group: tool.group,
    outputLimits: tool.outputLimits,
    execute: (rawArgs, ctx) => {
      const program = decode
        ? decode(rawArgs).pipe(
            Effect.mapError((err) => new DraculaToolRejected({ reason: String(err) })),
            Effect.flatMap((decoded) => tool.execute(decoded, ctx)),
          )
        : tool.execute(rawArgs, ctx);

      return runtime.runPromise(
        program.pipe(
          Effect.map(normalizeToolResult),
          Effect.catch((err): Effect.Effect<DraculaToolExecResponse> => {
            if (err instanceof DraculaToolRejected) {
              return Effect.succeed({ kind: "rejected", reason: err.reason });
            }
            if (err instanceof DraculaToolFailed) {
              return Effect.succeed({ kind: "failed", value: err.value });
            }
            return Effect.succeed({
              kind: "failed",
              value: err instanceof Error ? err.message : String(err),
            });
          }),
        ),
      );
    },
  });
}

function compileAgentWithRuntime<R>(
  def: EffectAgentDefinition<R>,
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
): CompiledAgent {
  const compiled = defineAgent({
    id: def.id,
    instructions: def.instructions,
    model: def.model,
    limits: def.limits,
    retry: def.retry,
    contextWindow: def.contextWindow,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    tools: def.tools?.map((t) => compileToolWithRuntime(t, runtime)),
    plugins: def.plugins?.map((p) =>
      definePlugin({
        name: p.name,
        instructions: p.instructions,
        tools: p.tools?.map((t) => compileToolWithRuntime(t, runtime)),
        beforeTool: p.beforeTool ? (req) => runtime.runPromise(p.beforeTool!(req)) : undefined,
      }),
    ),
    subagents: def.subagents?.map((s) => ({
      name: s.name,
      description: s.description,
      agent: compileAgentWithRuntime(s.agent, runtime),
    })),
  });

  if (def.memory) {
    (compiled.binding as Record<string, unknown>).memory = {
      max_bytes: def.memory.maxBytes ?? 4096,
      max_items: def.memory.maxItems ?? 8,
      sentences: def.memory.sentences ?? 2,
    };
  }
  return compiled;
}

interface ResolvedEngineLayers {
  readonly caps: number;
  readonly compaction?: DraculaCompactionStrategyService;
  readonly hooks?: DraculaHooksService;
  readonly authorizer?: DraculaAuthorizerService;
  readonly memory?: DraculaMemoryService;
  readonly model?: DraculaModelService;
  readonly tracer?: DraculaTracerService;
  readonly progress?: DraculaProgressService;
}

function encodeCompactionDecision(d: DraculaCompactionDecision): Record<string, unknown> {
  switch (d._tag) {
    case "Default":
      return { kind: "default" };
    case "Skip":
      return { kind: "skip" };
    case "Summarize":
      return { kind: "summarize", kept: d.kept, summary_tokens: d.summaryTokens, prompt: d.prompt };
    case "Apply":
      return { kind: "apply", summary: d.summary, kept: d.kept };
  }
}

export interface DraculaEffectHostOptions<R, E = never> {
  readonly storage: DraculaHostStorage;
  readonly agent: EffectAgentDefinition<R>;
  readonly layer: Layer.Layer<R, E, never>;
  readonly wasm?: DraculaWasmSource;
  readonly apiKey?: () => string | undefined;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly modelFetch?: (req: DraculaModelFetchRequest) => Promise<string | Uint8Array>;
  readonly httpGet?: (req: DraculaHttpGetRequest) => Promise<string>;
  readonly onEvent?: (runId: string, event: Record<string, unknown>) => void;
  readonly onSpan?: (span: DraculaSpanRecord) => void;
}

export class DraculaEffectHost<R, E = never> {
  private readonly opts: DraculaEffectHostOptions<R, E>;
  private readonly runtime: ManagedRuntime.ManagedRuntime<R, E>;
  private resolvedLayers?: ResolvedEngineLayers;
  private hostInstance?: DraculaHostBase;
  private readyPromise?: Promise<DraculaHostBase>;

  constructor(opts: DraculaEffectHostOptions<R, E>) {
    this.opts = opts;
    this.runtime = ManagedRuntime.make(opts.layer);
  }

  private async ensureHost(): Promise<DraculaHostBase> {
    if (this.hostInstance) return this.hostInstance;
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        const services = await this.runtime.runPromise(Effect.context<R>());
        const compaction = Option.getOrUndefined(Context.getOption(services, DraculaCompactionStrategy));
        const hooks = Option.getOrUndefined(Context.getOption(services, DraculaHooks));
        const authorizer = Option.getOrUndefined(Context.getOption(services, DraculaAuthorizer));
        const memory = Option.getOrUndefined(Context.getOption(services, DraculaMemory));
        const model = Option.getOrUndefined(Context.getOption(services, DraculaModel));
        const tracer = Option.getOrUndefined(Context.getOption(services, DraculaTracer));
        const progress = Option.getOrUndefined(Context.getOption(services, DraculaProgress));

        let caps = 0;
        if (hooks) caps |= DRACULA_CAP_HOOKS;
        if (authorizer) caps |= DRACULA_CAP_AUTHORIZER;
        if (memory) caps |= DRACULA_CAP_MEMORY;
        if (compaction) caps |= DRACULA_CAP_COMPACTION;

        this.resolvedLayers = { caps, compaction, hooks, authorizer, memory, model, tracer, progress };
        const compiled = compileAgentWithRuntime(
          this.opts.agent,
          this.runtime as unknown as ManagedRuntime.ManagedRuntime<R, unknown>,
        );

        const host = new DraculaHostBase({
          storage: this.opts.storage,
          wasm: this.opts.wasm ?? loadDraculaWasm,
          agent: compiled,
          apiKey: this.opts.apiKey,
          heartbeatMs: this.opts.heartbeatMs,
          now: this.opts.now,
          httpGet: this.opts.httpGet,
          hostCaps: () => this.resolvedLayers?.caps ?? 0,
          layerCall: (req) => this.dispatchLayerCall(req),
          modelFetch: (req) => {
            if (this.resolvedLayers?.model) {
              return this.runtime.runPromise(this.resolvedLayers.model.fetch(req));
            }
            if (this.opts.modelFetch) return this.opts.modelFetch(req);
            return defaultModelFetch(req, this.opts.apiKey?.());
          },
          onSpan: (span) => {
            if (this.resolvedLayers?.tracer) {
              void this.runtime.runPromise(this.resolvedLayers.tracer.record(span));
            }
            this.opts.onSpan?.(span);
          },
          onEvent: (runId, ev) => {
            if (this.resolvedLayers?.progress) {
              void this.runtime.runPromise(this.resolvedLayers.progress.emit(runId, ev));
            }
            this.opts.onEvent?.(runId, ev);
          },
        });
        this.hostInstance = host;
        return host;
      })();
    }
    return this.readyPromise;
  }

  private async dispatchLayerCall(req: DraculaLayerCallRequest): Promise<unknown> {
    const layers = this.resolvedLayers;
    if (!layers) return {};

    if (req.service === "compaction" && req.op === "plan" && layers.compaction) {
      const decision = await this.runtime.runPromise(
        layers.compaction.plan(req.payload as DraculaCompactionInput),
      );
      return encodeCompactionDecision(decision);
    }

    if (req.service === "authorizer" && req.op === "authorize" && layers.authorizer) {
      const allow = await this.runtime.runPromise(
        layers.authorizer.authorize(req.payload as DraculaToolExecRequest),
      );
      return { allow };
    }

    if (req.service === "memory" && req.op === "recall" && layers.memory) {
      const p = req.payload as { conversation: string; policy: DraculaMemoryPolicy };
      return await this.runtime.runPromise(layers.memory.recall(p.conversation, p.policy));
    }

    if (req.service === "hooks" && layers.hooks) {
      if (req.op === "before_request" && layers.hooks.beforeRequest) {
        const act = await this.runtime.runPromise(
          layers.hooks.beforeRequest(req.payload as DraculaBeforeRequest),
        );
        return act._tag === "Rewrite"
          ? {
              kind: "rewrite",
              instructions: act.instructions ?? null,
              extra_context: act.extraContext ?? [],
            }
          : { kind: "continue" };
      }
      if (req.op === "before_tool" && layers.hooks.beforeTool) {
        const act = await this.runtime.runPromise(
          layers.hooks.beforeTool(req.payload as DraculaToolExecRequest),
        );
        return act._tag === "Block" ? { kind: "block", reason: act.reason } : { kind: "allow" };
      }
      if (req.op === "after_tool" && layers.hooks.afterTool) {
        const p = req.payload as {
          call: DraculaToolExecRequest;
          output_kind: "complete" | "failed" | "wait";
          value?: unknown;
        };
        const act = await this.runtime.runPromise(
          layers.hooks.afterTool(p.call, { output_kind: p.output_kind, value: p.value }),
        );
        if (act._tag === "Replace") return { kind: "replace", value: act.value };
        if (act._tag === "Fail") return { kind: "fail", message: act.message };
        return { kind: "continue" };
      }
      if (req.op === "after_model_failure" && layers.hooks.afterModelFailure) {
        await this.runtime.runPromise(
          layers.hooks.afterModelFailure(req.payload as DraculaFailureReport),
        );
        return {};
      }
    }

    return {};
  }

  async wake(): Promise<DraculaWakeSchedule> {
    return (await this.ensureHost()).wake();
  }

  async arm(wake: DraculaWakeSchedule, clockOffsetMs = 0): Promise<void> {
    return (await this.ensureHost()).arm(wake, clockOffsetMs);
  }

  async submit(
    params: Omit<DraculaSubmitParams, "extra">,
  ): Promise<{ readonly id: string; readonly wake: DraculaWakeSchedule; readonly steered: boolean }> {
    return (await this.ensureHost()).submit(params);
  }

  async steer(id: string, key: string, instruction: string) {
    return (await this.ensureHost()).steer(id, key, instruction);
  }

  async resolve(id: string, callId: string, resolution: Record<string, unknown>, clockOffsetMs = 0) {
    return (await this.ensureHost()).resolve(id, callId, resolution, clockOffsetMs);
  }

  async deliverSignal(id: string, name: string, key: string, value: unknown, clockOffsetMs = 0): Promise<{
    readonly delivery: DraculaSignalDelivery;
    readonly wake: DraculaWakeSchedule;
  }> {
    return (await this.ensureHost()).deliverSignal(id, name, key, value, clockOffsetMs);
  }

  async cancel(id: string) {
    return (await this.ensureHost()).cancel(id);
  }

  async status(id: string) {
    return (await this.ensureHost()).status(id);
  }

  async history(conversation: string) {
    return (await this.ensureHost()).history(conversation);
  }

  async onAlarm(clockOffsetMs = 0): Promise<void> {
    return (await this.ensureHost()).onAlarm(clockOffsetMs);
  }

  async waitIdle(): Promise<void> {
    if (this.hostInstance) await this.hostInstance.waitIdle();
  }

  async storageStats(): Promise<DraculaStorageStats> {
    return (await this.ensureHost()).storageStats();
  }

  async dispose(): Promise<void> {
    await this.runtime.dispose();
  }
}

export function createEffectHost<R, E = never>(
  opts: DraculaEffectHostOptions<R, E>,
): DraculaEffectHost<R, E> {
  return new DraculaEffectHost(opts);
}

/** Type-checked binding helper for `DraculaEffectDO.effectAgent()` subclasses. */
export function bindEffectAgent<R, E = never>(
  agent: EffectAgentDefinition<R>,
  layer: Layer.Layer<R, E, never>,
): { readonly agent: EffectAgentDefinition<R>; readonly layer: Layer.Layer<R, E, never> } {
  return { agent, layer };
}
