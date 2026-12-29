// Pure Effect `Agent.Service` + `Agent.make` backed by Blood `dracula.wasm` + JSPI.
//
// Everything composes via standard Effect `Layer`s (`Layer.provide` / `Layer.mergeAll`),
// mirroring Blood's `provide { ... }` with zero OOP inheritance or glue functions.
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AiTool from "effect/ai/Tool";
import * as AiToolkit from "effect/ai/Toolkit";
import {
  Resolution,
  RunOutputError,
  RunState,
  type HistoryEntry,
  type ResolutionInput,
  type RunOutcome,
} from "./Protocol.ts";
import {
  Authorizer,
  Compaction,
  Hooks,
  Memory,
  Model,
  Progress,
  Storage,
  Tracer,
  type AuthorizerService,
  type CompactionDecision,
  type CompactionInput,
  type CompactionService,
  type HooksService,
  type MemoryService,
  type ModelConfig,
  type ModelService,
  type ProgressService,
  type SpanRecord,
  type StorageService,
  type TracerService,
  type WasmSource,
} from "./Services.ts";
import {
  compileAiToolSpec,
  isWaitResult,
  Rejected as ToolRejected,
  type BloodToolSpecWire,
} from "./Tool.ts";
import {
  createDraculaRuntime,
  DRACULA_CAP_AUTHORIZER,
  DRACULA_CAP_COMPACTION,
  DRACULA_CAP_HOOKS,
  DRACULA_CAP_MEMORY,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaLayerCallRequest,
  type DraculaRuntime,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";
import { loadDraculaWasm } from "./wasm-loader.ts";

const DEFAULT_HEARTBEAT_MS = 60_000;
const STEER_INBOX_KEY = "dracula_steer_inbox";

const runtimeByModule = new WeakMap<WebAssembly.Module, DraculaRuntime>();

async function getRuntime(wasm: WasmSource): Promise<DraculaRuntime> {
  const mod = typeof wasm === "function" ? await wasm() : wasm;
  let rt = runtimeByModule.get(mod);
  if (!rt) {
    rt = createDraculaRuntime(mod);
    runtimeByModule.set(mod, rt);
  }
  return rt;
}

export interface WakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

export type SignalDelivery =
  | "Delivered"
  | "Duplicate"
  | "Closed"
  | "NotFound"
  | { readonly Invalid: { readonly "0": string } };

export interface LimitsConfig {
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly maxTokens?: number;
  readonly maxParallelTools?: number;
  readonly maxResponseBytes?: number;
  readonly maxToolOutputBytes?: number;
  readonly maxContextBytes?: number;
  readonly operationTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly activeBudgetMs?: number;
}

export interface RetryPolicyConfig {
  readonly maxRetries?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly multiplier?: number;
}

export interface ContextWindowConfig {
  readonly tokens: number;
  readonly reserveTokens?: number;
  readonly keepRecentTokens?: number;
  readonly summaryTokens?: number;
}

export interface MemoryConfig {
  readonly maxBytes?: number;
  readonly maxItems?: number;
  readonly sentences?: number;
}

export type SchemaType<S, Fallback = unknown> = [S] extends [Schema.Constraint]
  ? S["Type"]
  : Fallback;

export interface SubagentDefinition<
  Tools extends Record<string, AiTool.Any> = Record<string, AiTool.Any>,
  InputSchema extends Schema.Constraint | undefined = Schema.Constraint | undefined,
  OutputSchema extends Schema.Constraint | undefined = Schema.Constraint | undefined,
> {
  readonly id: string;
  readonly description: string;
  readonly instructions: string;
  readonly toolkit?: AiToolkit.Toolkit<Tools>;
  readonly model?: ModelConfig;
  readonly limits?: LimitsConfig;
  readonly retry?: RetryPolicyConfig;
  readonly contextWindow?: ContextWindowConfig | null;
  readonly inputSchema?: InputSchema;
  readonly outputSchema?: OutputSchema;
}

export interface AgentConfig<
  Tools extends Record<string, AiTool.Any> = Record<string, AiTool.Any>,
  Subagents extends Record<string, SubagentDefinition<any, any, any>> = Record<string, never>,
  InputSchema extends Schema.Constraint | undefined = undefined,
  OutputSchema extends Schema.Constraint | undefined = undefined,
> {
  readonly id?: string;
  readonly instructions: string;
  readonly toolkit?: AiToolkit.Toolkit<Tools>;
  readonly subagents?: Subagents;
  readonly limits?: LimitsConfig;
  readonly retry?: RetryPolicyConfig;
  readonly contextWindow?: ContextWindowConfig | null;
  readonly memory?: MemoryConfig | null;
  readonly inputSchema?: InputSchema;
  readonly outputSchema?: OutputSchema;
}

export interface SubmitParams<Input = unknown> {
  readonly conversation: string;
  readonly key: string;
  readonly input: Input;
  readonly expiresAtMs?: number | null;
  readonly traceparent?: string | null;
  readonly whenBusy?: "reject" | "steer";
  readonly drive?: boolean;
  readonly clockOffsetMs?: number;
}

export interface AgentRuntime<Input = unknown, Output = unknown> {
  readonly wake: Effect.Effect<WakeSchedule>;
  readonly arm: (wake: WakeSchedule, clockOffsetMs?: number) => Effect.Effect<void>;
  readonly submit: (
    params: SubmitParams<Input>,
  ) => Effect.Effect<{ readonly id: string; readonly wake: WakeSchedule; readonly steered: boolean }>;
  readonly steer: (
    id: string,
    key: string,
    instruction: string,
  ) => Effect.Effect<{ readonly state: RunState<Input, Output>; readonly wake: WakeSchedule }>;
  readonly resolve: (
    id: string,
    callId: string,
    resolution: ResolutionInput,
    clockOffsetMs?: number,
  ) => Effect.Effect<{ readonly state: RunState<Input, Output>; readonly wake: WakeSchedule }>;
  readonly deliverSignal: (
    id: string,
    name: string,
    key: string,
    value: unknown,
    clockOffsetMs?: number,
  ) => Effect.Effect<{ readonly delivery: SignalDelivery; readonly wake: WakeSchedule }>;
  readonly cancel: (
    id: string,
  ) => Effect.Effect<{ readonly state: RunState<Input, Output>; readonly wake: WakeSchedule }>;
  readonly status: (
    id: string,
  ) => Effect.Effect<{ readonly state: RunState<Input, Output>; readonly wake: WakeSchedule }>;
  readonly outcome: (id: string) => Effect.Effect<RunOutcome<Output>>;
  readonly output: (id: string) => Effect.Effect<Output, RunOutputError>;
  readonly history: (conversation: string) => Effect.Effect<readonly HistoryEntry<Input>[]>;
  readonly onAlarm: (clockOffsetMs?: number) => Effect.Effect<void>;
  readonly waitIdle: Effect.Effect<void>;
  readonly storageStats: Effect.Effect<DraculaStorageStats>;
  readonly wasmStats: Effect.Effect<{ readonly pooled: number; readonly memory: readonly number[] }>;
}

type ToolkitHandlersOf<T> = T extends AiToolkit.Toolkit<infer Tools>
  ? AiTool.HandlersFor<Tools>
  : never;

type SubagentHandlersOf<S> = S extends Record<string, SubagentDefinition<any, any, any>>
  ? { [K in keyof S]: ToolkitHandlersOf<NonNullable<S[K]["toolkit"]>> }[keyof S]
  : never;

function inlineJsonSchemaDefs(
  node: unknown,
  defs: Record<string, unknown>,
  seen: ReadonlySet<string> = new Set(),
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => inlineJsonSchemaDefs(item, defs, seen));
  }
  if (!Predicate.isObject(node)) return node;
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === "string" && obj.$ref.startsWith("#/$defs/")) {
    const name = obj.$ref.slice("#/$defs/".length);
    if (name in defs && !seen.has(name)) {
      const nextSeen = new Set(seen);
      nextSeen.add(name);
      return inlineJsonSchemaDefs(defs[name], defs, nextSeen);
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "$schema" || k === "$defs") continue;
    out[k] = inlineJsonSchemaDefs(v, defs, seen);
  }
  return out;
}

