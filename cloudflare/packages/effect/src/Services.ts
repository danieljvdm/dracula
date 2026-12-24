// 1-to-1 Effect `Context.Service` + `Layer` bridges for Dracula's Blood engine services.
//
// Any Blood layer NOT provided in your Effect Layer graph stays 100% native inside `dracula.wasm`
// (zero JSPI boundary crossings, controlled via `dracula_host_caps`).
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type {
  DraculaSqlStorage,
  DraculaToolExecRequest,
} from "./shim.ts";

const dec = new TextDecoder();

export type WasmSource = WebAssembly.Module | (() => Promise<WebAssembly.Module>);

export type OpenAiWireApi = "ChatCompletions" | "Responses" | "Llama";

export interface KvStorage {
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

export interface StorageService {
  readonly sql: DraculaSqlStorage;
  readonly kv?: KvStorage;
  readonly heartbeatMs?: number;
  readonly wasm?: WasmSource;
  readonly now?: () => number;
  readonly getAlarm?: () => Promise<number | null>;
  readonly setAlarm?: (scheduledTime: number) => Promise<void>;
  readonly deleteAlarm?: () => Promise<void>;
  readonly broadcast?: (runId: string, event: Record<string, unknown>) => void;
  readonly httpGet?: (req: {
    readonly url: string;
    readonly maxBytes: number;
    readonly signal?: AbortSignal;
  }) => Promise<string>;
}

/** Platform storage, alarm, clock, and broadcast adapter required by `Agent.Service.layer`. */
export class Storage extends Context.Service<Storage, StorageService>()(
  "@dracula/effect/Storage",
) {
  static layer<E = never, R = never>(
    impl: StorageService | Effect.Effect<StorageService, E, R>,
  ): Layer.Layer<Storage, E, R> {
    return Effect.isEffect(impl) ? Layer.effect(Storage, impl) : Layer.succeed(Storage, impl);
  }
}

// ---------------------------------------------------------------------------
// Compaction <-> Blood `agent.CompactionStrategy`
// ---------------------------------------------------------------------------

export interface CompactionWindow {
  readonly tokens: number;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly summaryTokens: number;
}

export interface CompactionInput {
  readonly runId: string;
  readonly conversationId: string;
  readonly turn: number;
  readonly estimatedTokens: number;
  readonly historyBytes: number;
  readonly entryCount: number;
  readonly window: CompactionWindow | null;
  readonly remainingTokens: number;
  readonly defaultCompact: boolean;
  readonly defaultKept: number;
  readonly defaultSummaryTokens: number;
  readonly defaultPrompt: string;
  readonly history: readonly unknown[];
}

export type CompactionDecision =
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

export interface CompactionService {
  readonly plan: (input: CompactionInput) => Effect.Effect<CompactionDecision>;
}

type CompactionInputArg =
  | CompactionService
  | ((input: CompactionInput) => Effect.Effect<CompactionDecision>);

/** Maps 1-to-1 onto Blood `agent.CompactionStrategy`. */
export class Compaction extends Context.Service<Compaction, CompactionService>()(
  "@dracula/effect/Compaction",
) {
  static readonly default: CompactionDecision = { _tag: "Default" };
  static readonly skip: CompactionDecision = { _tag: "Skip" };
  static readonly summarize = (opts: {
    readonly kept: number;
    readonly summaryTokens: number;
    readonly prompt: string;
  }): CompactionDecision => ({ _tag: "Summarize", ...opts });
  static readonly apply = (opts: {
    readonly summary: string;
    readonly kept: number;
  }): CompactionDecision => ({ _tag: "Apply", ...opts });

  static layer<E = never, R = never>(
    impl: CompactionInputArg | Effect.Effect<CompactionInputArg, E, R>,
  ): Layer.Layer<Compaction, E, R> {
    const normalize = (v: CompactionInputArg): CompactionService =>
      typeof v === "function" ? { plan: v } : v;
    return Effect.isEffect(impl)
      ? Layer.effect(Compaction, Effect.map(impl, normalize))
      : Layer.succeed(Compaction, normalize(impl));
  }
}

// ---------------------------------------------------------------------------
// Hooks <-> Blood `agent.Hooks` (`Model.WithHooks` + `Tools.WithHooks`)
// ---------------------------------------------------------------------------

export interface BeforeRequest {
  readonly runId: string;
  readonly instructions: string;
  readonly model: string;
  readonly turn: number;
  readonly remainingTokens: number;
  readonly timeoutMs: number;
  readonly allowToolCalls: boolean;
  readonly historyCount: number;
  readonly derivedContextCount: number;
}

export type RequestAction =
  | { readonly _tag: "Continue" }
  | {
      readonly _tag: "Rewrite";
      readonly instructions?: string;
      readonly extraContext?: readonly unknown[];
    };

export type ToolAction =
  | { readonly _tag: "Allow" }
  | { readonly _tag: "Block"; readonly reason: string };

export interface AfterToolOutput {
  readonly kind: "complete" | "failed" | "wait";
  readonly value?: unknown;
}

export type PostToolAction =
  | { readonly _tag: "Continue" }
  | { readonly _tag: "Replace"; readonly value: unknown }
  | { readonly _tag: "Fail"; readonly message: string };

export interface FailureReport {
  readonly runId: string;
  readonly model: string;
  readonly turn: number;
  readonly reason: string;
  readonly retryable: boolean;
}

export interface HooksService {
  readonly beforeRequest?: (req: BeforeRequest) => Effect.Effect<RequestAction>;
  readonly beforeTool?: (ctx: DraculaToolExecRequest) => Effect.Effect<ToolAction>;
  readonly afterTool?: (
    ctx: DraculaToolExecRequest,
    output: AfterToolOutput,
  ) => Effect.Effect<PostToolAction>;
  readonly afterModelFailure?: (report: FailureReport) => Effect.Effect<void>;
}

/** Maps 1-to-1 onto Blood `agent.Hooks`. */
export class Hooks extends Context.Service<Hooks, HooksService>()("@dracula/effect/Hooks") {
  static readonly continue: RequestAction & PostToolAction = { _tag: "Continue" };
  static readonly rewrite = (opts: {
    readonly instructions?: string;
    readonly extraContext?: readonly unknown[];
  }): RequestAction => ({ _tag: "Rewrite", ...opts });
  static readonly allow: ToolAction = { _tag: "Allow" };
  static readonly block = (reason: string): ToolAction => ({ _tag: "Block", reason });
  static readonly replace = (value: unknown): PostToolAction => ({ _tag: "Replace", value });
  static readonly fail = (message: string): PostToolAction => ({ _tag: "Fail", message });

