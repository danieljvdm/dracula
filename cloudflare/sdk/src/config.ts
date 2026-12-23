// Pure TypeScript configuration builders for Dracula Blood agents on Cloudflare Durable Objects.
// Zero external dependencies — compiles cleanly to the exact JSON schema decoded by Blood `agent.Agent`.
import type { DraculaToolExecRequest, DraculaToolExecResponse } from "./shim.ts";

export type OpenAiWireApi = "Chat" | "Responses" | "Llama";

export interface ModelConfigInput {
  readonly model: string;
  readonly api?: OpenAiWireApi;
  readonly baseUrl: string;
  readonly temperature?: number | null;
  readonly reasoningEffort?: "low" | "medium" | "high" | null;
}

export interface RetryPolicyInput {
  readonly maxRetries?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly multiplier?: number;
}

export interface LimitsInput {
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

export interface ContextWindowInput {
  readonly tokens: number;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly summaryTokens?: number;
}

export interface OutputLimitsInput {
  readonly maxBytes?: number;
  readonly maxLines?: number;
  readonly retain?: "Head" | "Tail";
}

export type ToolRetryInput = "Never" | "ReadOnly" | { readonly Idempotent: { readonly "0": string } };

export interface ToolConfig<TArgs = Record<string, unknown>> {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly parameters?: Record<string, unknown> | boolean;
  readonly retry?: ToolRetryInput;
  readonly execution?: "Parallel" | "Sequential";
  readonly requiresApproval?: boolean;
  readonly deferred?: boolean;
  readonly group?: string;
  readonly outputLimits?: OutputLimitsInput;
  readonly execute: (
    args: TArgs,
    req: DraculaToolExecRequest,
  ) => Promise<DraculaToolExecResponse> | DraculaToolExecResponse;
}

export interface PluginConfig {
  readonly name: string;
  readonly instructions?: string;
  readonly tools?: readonly ToolConfig[];
  readonly beforeTool?: (
    req: DraculaToolExecRequest,
  ) => Promise<{ readonly block: string } | undefined> | { readonly block: string } | undefined;
}

export interface SubagentConfig {
  readonly name: string;
  readonly description?: string;
  readonly requiresApproval?: boolean;
  readonly agent: AgentConfig | CompiledAgent;
}

export interface AgentConfig {
  readonly id: string;
  readonly instructions?: string;
  readonly model: ModelConfigInput;
  readonly limits?: LimitsInput;
  readonly retry?: RetryPolicyInput;
  readonly contextWindow?: ContextWindowInput | null;
  readonly tools?: readonly ToolConfig[];
  readonly plugins?: readonly PluginConfig[];
  readonly subagents?: readonly SubagentConfig[];
  readonly inputSchema?: Record<string, unknown> | boolean;
  readonly outputSchema?: Record<string, unknown> | boolean;
}

export interface CompiledAgent {
  readonly binding: Record<string, unknown>;
  readonly tools: ReadonlyMap<string, ToolConfig>;
  readonly plugins: readonly PluginConfig[];
}

export function defineModel(config: ModelConfigInput): ModelConfigInput {
  return config;
}

export function defineTool<TArgs = Record<string, unknown>>(
  tool: ToolConfig<TArgs>,
): ToolConfig<TArgs> {
  return tool;
}

export function definePlugin(plugin: PluginConfig): PluginConfig {
  return plugin;
}

export function defineAgent(config: AgentConfig): CompiledAgent {
  const toolMap = new Map<string, ToolConfig>();
  const toolSpecs: Record<string, unknown>[] = [];
  const instructionParts: string[] = [];

  if (config.instructions?.trim()) {
    instructionParts.push(config.instructions.trim());
  }

  const allPlugins = config.plugins ?? [];
  for (const plugin of allPlugins) {
    if (plugin.instructions?.trim()) {
      instructionParts.push(plugin.instructions.trim());
    }
    for (const tool of plugin.tools ?? []) {
      registerTool(tool, plugin.name);
    }
  }
  for (const tool of config.tools ?? []) {
    registerTool(tool, tool.group ?? "");
  }

  function registerTool(tool: ToolConfig, defaultGroup: string) {
    toolMap.set(tool.name, tool);
    toolSpecs.push({
      name: tool.name,
      version: tool.version ?? "1",
      description: tool.description ?? "",
      input_schema: tool.parameters ?? true,
      retry: tool.retry ?? "Never",
      execution: tool.execution ?? "Parallel",
      requires_approval: Boolean(tool.requiresApproval),
      deferred: Boolean(tool.deferred),
      group: tool.group ?? defaultGroup,
      output_limits: tool.outputLimits
        ? {
            max_bytes: tool.outputLimits.maxBytes ?? null,
            max_lines: tool.outputLimits.maxLines ?? null,
            retain: tool.outputLimits.retain ?? "Head",
          }
        : null,
    });
  }

  const subagents: Record<string, unknown>[] = [];
  for (const sub of config.subagents ?? []) {
    const compiled = "binding" in sub.agent ? sub.agent : defineAgent(sub.agent);
    for (const [k, v] of compiled.tools) {
      if (!toolMap.has(k)) toolMap.set(k, v);
    }
    toolSpecs.push({
      name: sub.name,
      version: compiled.binding.id,
      description: sub.description ?? `Delegate to ${sub.name}`,
      input_schema: compiled.binding.input_schema,
      retry: "ReadOnly",
      execution: "Sequential",
      requires_approval: Boolean(sub.requiresApproval),
      deferred: false,
      group: "",
      output_limits: null,
    });
    subagents.push({ name: sub.name, worker: compiled.binding });
  }

  const limits = config.limits ?? {};
  const retry = config.retry ?? {};
  const binding: Record<string, unknown> = {
    id: config.id,
    instructions: instructionParts.join("\n\n"),
    config: {
      model: config.model.model,
      temperature: config.model.temperature ?? null,
      route: JSON.stringify({
        api: config.model.api ?? "Llama",
        base_url: config.model.baseUrl,
      }),
      reasoning_effort: config.model.reasoningEffort ?? null,
    },
    limits: {
      max_model_calls: limits.maxModelCalls ?? 32,
      max_tool_calls: limits.maxToolCalls ?? 128,
      max_tokens: limits.maxTokens ?? 200_000,
      max_parallel_tools: limits.maxParallelTools ?? 4,
      max_response_bytes: limits.maxResponseBytes ?? 1_048_576,
      max_tool_output_bytes: limits.maxToolOutputBytes ?? 262_144,
      max_context_bytes: limits.maxContextBytes ?? 2_097_152,
      operation_timeout_ms: limits.operationTimeoutMs ?? 60_000,
      cleanup_timeout_ms: limits.cleanupTimeoutMs ?? 1_000,
      active_budget_ms: limits.activeBudgetMs ?? 600_000,
    },
    retry: {
      max_retries: retry.maxRetries ?? 0,
      initial_delay_ms: retry.initialDelayMs ?? 500,
      max_delay_ms: retry.maxDelayMs ?? 30_000,
      multiplier: retry.multiplier ?? 2,
    },
    tools: toolSpecs,
    subagents,
    context_window: config.contextWindow
      ? {
          tokens: config.contextWindow.tokens,
          reserve_tokens: config.contextWindow.reserveTokens,
          keep_recent_tokens: config.contextWindow.keepRecentTokens,
          summary_tokens: config.contextWindow.summaryTokens ?? 4_096,
        }
      : null,
    memory: null,
    input_schema: config.inputSchema ?? true,
    output_schema: config.outputSchema ?? { type: "string" },
  };

  return { binding, tools: toolMap, plugins: allPlugins };
}
