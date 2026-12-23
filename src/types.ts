import type { JsonValue } from "@earendil-works/chord/delta";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  ModelThinkingLevel,
  TextContent,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { Schema, Static } from "@earendil-works/pi-schema";

export const ROOT_CONVERSATION_ID = 1;

export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export interface InputEntry {
  readonly kind: string;
  readonly data?: JsonValue;
}

export type UserInput = string | readonly (TextContent | ImageContent)[];

export interface ToolOutputLimits {
  readonly maxBytes?: number;
  readonly maxLines?: number;
  readonly retain?: "head" | "tail";
}

export interface DraculaSpanAttr {
  readonly key: string;
  readonly value: string;
}

export interface DraculaSpanRecord {
  readonly name: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id?: string | null;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly ok: boolean;
  readonly error?: string | null;
  readonly attributes: readonly DraculaSpanAttr[];
}

export interface DraculaModelRetryPolicy {
  readonly maxRetries: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly multiplier?: number;
}

export type DraculaSignalDelivery =
  | "Delivered"
  | "Duplicate"
  | "Closed"
  | "NotFound"
  | { readonly Invalid: { readonly "0": string } };

export interface ToolWaitSignal {
  readonly name: string;
  readonly key: string;
  readonly deadlineMs?: number;
}

export interface ToolExecutionResult {
  readonly output: readonly (TextContent | ImageContent)[];
  readonly structuredOutput?: unknown;
  readonly details?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly waitSignal?: ToolWaitSignal;
}

export interface ToolExecutionContext {
  readonly abortSignal: AbortSignal;
}

export interface ChildScoutRequest {
  readonly taskId: string;
  readonly prompt: string;
  readonly maxTurns: number;
  readonly instructions: string;
  readonly allowedTools: readonly ToolRegistration[];
  readonly model?: ModelRef;
  readonly thinkingLevel?: ModelThinkingLevel;
}

export interface ChildScoutResult {
  readonly status: "done" | "unanswered";
  readonly text?: string;
  readonly reason?: string;
  readonly conversationId: string;
}

export interface ToolExecutionApi {
  readonly conversationId: number;
  readonly taskId: string;
  readonly isScout: boolean;
  readonly registry: Registry;
  readonly runScout: (request: ChildScoutRequest, signal: AbortSignal) => Promise<ChildScoutResult>;
  readonly details: (data: Record<string, unknown>) => Promise<void>;
}

export interface ToolRegistration<TParams = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Schema;
  readonly structuredOutputSchema?: Schema;
  readonly deferred?: boolean;
  readonly replay?: "safe" | "unsafe";
  readonly executionMode?: "parallel" | "sequential";
  readonly outputLimits?: ToolOutputLimits;
  execute(
    args: TParams,
    api: ToolExecutionApi,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> | ToolExecutionResult;
}

export interface PromptSection {
  readonly name: string;
  readonly render: () => string | undefined | Promise<string | undefined>;
}

export interface BeforeRequestContext {
  readonly messages: readonly Message[];
  readonly turns: number;
  readonly maxTurns: number | undefined;
  readonly isScout: boolean;
}

export interface BeforeToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export type ExtensionHook =
  | {
      readonly kind: "beforeRequest";
      readonly run: (
        ctx: BeforeRequestContext,
      ) =>
        | Promise<{ readonly messages?: readonly Message[] } | undefined>
        | { readonly messages?: readonly Message[] }
        | undefined;
    }
  | {
      readonly kind: "beforeTool";
      readonly run: (
        call: BeforeToolCall,
        api: ToolExecutionApi,
      ) =>
        | Promise<{ readonly block?: string } | undefined>
        | { readonly block?: string }
        | undefined;
    }
  | {
      readonly kind: "afterTool";
      readonly run: (
        call: BeforeToolCall,
        result: ToolExecutionResult,
        api: ToolExecutionApi,
      ) => Promise<ToolExecutionResult | undefined> | ToolExecutionResult | undefined;
    }
  | {
      readonly kind: "afterFailedRun";
      readonly run: (failure: LiveRunFailure) => Promise<void> | void;
    };

export interface ExtensionNamespace {
  readonly name: string;
  readonly description: string;
}

export interface Extension {
  readonly name: string;
  readonly namespace?: ExtensionNamespace;
  readonly tools?: readonly ToolRegistration[];
  readonly sections?: readonly PromptSection[];
  readonly hooks?: readonly ExtensionHook[];
}