function schemaToBloodJson(schema?: Schema.Constraint): unknown {
  if (!schema) return true;
  const doc = Schema.toJsonSchemaDocument(schema);
  const defs = (doc.definitions ?? {}) as Record<string, unknown>;
  return inlineJsonSchemaDefs(doc.schema, defs);
}

function buildLimits(limits?: LimitsConfig) {
  return {
    max_model_calls: limits?.maxModelCalls ?? 24,
    max_tool_calls: limits?.maxToolCalls ?? 64,
    max_tokens: limits?.maxTokens ?? 1_000_000,
    max_parallel_tools: limits?.maxParallelTools ?? 4,
    max_response_bytes: limits?.maxResponseBytes ?? 1_048_576,
    max_tool_output_bytes: limits?.maxToolOutputBytes ?? 262_144,
    max_context_bytes: limits?.maxContextBytes ?? 4_194_304,
    operation_timeout_ms: limits?.operationTimeoutMs ?? 60_000,
    cleanup_timeout_ms: limits?.cleanupTimeoutMs ?? 1_000,
    active_budget_ms: limits?.activeBudgetMs ?? 600_000,
  };
}

function buildRetry(retry?: RetryPolicyConfig) {
  return {
    max_retries: retry?.maxRetries ?? 0,
    initial_delay_ms: retry?.initialDelayMs ?? 1_000,
    max_delay_ms: retry?.maxDelayMs ?? 30_000,
    multiplier: retry?.multiplier ?? 2,
  };
}

