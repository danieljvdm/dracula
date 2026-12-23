import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
  CodemodeJsonSchema,
  CodemodeSandboxBase,
  CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import { obj, str } from "@earendil-works/pi-schema";

import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "./types.ts";

export interface DraculaCodemodeOptions {
  readonly sandbox: CodemodeSandboxBase;
  readonly models?: boolean;
}

function summarizeToolResultForScript(result: ToolExecutionResult): unknown {
  if (result.structuredOutput !== undefined) {
    return result.structuredOutput;
  }
  const texts = result.output
    .filter((p): p is TextContent => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  if (result.isError) {
    throw new Error(texts || "Tool execution failed");
  }
  return texts;
}

/**
 * Sandboxed JavaScript codemode extension backed by QuickJS Wasm (`@earendil-works/pi-codemode`).
 * Allows the model to batch and compose calls to any registered Dracula tool in one round.
 */
export function createCodemodeExtension(options: DraculaCodemodeOptions): Extension {
  const codemodeTool = defineTool({
    name: "codemode",
    description:
      "Execute an async JavaScript body in an isolated QuickJS sandbox with `tools.<name>(args)` for all registered tools (including deferred ones), `text(str)`, `image(img)`, and `console.log(...)`. Use `return value` to return a structured result.",
    replay: "unsafe",
    executionMode: "sequential",
    outputLimits: { maxBytes: 48_000, retain: "tail" },
    parameters: obj({
      code: str({
        minLength: 1,
        description:
          "Async JavaScript function body using `await tools.<toolName>(args)` and `return ...`.",
      }),
    }),
    async execute(args, api, context): Promise<ToolExecutionResult> {
      const hooks = api.registry.hooks();
      const registeredTools = api.registry
        .tools()
        .filter((entry) => entry.tool.name !== "codemode");

      const prevNames = options.sandbox.tools.map((t) => t.name);
      for (const name of prevNames) {
        options.sandbox.unregisterTool(name);
      }

      for (const entry of registeredTools) {
        const tool = entry.tool;
        const wrapped: CodemodeTool = {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as unknown as CodemodeJsonSchema,
          ...(tool.structuredOutputSchema
            ? { outputSchema: tool.structuredOutputSchema as unknown as CodemodeJsonSchema }
            : {}),
          async execute(toolArgs, toolCtx) {
            const normalized =
              typeof toolArgs === "object" && toolArgs !== null && !Array.isArray(toolArgs)
                ? (toolArgs as Record<string, unknown>)
                : {};
            for (const h of hooks) {
              if (h.kind === "beforeTool") {
                const check = await h.run(
                  { id: `${api.taskId}:${tool.name}`, name: tool.name, arguments: normalized },
                  api,
                );
                if (check?.block) {
                  throw new Error(`Tool call blocked: ${check.block}`);
                }
              }
            }
            const combinedSignal = AbortSignal.any([context.abortSignal, toolCtx.signal]);
            const res = await tool.execute(normalized, api, { abortSignal: combinedSignal });
            return summarizeToolResultForScript(res);
          },
        };
        options.sandbox.registerTool(wrapped);
      }

      const result = await options.sandbox.execute(args.code, {
        signal: context.abortSignal,
      });

      const output: (TextContent | ImageContent)[] = [];
      for (const item of result.output) {
        if (item.type === "text") {
          output.push({ type: "text", text: item.text });
        } else if (item.type === "image") {
          output.push({ type: "image", data: item.data, mimeType: item.mimeType });
        }
      }

      if (!result.ok) {
        const errMsg = result.error.stack
          ? `${result.error.message}\n${result.error.stack}`
          : result.error.message;
        output.push({ type: "text", text: `Codemode error (${result.error.kind}): ${errMsg}` });
        return { output, isError: true };
      }

      if (result.value !== undefined) {
        output.push({
          type: "text",
          text:
            typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2),
        });
      }

      if (output.length === 0) {
        output.push({ type: "text", text: "(codemode completed with no output)" });
      }

      return { output };
    },
  });

  return defineExtension({
    name: "codemode",
    tools: [codemodeTool],
  });
}