export interface RegisteredToolEntry {
  readonly extension: Extension;
  readonly tool: ToolRegistration;
}

export interface Registry {
  install(extension: Extension): void;
  installed(): readonly Extension[];
  tools(): readonly RegisteredToolEntry[];
  sections(): readonly PromptSection[];
  hooks(): readonly ExtensionHook[];
}

export interface UsageBucket {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly totalTokens?: number;
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly total?: number;
  };
}

export interface UsageState {
  readonly models: Readonly<Record<string, UsageBucket>>;
  readonly tools: Readonly<Record<string, UsageBucket>>;
}

export type EntryModelMessage =
  | { readonly role: "user"; readonly content: string | readonly (TextContent | ImageContent)[] }
  | AssistantMessage
  | ToolResultMessage;

export interface EntryRecord {
  readonly id: number;
  readonly kind: string;
  readonly data?: JsonValue;
  readonly model?: readonly EntryModelMessage[];
}

export interface LiveToolSlot {
  readonly callId: string;
  readonly status: "running" | "done";
}

export interface LiveRunFailure {
  readonly reason: string;
  readonly detail?: string;
  readonly first?: number;
}

export interface LiveState {
  readonly run?: { readonly id: string; readonly turns: number };
  readonly runFailure?: LiveRunFailure;
  readonly generation?: {
    readonly message: {
      readonly role: "assistant";
      readonly content: readonly (
        | TextContent
        | {
            readonly type: "toolCall";
            readonly id: string;
            readonly name: string;
            readonly arguments: Record<string, unknown>;
          }
      )[];
    };
  };
  readonly tools?: readonly LiveToolSlot[];
}

export interface ConversationView {
  readonly entries: readonly EntryRecord[];
  readonly docs: Readonly<Record<string, unknown>>;
}

export interface DraculaReceipt {
  readonly operationId: string;
  readonly session: string;
  readonly accepted: boolean;
}

export interface DraculaOperationResult {
  readonly operationId: string;
  readonly session: string;
  readonly status: "done" | "unanswered";
  readonly reason?: string;
  readonly text?: string;
}

export interface DraculaPendingOperation {
  readonly operationId: string;
  readonly session: string;
  readonly status: "queued" | "running";
}

export function defineTool<S extends Schema>(
  spec: Omit<ToolRegistration<Static<S>>, "parameters"> & { readonly parameters: S },
): ToolRegistration {
  return spec as unknown as ToolRegistration;
}

export function defineExtension(ext: Extension): Extension {
  return ext;
}

export function section(
  name: string,
  render: () => string | undefined | Promise<string | undefined>,
): PromptSection {
  return { name, render };
}

/** Compose middleware around an existing tool registration (Blood `Tools.WithHooks` counterpart). */
export function wrapTool<TParams = Record<string, unknown>>(
  tool: ToolRegistration<TParams>,
  wrapper: (
    args: TParams,
    api: ToolExecutionApi,
    context: ToolExecutionContext,
    next: () => Promise<ToolExecutionResult>,
  ) => Promise<ToolExecutionResult>,
): ToolRegistration<TParams> {
  return {
    ...tool,
    execute(args, api, context) {
      return wrapper(args, api, context, () => Promise.resolve(tool.execute(args, api, context)));
    },
  };
}

/** Compose a transform around an existing prompt section. */
export function wrapSection(
  target: PromptSection,
  transform: (rendered: string | undefined) => string | undefined | Promise<string | undefined>,
): PromptSection {
  return {
    name: target.name,
    async render() {
      return transform(await target.render());
    },
  };
}

export function createRegistry(): Registry {
  const list: Extension[] = [];
  return {
    install(extension) {
      const idx = list.findIndex((e) => e.name === extension.name);
      if (idx >= 0) {
        list[idx] = extension;
      } else {
        list.push(extension);
      }
    },
    installed() {
      return list;
    },
    tools() {
      const out: RegisteredToolEntry[] = [];
      for (const extension of list) {
        for (const tool of extension.tools ?? []) {
          out.push({ extension, tool });
        }
      }
      return out;
    },
    sections() {
      const out: PromptSection[] = [];
      for (const extension of list) {
        for (const s of extension.sections ?? []) {
          out.push(s);
        }
      }
      return out;
    },
    hooks() {
      const out: ExtensionHook[] = [];
      for (const extension of list) {
        for (const h of extension.hooks ?? []) {
          out.push(h);
        }
      }
      return out;
    },
  };
}