function buildContextWindow(cw?: ContextWindowConfig | null) {
  if (!cw) return null;
  const fraction = Math.floor((cw.tokens * 15) / 100);
  return {
    tokens: cw.tokens,
    reserve_tokens: cw.reserveTokens ?? Math.min(Math.max(Math.min(Math.floor(cw.tokens / 4), 4096), fraction), 32768),
    keep_recent_tokens: cw.keepRecentTokens ?? Math.min(fraction, 20_000),
    summary_tokens: cw.summaryTokens ?? Math.min(Math.floor(cw.tokens / 20), 4096),
  };
}

function buildModelWire(model: ModelConfig) {
  return {
    model: model.model,
    temperature: model.temperature ?? null,
    route: JSON.stringify({
      api: model.api ?? "Llama",
      base_url: model.baseUrl.replace(/\/+$/, ""),
    }),
    reasoning_effort: model.reasoningEffort ?? null,
  };
}

function encodeCompactionDecision(d: CompactionDecision): Record<string, unknown> {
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

interface PendingSteer {
  readonly id: string;
  readonly key: string;
  readonly instruction: string;
}

interface ResolvedLayers {
  readonly caps: number;
  readonly storage: StorageService;
  readonly model: ModelService;
  readonly compaction?: CompactionService;
  readonly hooks?: HooksService;
  readonly authorizer?: AuthorizerService;
  readonly memory?: MemoryService;
  readonly tracer?: TracerService;
  readonly progress?: ProgressService;
}

interface RuntimeCodecs {
  readonly inputSchema?: Schema.Constraint;
  readonly outputSchema?: Schema.Constraint;
}

function makeAgentRuntime<Input = unknown, Output = unknown>(
  binding: Record<string, unknown>,
  toolkits: ReadonlyArray<AiToolkit.WithHandler<Record<string, AiTool.Any>>>,
  layers: ResolvedLayers,
  runContext: Context.Context<never>,
  codecs: RuntimeCodecs = {},
): AgentRuntime<Input, Output> {
  initDraculaSchema(layers.storage.sql);
  const runEffect = <A, E>(eff: Effect.Effect<A, E, any>): Promise<A> =>
    Effect.runPromiseWith(runContext)(eff as Effect.Effect<A, E, never>);

  const inputCodec = codecs.inputSchema ? Schema.toCodecJson(codecs.inputSchema) : undefined;
  const outputCodec = codecs.outputSchema ? Schema.toCodecJson(codecs.outputSchema) : undefined;
  const encodeInputFn = inputCodec ? Schema.encodeEffect(inputCodec) : undefined;
  const decodeInputFn = inputCodec ? Schema.decodeEffect(inputCodec) : undefined;
  const decodeOutputFn = outputCodec ? Schema.decodeEffect(outputCodec) : undefined;

  const encodeInput = async (value: Input): Promise<unknown> =>
    encodeInputFn ? runEffect(encodeInputFn(value as never)) : value;

  const decodeHistoryEntries = async (
    entries: readonly HistoryEntry<unknown>[],
  ): Promise<readonly HistoryEntry<Input>[]> => {
    if (!decodeInputFn) return entries as readonly HistoryEntry<Input>[];
    return Promise.all(
      entries.map(async (entry) => {
        if (Predicate.isObject(entry) && "Input" in entry) {
          const decoded = await runEffect(decodeInputFn((entry as { Input: { "0": unknown } }).Input["0"] as never));
          return { Input: { "0": decoded as Input } } as HistoryEntry<Input>;
        }
        return entry as HistoryEntry<Input>;
      }),
    );
  };

  const decodeRunState = async (
    raw: RunState<unknown, unknown>,
  ): Promise<RunState<Input, Output>> => {
    const input = decodeInputFn
      ? ((await runEffect(decodeInputFn(raw.input as never))) as Input)
      : (raw.input as Input);
    const prior_context = await decodeHistoryEntries(raw.prior_context ?? []);
    const history = await decodeHistoryEntries(raw.history ?? []);

    let phase = raw.phase as RunState<Input, Output>["phase"];
    if (
      decodeOutputFn &&
      Predicate.isObject(raw.phase) &&
      "Settled" in raw.phase &&
      Predicate.isObject(raw.phase.Settled["0"]) &&
      "Completed" in raw.phase.Settled["0"]
    ) {
      const decodedOutput = (await runEffect(
        decodeOutputFn(raw.phase.Settled["0"].Completed["0"] as never),
      )) as Output;
      phase = { Settled: { "0": { Completed: { "0": decodedOutput } } } };
    }

    return {
      ...raw,
      input,
      prior_context,
      history,
      phase,
    };
  };

  let runtimePromise: Promise<DraculaRuntime> | undefined;
  let driving: Promise<void> | null = null;
  let driveAbort: AbortController | null = null;
  let activeRunId: string | null = null;
  let memSteers: PendingSteer[] = [];

  const getWasm = () => {
    if (!runtimePromise) {
      runtimePromise = getRuntime(layers.storage.wasm ?? loadDraculaWasm);
    }
    return runtimePromise;
  };

  const now = () => (layers.storage.now ? layers.storage.now() : Date.now());

  const loadSteers = (): PendingSteer[] =>
    layers.storage.kv ? (layers.storage.kv.get<PendingSteer[]>(STEER_INBOX_KEY) ?? []) : memSteers;

  const saveSteers = (list: PendingSteer[]) => {
    if (layers.storage.kv) layers.storage.kv.put(STEER_INBOX_KEY, list);
    else memSteers = list;
  };

  const queueSteer = (steer: PendingSteer) => {
    const list = loadSteers();
    if (list.some((s) => s.id === steer.id && s.key === steer.key)) return;
    saveSteers([...list, steer]);
  };

  const clearSteers = (runId: string) => {
    const list = loadSteers();
    if (list.length > 0) saveSteers(list.filter((s) => s.id !== runId));
  };

  // Map tool name -> owning `effect/ai` Toolkit WithHandler
  const handlerByName = new Map<string, AiToolkit.WithHandler<Record<string, AiTool.Any>>>();
  for (const tk of toolkits) {
    for (const name of Object.keys(tk.tools)) {
      handlerByName.set(name, tk);
    }
  }

  const executeTool = async (req: DraculaToolExecRequest): Promise<DraculaToolExecResponse> => {
    const tk = handlerByName.get(req.name);
    if (!tk) return { kind: "rejected", reason: `unknown tool: ${req.name}` };

    const exit = await Effect.runPromiseExitWith(runContext)(
      tk.handle(req.name, req.arguments as Schema.Json, req.call_id).pipe(
        Effect.flatMap((stream) => Stream.runLast(stream)),
      ) as Effect.Effect<Option.Option<AiTool.HandlerResult<AiTool.Any>>, unknown, never>,
    );

    if (Exit.isFailure(exit)) {
      const origin = Context.get(Cause.annotations(exit.cause), AiToolkit.FailureOrigin);
      const failureOpt = Cause.findErrorOption(exit.cause);
      if (Option.isSome(failureOpt)) {
        const err = failureOpt.value;
        if (err instanceof ToolRejected) {
          return { kind: "rejected", reason: err.reason };
        }
        if (origin === "parameters") {
          return { kind: "rejected", reason: err instanceof Error ? err.message : String(err) };
        }
        return { kind: "failed", value: err instanceof Error ? err.message : String(err) };
      }
      return { kind: "failed", value: Cause.pretty(exit.cause) };
    }

    const last = Option.getOrUndefined(exit.value);
    if (!last) return { kind: "complete", value: null };
    if (last.isFailure) {
      if (last.failureOrigin === "parameters") {
        return { kind: "rejected", reason: String(last.encodedResult ?? last.result) };
      }
      return { kind: "failed", value: last.encodedResult ?? last.result };
    }
    const rawResult = last.result;
    if (isWaitResult(rawResult)) {
      if (rawResult._tag === "DraculaWaitUntil") {
        return { kind: "wait_until", at_ms: rawResult.atMs };
      }
      if (rawResult._tag === "DraculaWaitInput") {
        return { kind: "wait_input", prompt: rawResult.prompt };
      }
      return {
        kind: "wait_signal",
        signal_name: rawResult.name,
        signal_key: rawResult.key,
        deadline_ms: rawResult.deadlineMs ?? null,
      };
    }
    return { kind: "complete", value: last.encodedResult ?? rawResult ?? null };
  };

  const dispatchLayerCall = async (req: DraculaLayerCallRequest): Promise<unknown> => {
    if (req.service === "compaction" && req.op === "plan" && layers.compaction) {
      const raw = req.payload as {
        run_id: string;
        conversation_id: string;
        turn: number;
        estimated_tokens: number;
        history_bytes: number;
        entry_count: number;
        window?: {
          tokens: number;
          reserve_tokens: number;
          keep_recent_tokens: number;
          summary_tokens: number;
        } | null;
        remaining_tokens: number;
        default_compact: boolean;
        default_kept: number;
        default_summary_tokens: number;
        default_prompt: string;
        history: readonly unknown[];
      };
      const input: CompactionInput = {
        runId: raw.run_id,
        conversationId: raw.conversation_id,
        turn: raw.turn,
        estimatedTokens: raw.estimated_tokens,
        historyBytes: raw.history_bytes,
        entryCount: raw.entry_count,
        window: raw.window
          ? {
              tokens: raw.window.tokens,
              reserveTokens: raw.window.reserve_tokens,
              keepRecentTokens: raw.window.keep_recent_tokens,
              summaryTokens: raw.window.summary_tokens,
            }
          : null,
        remainingTokens: raw.remaining_tokens,
        defaultCompact: raw.default_compact,
        defaultKept: raw.default_kept,
        defaultSummaryTokens: raw.default_summary_tokens,
        defaultPrompt: raw.default_prompt,
        history: raw.history,
      };
      return encodeCompactionDecision(await runEffect(layers.compaction.plan(input)));
    }

    if (req.service === "authorizer" && req.op === "authorize" && layers.authorizer) {
      const allow = await runEffect(layers.authorizer.authorize(req.payload as DraculaToolExecRequest));
      return { allow };
    }

    if (req.service === "memory" && req.op === "recall" && layers.memory) {
      const p = req.payload as {
        conversation: string;
        policy: { max_bytes: number; max_items: number; sentences: number };
      };
      return await runEffect(
        layers.memory.recall(p.conversation, {
          maxBytes: p.policy.max_bytes,
          maxItems: p.policy.max_items,
          sentences: p.policy.sentences,
        }),
      );
    }

    if (req.service === "hooks" && layers.hooks) {
      if (req.op === "before_request" && layers.hooks.beforeRequest) {
        const raw = req.payload as {
          run_id: string;
          instructions: string;
          model: string;
          turn: number;
          remaining_tokens: number;
          timeout_ms: number;
          allow_tool_calls: boolean;
          history_count: number;
          derived_context_count: number;
        };
        const act = await runEffect(
          layers.hooks.beforeRequest({
            runId: raw.run_id,
            instructions: raw.instructions,
            model: raw.model,
            turn: raw.turn,
            remainingTokens: raw.remaining_tokens,
            timeoutMs: raw.timeout_ms,
            allowToolCalls: raw.allow_tool_calls,
            historyCount: raw.history_count,
            derivedContextCount: raw.derived_context_count,
          }),
        );
        return act._tag === "Rewrite"
          ? { kind: "rewrite", instructions: act.instructions ?? null, extra_context: act.extraContext ?? [] }
          : { kind: "continue" };
      }
      if (req.op === "before_tool" && layers.hooks.beforeTool) {
        const act = await runEffect(layers.hooks.beforeTool(req.payload as DraculaToolExecRequest));
        return act._tag === "Block" ? { kind: "block", reason: act.reason } : { kind: "allow" };
      }
      if (req.op === "after_tool" && layers.hooks.afterTool) {
        const p = req.payload as {
          call: DraculaToolExecRequest;
          output_kind: "complete" | "failed" | "wait";
          value?: unknown;
        };
        const act = await runEffect(layers.hooks.afterTool(p.call, { kind: p.output_kind, value: p.value }));
        if (act._tag === "Replace") return { kind: "replace", value: act.value };
        if (act._tag === "Fail") return { kind: "fail", message: act.message };
        return { kind: "continue" };
      }
      if (req.op === "after_model_failure" && layers.hooks.afterModelFailure) {
        const raw = req.payload as {
          run_id: string;
          model: string;
          turn: number;
          reason: string;
          retryable: boolean;
        };
        await runEffect(
          layers.hooks.afterModelFailure({
            runId: raw.run_id,
            model: raw.model,
            turn: raw.turn,
            reason: raw.reason,
            retryable: raw.retryable,
          }),
        );
        return {};
      }
    }
    return {};
  };

  const emitEvent = (runId: string, ev: Record<string, unknown>) => {
    if (layers.progress) void runEffect(layers.progress.emit(runId, ev));
    layers.storage.broadcast?.(runId, ev);
  };

  const callbacks = (signal?: AbortSignal) => {
    let liveStreamed = false;
    return {
      storage: layers.storage.sql,
      now,
      monoNs: () => performance.now() * 1_000_000,
      hostCaps: () => layers.caps,
      layerCall: dispatchLayerCall,
      httpGet: layers.storage.httpGet
        ? (req: { readonly url: string; readonly maxBytes: number }) =>
            layers.storage.httpGet!({ ...req, signal })
        : undefined,
      onProgress: (runId: string, raw: unknown) => {
        activeRunId = runId;
        const ev = (raw ?? {}) as Record<string, unknown>;
        if (ev.kind === "trace_span" && ev.span) {
          if (layers.tracer) void runEffect(layers.tracer.record(ev.span as SpanRecord));
          return;
        }
        if (ev.kind === "model_started") liveStreamed = false;
        if (liveStreamed && (ev.kind === "text_delta" || ev.kind === "reasoning_delta")) return;
        emitEvent(runId, ev);
      },
      modelFetch: (req: {
        readonly url: string;
        readonly body: Uint8Array;
        readonly timeoutMs: number;
        readonly maxBytes: number;
      }) =>
        runEffect(
          layers.model.fetch({
            ...req,
            signal,
            onDelta: (kind, text) => {
              liveStreamed = true;
              emitEvent(activeRunId ?? "live", { kind, text, live: true });
            },
          }),
        ),
      toolExec: executeTool,
    };
  };

  const callWasm = async <T>(op: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> => {
    const rt = await getWasm();
    return rt<T>(callbacks(signal), op, payload);
  };

  const armAlarm = async (wake: WakeSchedule, clockOffsetMs = 0): Promise<void> => {
    const heartbeatMs = layers.storage.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const heartbeat = wake.active ? Date.now() + heartbeatMs : undefined;
    const sleep = wake.at === null || wake.at === undefined ? undefined : wake.at - clockOffsetMs;
    const at =
      heartbeat === undefined || sleep === undefined
        ? (heartbeat ?? sleep)
        : Math.min(heartbeat, sleep);
    if (at === undefined) await layers.storage.deleteAlarm?.();
    else await layers.storage.setAlarm?.(at);
  };

  const drainSteers = async (): Promise<boolean> => {
    const pending = loadSteers();
    if (pending.length === 0) return false;
    saveSteers([]);
    let applied = false;
    for (const item of pending) {
      try {
        await callWasm("steer", item);
        applied = true;
      } catch {}
    }
    return applied;
  };

  const driveLoop = async (clockOffsetMs: number): Promise<void> => {
    for (let pass = 0; pass < 8; pass += 1) {
      await drainSteers();
      const abort = new AbortController();
      driveAbort = abort;
      let wake: WakeSchedule;
      try {
        const res = await callWasm<{ readonly wake: WakeSchedule }>(
          "drive_all",
          { agents: [binding], limit: 16 },
          abort.signal,
        );
        wake = res.wake;
      } catch (err) {
        const drac = (err as { dracula?: { Store?: { "0"?: string } } })?.dracula;
        if (drac?.Store?.["0"] === "Stale") {
          wake = await callWasm<WakeSchedule>("wake", {});
          await armAlarm(wake, clockOffsetMs);
          if (!wake.active) return;
          continue;
        }
        throw err;
      } finally {
        if (driveAbort === abort) driveAbort = null;
      }
      if (await drainSteers()) {
        const nextWake = await callWasm<WakeSchedule>("wake", {});
        await armAlarm(nextWake, clockOffsetMs);
        if (nextWake.active) continue;
        return;
      }
      await armAlarm(wake, clockOffsetMs);
      return;
    }
  };

  const kickDrive = (clockOffsetMs = 0): Promise<void> => {
    if (driving) return driving;
    const task = driveLoop(clockOffsetMs)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Stale")) console.error("dracula drive error:", err);
      })
      .finally(() => {
        if (driving === task) driving = null;
        driveAbort = null;
      });
    driving = task;
    return task;
  };

  const steerAsync = async (id: string, key: string, instruction: string) => {
    if (driving) {
      queueSteer({ id, key, instruction });
      emitEvent(id, { kind: "steer_queued", text: instruction });
      const res = await callWasm<{ readonly state: RunState<unknown, unknown>; readonly wake: WakeSchedule }>(
        "status",
        { id },
      );
      return { state: await decodeRunState(res.state), wake: res.wake };
    }
    const res = await callWasm<{ readonly state: RunState<unknown, unknown>; readonly wake: WakeSchedule }>(
      "steer",
      { id, key, instruction },
    );
    emitEvent(id, { kind: "steer_queued", text: instruction });
    await armAlarm(res.wake);
    return { state: await decodeRunState(res.state), wake: res.wake };
  };

  const statusEffect = (id: string) =>
    Effect.promise(async () => {
      const res = await callWasm<{
        readonly state: RunState<unknown, unknown>;
        readonly wake: WakeSchedule;
      }>("status", { id });
      return { state: await decodeRunState(res.state), wake: res.wake };
    });

  return {
    wake: Effect.promise(() => callWasm<WakeSchedule>("wake", {})),
    arm: (wake, clockOffsetMs = 0) => Effect.promise(() => armAlarm(wake, clockOffsetMs)),
    submit: (params) =>
      Effect.promise(async () => {
        const encodedInput = await encodeInput(params.input);
        const whenBusy = params.whenBusy ?? "reject";
        const clockOffsetMs = params.clockOffsetMs ?? 0;
        if (driving && whenBusy === "steer") {
          const active = await callWasm<{ readonly id: string | null }>("active_run", {
            conversation: params.conversation,
          });
          if (active.id) {
            const instruction =
              typeof encodedInput === "string" ? encodedInput : JSON.stringify(encodedInput);
            const steered = await steerAsync(active.id, params.key, instruction);
            return { id: active.id, wake: steered.wake, steered: true };
          }
        }
        await armAlarm({ ...(await callWasm<WakeSchedule>("wake", {})), active: true }, clockOffsetMs);
        const res = await callWasm<{
          readonly id: string;
          readonly wake: WakeSchedule;
          readonly steered?: boolean;
        }>("submit", {
          agent: binding,
          conversation: params.conversation,
          key: params.key,
          input: encodedInput,
          expires_at_ms: params.expiresAtMs ?? null,
          traceparent: params.traceparent ?? null,
          when_busy: whenBusy,
        });
        activeRunId = res.id;
        await armAlarm(res.wake, clockOffsetMs);
        if (res.steered) {
          const instruction =
            typeof encodedInput === "string" ? encodedInput : JSON.stringify(encodedInput);
          emitEvent(res.id, { kind: "steer_queued", text: instruction });
        }
        if (params.drive !== false && res.wake.active) void kickDrive(clockOffsetMs);
        return { id: res.id, wake: res.wake, steered: Boolean(res.steered) };
      }),
    steer: (id, key, instruction) => Effect.promise(() => steerAsync(id, key, instruction)),
    resolve: (id, callId, resolution, clockOffsetMs = 0) =>
      Effect.promise(async () => {
        await armAlarm({ ...(await callWasm<WakeSchedule>("wake", {})), active: true }, clockOffsetMs);
        const res = await callWasm<{ readonly state: RunState<unknown, unknown>; readonly wake: WakeSchedule }>(
          "resolve",
          { id, call_id: callId, resolution: Resolution.toWire(resolution) },
        );
        await armAlarm(res.wake, clockOffsetMs);
        if (res.wake.active) void kickDrive(clockOffsetMs);
        return { state: await decodeRunState(res.state), wake: res.wake };
      }),
    deliverSignal: (id, name, key, value, clockOffsetMs = 0) =>
      Effect.promise(async () => {
        const res = await callWasm<{ readonly delivery: SignalDelivery; readonly wake: WakeSchedule }>(
          "deliver_signal",
          { id, name, key, value },
        );
        await armAlarm(res.wake, clockOffsetMs);
        if (res.wake.active) void kickDrive(clockOffsetMs);
        return res;
      }),
    cancel: (id) =>
      Effect.promise(async () => {
        const res = await callWasm<{ readonly state: RunState<unknown, unknown>; readonly wake: WakeSchedule }>(
          "cancel",
          { id },
        );
        driveAbort?.abort("cancelled");
        clearSteers(id);
        emitEvent(id, { kind: "cancelled" });
        await armAlarm(res.wake);
        return { state: await decodeRunState(res.state), wake: res.wake };
      }),
    status: statusEffect,
    outcome: (id) => Effect.map(statusEffect(id), (res) => RunState.outcome(res.state)),
    output: (id) =>
      Effect.flatMap(statusEffect(id), (res) => {
        const o = RunState.outcome(res.state);
        switch (o._tag) {
          case "Completed":
            return Effect.succeed(o.value);
          case "Running":
            return Effect.fail(new RunOutputError({ runId: id, reason: "Waiting", detail: o.phase }));
          case "Stopped":
            return Effect.fail(new RunOutputError({ runId: id, reason: "Stopped", detail: o.reason }));
          case "Failed":
            return Effect.fail(new RunOutputError({ runId: id, reason: "Failed", detail: o.message }));
          case "Cancelled":
            return Effect.fail(new RunOutputError({ runId: id, reason: "Cancelled" }));
        }
      }),
    history: (conversation) =>
      Effect.promise(async () => {
        const entries = await callWasm<readonly HistoryEntry<unknown>[]>("history", { conversation });
        return decodeHistoryEntries(entries);
      }),
    onAlarm: (clockOffsetMs = 0) =>
      Effect.promise(async () => {
        await armAlarm({ ...(await callWasm<WakeSchedule>("wake", {})), active: true }, clockOffsetMs);
        await kickDrive(clockOffsetMs);
      }),
    waitIdle: Effect.promise(async () => {
      if (driving) await driving;
    }),
    storageStats: Effect.sync(() => readDraculaStorageStats(layers.storage.sql)),
    wasmStats: Effect.promise(async () => (await getWasm()).stats()),
  };
}

