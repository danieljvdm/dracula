// Bridges standard `effect/ai` `Tool` & `Toolkit` onto Blood Dracula `ToolSpec` and `Tools.Worker`.
//
// Built-in `effect/ai` annotations map natively:
// - `Tool.Readonly`     -> Blood `retry: "ReadOnly"`
// - `Tool.Idempotent`   -> Blood `retry: { Idempotent: contract }`
// - `Tool.DeferLoading` -> Blood `deferred: true` (Okapi BM25 `tool_search`)
// - `tool.needsApproval` -> Blood `requires_approval: true`
// - `Tool.getJsonSchema` -> Blood `input_schema` (computed lazily when the Agent layer builds)
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import * as AiTool from "effect/ai/Tool";

export interface OutputLimits {
  readonly maxLines?: number;
  readonly maxBytes?: number;
  readonly retain?: "Head" | "Tail";
}

export type ExecutionMode = "Parallel" | "Sequential";

/** Execution scheduling hint for Blood's tool batcher (default `"Sequential"`). */
export const Execution = Context.Reference<ExecutionMode>("@dracula/effect/Tool/Execution", {
  defaultValue: () => "Sequential",
});

/** Logical group name used by Blood's BM25 `tool_search` for deferred tools. */
export const Group = Context.Reference<string | undefined>("@dracula/effect/Tool/Group", {
  defaultValue: () => undefined,
});

/** Tool contract version string (default `"1"`). */
export const Version = Context.Reference<string>("@dracula/effect/Tool/Version", {
  defaultValue: () => "1",
});

/** Per-tool output truncation policy enforced inside Blood Wasm. */
export const OutputLimitsRef = Context.Reference<OutputLimits | undefined>(
  "@dracula/effect/Tool/OutputLimits",
  { defaultValue: () => undefined },
);

/** Idempotency contract string when `Tool.Idempotent` is `true` (default `"idempotent"`). */
export const IdempotencyContract = Context.Reference<string>(
  "@dracula/effect/Tool/IdempotencyContract",
  { defaultValue: () => "idempotent" },
);

/** Failure that maps cleanly to Blood `ToolError.Rejected` (model sees error, run continues). */
export class Rejected extends Data.TaggedError("@dracula/effect/Tool/Rejected")<{
  readonly reason: string;
}> {}

// ---------------------------------------------------------------------------
// Durable Wait results a standard `effect/ai` tool handler can return
// ---------------------------------------------------------------------------

export const WaitUntilSchema = Schema.Struct({
  _tag: Schema.Literal("DraculaWaitUntil"),
  atMs: Schema.Number,
});

export const WaitInputSchema = Schema.Struct({
  _tag: Schema.Literal("DraculaWaitInput"),
  prompt: Schema.String,
});

export const WaitSignalSchema = Schema.Struct({
  _tag: Schema.Literal("DraculaWaitSignal"),
  name: Schema.String,
  key: Schema.String,
  deadlineMs: Schema.optional(Schema.NullOr(Schema.Number)),
});

export const WaitSchema = Schema.Union([WaitUntilSchema, WaitInputSchema, WaitSignalSchema]);

export type WaitResult = typeof WaitSchema.Type;

export const Wait = {
  Schema: WaitSchema,
  UntilSchema: WaitUntilSchema,
  InputSchema: WaitInputSchema,
  SignalSchema: WaitSignalSchema,
  until: (atMs: number): typeof WaitUntilSchema.Type => ({ _tag: "DraculaWaitUntil", atMs }),
  input: (prompt: string): typeof WaitInputSchema.Type => ({ _tag: "DraculaWaitInput", prompt }),
  signal: (opts: {
    readonly name: string;
    readonly key: string;
    readonly deadlineMs?: number | null;
  }): typeof WaitSignalSchema.Type => ({
    _tag: "DraculaWaitSignal",
    name: opts.name,
    key: opts.key,
    deadlineMs: opts.deadlineMs ?? null,
  }),
} as const;

export function isWaitResult(u: unknown): u is WaitResult {
  if (typeof u !== "object" || u === null || !("_tag" in u)) return false;
  const tag = (u as { _tag?: unknown })._tag;
  return tag === "DraculaWaitUntil" || tag === "DraculaWaitInput" || tag === "DraculaWaitSignal";
}

export interface BloodToolSpecWire {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly input_schema: unknown;
  readonly retry: "Never" | "ReadOnly" | { readonly Idempotent: { readonly "0": string } };
  readonly execution: ExecutionMode;
  readonly requires_approval: boolean;
  readonly deferred: boolean;
  readonly group: string;
  readonly output_limits: {
    readonly max_lines: number | null;
    readonly max_bytes: number | null;
    readonly retain: "Head" | "Tail";
  } | null;
}

/** Compile an `effect/ai` `Tool` into Dracula Blood's `ToolSpec` wire representation. */
export function compileAiToolSpec(tool: AiTool.Any): BloodToolSpecWire {
  const readonly = Context.get(tool.annotations, AiTool.Readonly);
  const idempotent = Context.get(tool.annotations, AiTool.Idempotent);
  const deferred = Context.get(tool.annotations, AiTool.DeferLoading);
  const execution = Context.get(tool.annotations, Execution);
  const group = Context.get(tool.annotations, Group);
  const version = Context.get(tool.annotations, Version);
  const outputLimits = Context.get(tool.annotations, OutputLimitsRef);
  const contract = Context.get(tool.annotations, IdempotencyContract);

  const retry: BloodToolSpecWire["retry"] = readonly
    ? "ReadOnly"
    : idempotent
      ? { Idempotent: { "0": contract } }
      : "Never";

  const rawSchema = AiTool.getJsonSchema(tool) as Record<string, unknown>;
  // Strip top-level `$schema` metadata key if present so Blood's strict JSON-Schema validator accepts it.
  const { $schema: _ignored, ...cleanSchema } = rawSchema;

  return {
    name: tool.name,
    version,
    description: AiTool.getDescription(tool) ?? "",
    input_schema: Object.keys(cleanSchema).length > 0 ? cleanSchema : { type: "object", properties: {} },
    retry,
    execution,
    requires_approval: tool.needsApproval === true,
    deferred,
    group: group ?? "",
    output_limits: outputLimits
      ? {
          max_lines: outputLimits.maxLines ?? null,
          max_bytes: outputLimits.maxBytes ?? null,
          retain: outputLimits.retain ?? "Head",
        }
      : null,
  };
}

export const DraculaTool = {
  Execution,
  Group,
  Version,
  OutputLimits: OutputLimitsRef,
  IdempotencyContract,
  Rejected,
  Wait,
} as const;