  static layer<E = never, R = never>(
    impl: HooksService | Effect.Effect<HooksService, E, R>,
  ): Layer.Layer<Hooks, E, R> {
    return Effect.isEffect(impl) ? Layer.effect(Hooks, impl) : Layer.succeed(Hooks, impl);
  }
}

// ---------------------------------------------------------------------------
// Authorizer <-> Blood `agent.Authorizer`
// ---------------------------------------------------------------------------

export interface AuthorizerService {
  readonly authorize: (ctx: DraculaToolExecRequest) => Effect.Effect<boolean>;
}

type AuthorizerArg = AuthorizerService | ((ctx: DraculaToolExecRequest) => Effect.Effect<boolean>);

/** Maps 1-to-1 onto Blood `agent.Authorizer`. */
export class Authorizer extends Context.Service<Authorizer, AuthorizerService>()(
  "@dracula/effect/Authorizer",
) {
  static layer<E = never, R = never>(
    impl: AuthorizerArg | Effect.Effect<AuthorizerArg, E, R>,
  ): Layer.Layer<Authorizer, E, R> {
    const normalize = (v: AuthorizerArg): AuthorizerService =>
      typeof v === "function" ? { authorize: v } : v;
    return Effect.isEffect(impl)
      ? Layer.effect(Authorizer, Effect.map(impl, normalize))
      : Layer.succeed(Authorizer, normalize(impl));
  }
}

// ---------------------------------------------------------------------------
// Memory <-> Blood `agent.Memory`
// ---------------------------------------------------------------------------

export interface MemoryPolicy {
  readonly maxBytes: number;
  readonly maxItems: number;
  readonly sentences: number;
}

export interface MemoryService {
  readonly recall: (conversation: string, policy: MemoryPolicy) => Effect.Effect<readonly unknown[]>;
}

type MemoryArg =
  | MemoryService
  | ((conversation: string, policy: MemoryPolicy) => Effect.Effect<readonly unknown[]>);

/** Maps 1-to-1 onto Blood `agent.Memory` (overrides Blood's `Memory.Stored` when provided). */
export class Memory extends Context.Service<Memory, MemoryService>()("@dracula/effect/Memory") {
  static layer<E = never, R = never>(
    impl: MemoryArg | Effect.Effect<MemoryArg, E, R>,
  ): Layer.Layer<Memory, E, R> {
    const normalize = (v: MemoryArg): MemoryService =>
      typeof v === "function" ? { recall: v } : v;
    return Effect.isEffect(impl)
      ? Layer.effect(Memory, Effect.map(impl, normalize))
      : Layer.succeed(Memory, normalize(impl));
  }
}

// ---------------------------------------------------------------------------
// Tracer <-> Blood `agent.Tracer`
// ---------------------------------------------------------------------------

export interface SpanRecord {
  readonly name: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id?: string | null;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly ok: boolean;
  readonly error?: string | null;
  readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

export interface TracerService {
  readonly record: (span: SpanRecord) => Effect.Effect<void>;
}

type TracerArg = TracerService | ((span: SpanRecord) => Effect.Effect<void>);

/** Maps 1-to-1 onto Blood `agent.Tracer`. */
export class Tracer extends Context.Service<Tracer, TracerService>()("@dracula/effect/Tracer") {
  static layer<E = never, R = never>(
    impl: TracerArg | Effect.Effect<TracerArg, E, R>,
  ): Layer.Layer<Tracer, E, R> {
    const normalize = (v: TracerArg): TracerService =>
      typeof v === "function" ? { record: v } : v;
    return Effect.isEffect(impl)
      ? Layer.effect(Tracer, Effect.map(impl, normalize))
      : Layer.succeed(Tracer, normalize(impl));
  }
}

// ---------------------------------------------------------------------------
// Progress <-> Blood `agent.Progress`
// ---------------------------------------------------------------------------

export interface ProgressService {
  readonly emit: (runId: string, event: Record<string, unknown>) => Effect.Effect<void>;
}

type ProgressArg =
  | ProgressService
  | ((runId: string, event: Record<string, unknown>) => Effect.Effect<void>);

/** Maps 1-to-1 onto Blood `agent.Progress`. */
export class Progress extends Context.Service<Progress, ProgressService>()(
  "@dracula/effect/Progress",
) {
  static layer<E = never, R = never>(
    impl: ProgressArg | Effect.Effect<ProgressArg, E, R>,
  ): Layer.Layer<Progress, E, R> {
    const normalize = (v: ProgressArg): ProgressService =>
      typeof v === "function" ? { emit: v } : v;
    return Effect.isEffect(impl)
      ? Layer.effect(Progress, Effect.map(impl, normalize))
      : Layer.succeed(Progress, normalize(impl));
  }
}

// ---------------------------------------------------------------------------
// Model <-> Blood `agent.Model` (`Model.Worker` transport + wire config)
// ---------------------------------------------------------------------------

export interface ModelConfig {
  readonly model: string;
  readonly baseUrl: string;
  readonly api?: OpenAiWireApi;
  readonly temperature?: number | null;
  readonly reasoningEffort?: string | null;
}

export interface ModelFetchRequest {
  readonly url: string;
  readonly body: Uint8Array;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly onDelta: (kind: "text_delta" | "reasoning_delta", text: string) => void;
}

export interface ModelService {
  readonly config: ModelConfig;
  readonly fetch: (req: ModelFetchRequest) => Effect.Effect<string | Uint8Array, unknown>;
}

export class ModelTransportError extends Schema.TaggedError<ModelTransportError>()(
  "ModelTransportError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Stream an OpenAI-compatible SSE endpoint via Effect `HttpClient`, forwarding live deltas. */
export const streamOpenAiFetch = Effect.fnUntraced(function* (
  req: ModelFetchRequest,
  apiKey?: string | Redacted.Redacted,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  let httpReq = HttpClientRequest.post(req.url).pipe(
    HttpClientRequest.bodyUint8Array(req.body, "application/json"),
  );
  if (apiKey !== undefined) {
    httpReq = HttpClientRequest.bearerToken(httpReq, apiKey);
  }

  return yield* client.execute(httpReq).pipe(
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        let full = "";
        let lineBuf = "";
        const handleLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line.startsWith("data:") || line === "data: [DONE]") return;
          try {
            const parsed = JSON.parse(line.slice(5).trim()) as {
              choices?: Array<{
                delta?: { content?: string; reasoning?: string; reasoning_content?: string };
              }>;
            };
            const delta = parsed.choices?.[0]?.delta;
            const reasoning = delta?.reasoning ?? delta?.reasoning_content;
            if (reasoning) req.onDelta("reasoning_delta", reasoning);
            if (delta?.content) req.onDelta("text_delta", delta.content);
          } catch {}
        };

        yield* Stream.runForEach(response.stream, (bytes) =>
          Effect.gen(function* () {
            const chunk = dec.decode(bytes, { stream: true });
            full += chunk;
            if (full.length > req.maxBytes) {
              return yield* new ModelTransportError({ reason: "model response exceeded wire cap" });
            }
            lineBuf += chunk;
            let nl = lineBuf.indexOf("\n");
            while (nl >= 0) {
              handleLine(lineBuf.slice(0, nl));
              lineBuf = lineBuf.slice(nl + 1);
              nl = lineBuf.indexOf("\n");
            }
          }),
        );
        const tail = dec.decode();
        if (tail) {
          full += tail;
          lineBuf += tail;
        }
        if (lineBuf.trim()) handleLine(lineBuf);
        return full;
      }),
    ),
    Effect.timeout(Duration.millis(req.timeoutMs)),
    Effect.mapError((cause) =>
      cause instanceof ModelTransportError
        ? cause
        : new ModelTransportError({ reason: "model request failed", cause }),
    ),
  );
});

