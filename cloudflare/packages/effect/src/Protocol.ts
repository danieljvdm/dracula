// Typed Blood Dracula wire protocol & ergonomic Effect helpers (`RunState`, `Resolution`,
// `HistoryEntry`, `RunOutcome`, `RunOutputError`).
//
// Shapes match `agent/types.blood`'s `@derive(std.Json)` encoding byte-for-byte.
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export type StopReason = "ModelCalls" | "ToolCalls" | "Tokens" | "ActiveBudget" | "Expired";

export interface TokenUsage {
  readonly input: number;
  readonly output: number;
}

export interface Usage {
  readonly model_calls: number;
  readonly tool_calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly active_ms: number;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface ToolResult {
  readonly call_id: string;
  readonly value: unknown;
  readonly is_error: boolean;
}

export type Reply =
  | { readonly Final: { readonly "0": unknown } }
  | { readonly Tools: { readonly "0": readonly ToolCall[] } };

export interface ModelResponse {
  readonly reply: Reply;
  readonly usage: TokenUsage;
}

export interface SteeringInput {
  readonly id: string;
  readonly instruction: string;
}

export type HistoryEntry<Input = unknown> =
  | { readonly Input: { readonly "0": Input } }
  | { readonly Steering: { readonly "0": SteeringInput } }
  | {
      readonly Exchange: {
        readonly response: ModelResponse;
        readonly results: readonly ToolResult[];
      };
    }
  | { readonly Compaction: { readonly summary: string; readonly kept: number } };

export type WaitRequest =
  | { readonly Input: { readonly "0": string } }
  | { readonly Until: { readonly "0": number } }
  | {
      readonly Signal: {
        readonly name: string;
        readonly key: string;
        readonly deadline_ms: number | null;
      };
    };

export type OperationStatus =
  | "Pending"
  | "Approval"
  | "Dispatched"
  | { readonly Child: { readonly "0": string } }
  | { readonly Waiting: { readonly "0": WaitRequest } }
  | { readonly Complete: { readonly "0": ToolResult } }
  | { readonly Unknown: { readonly "0": string } };

export interface Operation {
  readonly call: ToolCall;
  readonly spec: Record<string, unknown>;
  readonly idempotency_key: string;
  readonly status: OperationStatus;
}

export type Settlement<Output = unknown> =
  | "Cancelled"
  | { readonly Completed: { readonly "0": Output } }
  | { readonly Stopped: { readonly "0": StopReason } }
  | { readonly Failed: { readonly "0": string } };

export type Phase<Output = unknown> =
  | "Ready"
  | "ModelInFlight"
  | "Tools"
  | {
      readonly RetryWait: {
        readonly attempt: number;
        readonly resume_at_ms: number;
        readonly reason: string;
      };
    }
  | { readonly Settled: { readonly "0": Settlement<Output> } };

export interface RunState<Input = unknown, Output = unknown> {
  readonly id: string;
  readonly conversation_id: string;
  readonly key: string;
  readonly binding: Record<string, unknown>;
  readonly input: Input;
  readonly expires_at_ms: number | null;
  readonly generation: number;
  readonly revision: number;
  readonly phase: Phase<Output>;
  readonly retry_attempts: number;
  readonly usage: Usage;
  readonly prior_context: readonly HistoryEntry<Input>[];
  readonly history: readonly HistoryEntry<Input>[];
  readonly pending_response: ModelResponse | null;
  readonly operations: readonly Operation[];
  readonly queued: readonly SteeringInput[];
  readonly parent: unknown;
  readonly children: readonly unknown[];
  readonly child_usage: Usage;
  readonly trace: unknown;
}

export type RunOutcome<Output = unknown> =
  | { readonly _tag: "Running"; readonly phase: "Ready" | "ModelInFlight" | "Tools" | "RetryWait" }
  | { readonly _tag: "Completed"; readonly value: Output }
  | { readonly _tag: "Stopped"; readonly reason: StopReason }
  | { readonly _tag: "Failed"; readonly message: string }
  | { readonly _tag: "Cancelled" };

export class RunOutputError extends Schema.TaggedError<RunOutputError>()("RunOutputError", {
  runId: Schema.String,
  reason: Schema.Union([
    Schema.Literal("Waiting"),
    Schema.Literal("Stopped"),
    Schema.Literal("Failed"),
    Schema.Literal("Cancelled"),
  ]),
  detail: Schema.optional(Schema.String),
}) {}

export const RunState = {
  /** Project Blood's nested `phase` enum into a flat discriminated union. */
  outcome<Input, Output>(state: RunState<Input, Output>): RunOutcome<Output> {
    const phase = state.phase;
    if (phase === "Ready" || phase === "ModelInFlight" || phase === "Tools") {
      return { _tag: "Running", phase };
    }
    if (Predicate.isObject(phase) && "RetryWait" in phase) {
      return { _tag: "Running", phase: "RetryWait" };
    }
    if (Predicate.isObject(phase) && "Settled" in phase) {
      const settlement = phase.Settled["0"];
      if (settlement === "Cancelled") return { _tag: "Cancelled" };
      if (Predicate.isObject(settlement) && "Completed" in settlement) {
        return { _tag: "Completed", value: settlement.Completed["0"] };
      }
      if (Predicate.isObject(settlement) && "Stopped" in settlement) {
        return { _tag: "Stopped", reason: settlement.Stopped["0"] };
      }
      if (Predicate.isObject(settlement) && "Failed" in settlement) {
        return { _tag: "Failed", message: settlement.Failed["0"] };
      }
    }
    return { _tag: "Running", phase: "Ready" };
  },

  /** Return `Some(output)` when the run settled with `Completed`, otherwise `None`. */
  output<Input, Output>(state: RunState<Input, Output>): Option.Option<Output> {
    const o = RunState.outcome(state);
    return o._tag === "Completed" ? Option.some(o.value) : Option.none();
  },

  /** Return all tool operations currently gated on human approval. */
  pendingApprovals<Input, Output>(state: RunState<Input, Output>): readonly Operation[] {
    return state.operations.filter((op) => op.status === "Approval");
  },
} as const;

// ---------------------------------------------------------------------------
// Resolution — ergonomic tagged constructors + Blood wire JSON interop
// ---------------------------------------------------------------------------

export type Resolution =
  | { readonly _tag: "Approve"; readonly approved: boolean }
  | { readonly _tag: "Input"; readonly value: unknown }
  | {
      readonly _tag: "Signal";
      readonly name: string;
      readonly key: string;
      readonly value: unknown;
    }
  | { readonly _tag: "Reconcile"; readonly result: ToolResult };

export type ResolutionWire =
  | { readonly Approve: { readonly "0": boolean } }
  | { readonly Input: { readonly "0": unknown } }
  | {
      readonly Signal: {
        readonly name: string;
        readonly key: string;
        readonly value: unknown;
      };
    }
  | { readonly Reconcile: { readonly "0": ToolResult } };

export type ResolutionInput = Resolution | ResolutionWire;

export const Resolution = {
  approve: (approved: boolean): Resolution => ({ _tag: "Approve", approved }),
  input: (value: unknown): Resolution => ({ _tag: "Input", value }),
  signal: (opts: {
    readonly name: string;
    readonly key: string;
    readonly value: unknown;
  }): Resolution => ({ _tag: "Signal", ...opts }),
  reconcile: (result: ToolResult): Resolution => ({ _tag: "Reconcile", result }),

  /** Convert either an ergonomic `Resolution` or raw Blood wire JSON to Blood wire format. */
  toWire(resolution: ResolutionInput): ResolutionWire {
    if ("_tag" in resolution) {
      switch (resolution._tag) {
        case "Approve":
          return { Approve: { "0": resolution.approved } };
        case "Input":
          return { Input: { "0": resolution.value } };
        case "Signal":
          return {
            Signal: { name: resolution.name, key: resolution.key, value: resolution.value },
          };
        case "Reconcile":
          return { Reconcile: { "0": resolution.result } };
      }
    }
    return resolution;
  },
} as const;