function buildAgentRuntimeEffect<
  Tools extends Record<string, AiTool.Any>,
  Subagents extends Record<string, SubagentDefinition<any, any, any>>,
  InputSchema extends Schema.Constraint | undefined,
  OutputSchema extends Schema.Constraint | undefined,
>(
  defaultId: string,
  config: AgentConfig<Tools, Subagents, InputSchema, OutputSchema>,
): Effect.Effect<
  AgentRuntime<SchemaType<InputSchema>, SchemaType<OutputSchema>>,
  never,
  | Storage
  | Model
  | ToolkitHandlersOf<NonNullable<AgentConfig<Tools, Subagents, InputSchema, OutputSchema>["toolkit"]>>
  | SubagentHandlersOf<Subagents>
> {
  return Effect.gen(function* () {
    const storage = yield* Storage;
    const model = yield* Model;
    const ctx = yield* Effect.context<never>();

    const compaction = Option.getOrUndefined(Context.getOption(ctx, Compaction));
    const hooks = Option.getOrUndefined(Context.getOption(ctx, Hooks));
    const authorizer = Option.getOrUndefined(Context.getOption(ctx, Authorizer));
    const memory = Option.getOrUndefined(Context.getOption(ctx, Memory));
    const tracer = Option.getOrUndefined(Context.getOption(ctx, Tracer));
    const progress = Option.getOrUndefined(Context.getOption(ctx, Progress));

    let caps = 0;
    if (hooks) caps |= DRACULA_CAP_HOOKS;
    if (authorizer) caps |= DRACULA_CAP_AUTHORIZER;
    if (memory) caps |= DRACULA_CAP_MEMORY;
    if (compaction) caps |= DRACULA_CAP_COMPACTION;

    const toolkits: Array<AiToolkit.WithHandler<Record<string, AiTool.Any>>> = [];
    const wireTools: BloodToolSpecWire[] = [];

    if (config.toolkit) {
      const resolved = yield* config.toolkit;
      toolkits.push(resolved as unknown as AiToolkit.WithHandler<Record<string, AiTool.Any>>);
      for (const tool of Object.values(resolved.tools)) {
        wireTools.push(compileAiToolSpec(tool));
      }
    }

    const wireSubagents: Array<{ readonly name: string; readonly worker: Record<string, unknown> }> = [];
    if (config.subagents) {
      for (const [name, sub] of Object.entries(config.subagents)) {
        const subWireTools: BloodToolSpecWire[] = [];
        if (sub.toolkit) {
          const resolvedSub = yield* sub.toolkit;
          toolkits.push(resolvedSub as unknown as AiToolkit.WithHandler<Record<string, AiTool.Any>>);
          for (const tool of Object.values(resolvedSub.tools)) {
            subWireTools.push(compileAiToolSpec(tool as AiTool.Any));
          }
        }
        const subInputSchema = schemaToBloodJson(sub.inputSchema);
        const subBinding: Record<string, unknown> = {
          id: sub.id,
          instructions: sub.instructions,
          config: buildModelWire(sub.model ?? model.config),
          limits: buildLimits(sub.limits),
          retry: buildRetry(sub.retry),
          tools: subWireTools,
          subagents: [],
          context_window: buildContextWindow(sub.contextWindow),
          memory: null,
          input_schema: subInputSchema,
          output_schema: schemaToBloodJson(sub.outputSchema),
        };
        wireTools.push({
          name,
          version: "1",
          description: sub.description,
          input_schema: subInputSchema,
          retry: "ReadOnly",
          execution: "Sequential",
          requires_approval: false,
          deferred: false,
          group: "",
          output_limits: null,
        });
        wireSubagents.push({ name, worker: subBinding });
      }
    }

    const binding: Record<string, unknown> = {
      id: config.id ?? defaultId,
      instructions: config.instructions,
      config: buildModelWire(model.config),
      limits: buildLimits(config.limits),
      retry: buildRetry(config.retry),
      tools: wireTools,
      subagents: wireSubagents,
      context_window: buildContextWindow(config.contextWindow),
      memory: config.memory
        ? {
            max_bytes: config.memory.maxBytes ?? 4096,
            max_items: config.memory.maxItems ?? 8,
            sentences: config.memory.sentences ?? 2,
          }
        : null,
      input_schema: schemaToBloodJson(config.inputSchema),
      output_schema: schemaToBloodJson(config.outputSchema),
    };

    return makeAgentRuntime<SchemaType<InputSchema>, SchemaType<OutputSchema>>(
      binding,
      toolkits,
      { caps, storage, model, compaction, hooks, authorizer, memory, tracer, progress },
      ctx,
      { inputSchema: config.inputSchema, outputSchema: config.outputSchema },
    );
  }) as any;
}