/** Maps 1-to-1 onto Blood `agent.Model` (`Model.Worker`). */
export class Model extends Context.Service<Model, ModelService>()("@dracula/effect/Model") {
  static layer<E = never, R = never>(
    impl: ModelService | Effect.Effect<ModelService, E, R>,
  ): Layer.Layer<Model, E, R> {
    return Effect.isEffect(impl) ? Layer.effect(Model, impl) : Layer.succeed(Model, impl);
  }

  static openAi(opts: {
    readonly model: string;
    readonly apiKey?: string | Redacted.Redacted;
    readonly baseUrl?: string;
    readonly api?: OpenAiWireApi;
    readonly temperature?: number | null;
    readonly reasoningEffort?: string | null;
  }): Layer.Layer<Model> {
    const baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    return Layer.effect(
      Model,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        return Model.of({
          config: {
            model: opts.model,
            baseUrl,
            api: opts.api ?? "Llama",
            temperature: opts.temperature ?? null,
            reasoningEffort: opts.reasoningEffort ?? null,
          },
          fetch: (req) =>
            streamOpenAiFetch(req, opts.apiKey).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
            ),
        });
      }),
    ).pipe(Layer.provide(FetchHttpClient.layer));
  }

  static openRouter(
    model: string,
    opts: {
      readonly apiKey?: string | Redacted.Redacted;
      readonly temperature?: number | null;
      readonly reasoningEffort?: string | null;
    } = {},
  ): Layer.Layer<Model> {
    return Model.openAi({
      model,
      baseUrl: "https://openrouter.ai/api/v1",
      api: "Llama",
      apiKey: opts.apiKey,
      temperature: opts.temperature,
      reasoningEffort: opts.reasoningEffort,
    });
  }
}