/** Define a Dracula agent as an idiomatic Effect `Context.Service` with a static `.layer`. */
export const Service =
  <Self>() =>
  <
    const Id extends string,
    Tools extends Record<string, AiTool.Any> = Record<string, never>,
    Subagents extends Record<string, SubagentDefinition<any, any, any>> = Record<string, never>,
    InputSchema extends Schema.Constraint | undefined = undefined,
    OutputSchema extends Schema.Constraint | undefined = undefined,
  >(
    id: Id,
    config: AgentConfig<Tools, Subagents, InputSchema, OutputSchema>,
  ) => {
    const Base = Context.Service<
      Self,
      AgentRuntime<SchemaType<InputSchema>, SchemaType<OutputSchema>>
    >()(id);
    abstract class AgentServiceClass extends Base {
      static readonly config = config;
      static readonly layer: Layer.Layer<
        Self,
        never,
        | Storage
        | Model
        | ToolkitHandlersOf<
            NonNullable<AgentConfig<Tools, Subagents, InputSchema, OutputSchema>["toolkit"]>
          >
        | SubagentHandlersOf<Subagents>
      > = Layer.effect(Base, buildAgentRuntimeEffect(id, config));
    }
    return AgentServiceClass;
  };

/** Define a child subagent contract (accepts standard `effect/ai` `Toolkit` & schemas). */
export function subagent<
  Tools extends Record<string, AiTool.Any> = Record<string, never>,
  InputSchema extends Schema.Constraint | undefined = undefined,
  OutputSchema extends Schema.Constraint | undefined = undefined,
>(
  def: SubagentDefinition<Tools, InputSchema, OutputSchema>,
): SubagentDefinition<Tools, InputSchema, OutputSchema> {
  return def;
}

export const Agent = {
  Service,
  subagent,
} as const;
