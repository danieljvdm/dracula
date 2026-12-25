import {
  DurableObjectState as AlchemyDurableObjectState,
  fromDurableObjectState as alchemyFromDurableObjectState,
} from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AiTool from "effect/ai/Tool";
import * as AiToolkit from "effect/ai/Toolkit";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  Agent,
  Compaction,
  Model,
  Resolution,
  RunState,
  type HistoryEntry,
  type RunOutcome,
} from "../src/index.ts";
import { DraculaAlchemy } from "../src/alchemy.ts";
import type { LayeredAgentDO } from "./test-worker.ts";

const typedEnv = env as unknown as { LAYERED: DurableObjectNamespace<LayeredAgentDO> };

const EchoTool = AiTool.make("echo", {
  description: "Echo a string",
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.String,
}).annotate(AiTool.Readonly, true);

const EchoToolkit = AiToolkit.make(EchoTool);

class AlchemyEchoAgent extends Agent.Service<AlchemyEchoAgent>()("test/AlchemyEchoAgent", {
  instructions: "Echo concisely.",
  toolkit: EchoToolkit,
}) {}

// Typed input & output Schemas (including Schema.Class) for compile-time + runtime Blood interop.
class TriageInput extends Schema.Class<TriageInput>("TriageInput")({
  repo: Schema.String,
  issue: Schema.Int,
}) {}

class TriageOutput extends Schema.Class<TriageOutput>("TriageOutput")({
  severity: Schema.Union([Schema.Literal("low"), Schema.Literal("high")]),
  summary: Schema.String,
  approved: Schema.Boolean,
}) {}

const ApproveActionTool = AiTool.make("apply_label", {
  description: "Apply a triage label (requires approval)",
  parameters: Schema.Struct({ label: Schema.String }),
  success: Schema.Struct({ applied: Schema.String }),
  needsApproval: true,
});

const TriageToolkit = AiToolkit.make(ApproveActionTool);

class TriageAgent extends Agent.Service<TriageAgent>()("test/TriageAgent", {
  instructions: "Triage incoming issues into structured JSON.",
  toolkit: TriageToolkit,
  inputSchema: TriageInput,
  outputSchema: TriageOutput,
}) {}

describe("@dracula/cf/alchemy — native Alchemy v2 Cloudflare.DurableObject adapter", () => {
  it("runs DraculaAlchemy.durableObject against Alchemy's Cloudflare.DurableObjectState with effect/ai Toolkit + Compaction layer", async () => {
    const stub = typedEnv.LAYERED.get(typedEnv.LAYERED.newUniqueId());
    const result = await runInDurableObject(stub, async (_inst, ctx) => {
      let step = 0;
      const scriptedModel = Model.layer({
        config: { model: "scripted", baseUrl: "https://scripted.local/v1", api: "Llama" },
        fetch: () =>
          Effect.sync(() => {
            step += 1;
            if (step === 1) {
              return [
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "alch_1",
                            type: "function",
                            function: { name: "echo", arguments: JSON.stringify({ text: "alchemy-v2" }) },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
                `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
                "data: [DONE]\n\n",
              ].join("");
            }
            return [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "alchemy-ok" }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
          }),
      });

      const agentLive = AlchemyEchoAgent.layer.pipe(
        Layer.provide(EchoToolkit.toLayer({ echo: ({ text }) => Effect.succeed(`echo:${text}`) })),
        Layer.provide(Compaction.layer(() => Effect.succeed(Compaction.default))),
        Layer.provide(scriptedModel),
      );

      const alchemyState = alchemyFromDurableObjectState(ctx as any);
      const initProgram = DraculaAlchemy.durableObject(AlchemyEchoAgent, agentLive).pipe(
        Effect.provideService(AlchemyDurableObjectState, alchemyState),
      );
      const instanceHandlers = await Effect.runPromise(Effect.flatten(initProgram));

      const sub = await Effect.runPromise(
        instanceHandlers.submit({ conversation: "c-alch", key: "k1", input: "say alchemy-v2" }),
      );
      await Effect.runPromise(instanceHandlers.waitIdle());
      const outcome = await Effect.runPromise(instanceHandlers.outcome(sub.id));
      const hist = await Effect.runPromise(instanceHandlers.history("c-alch"));
      return { outcome, historyJson: JSON.stringify(hist) };
    });

    expect(result.outcome).toEqual({ _tag: "Completed", value: "alchemy-ok" });
    expect(result.historyJson).toContain("echo:alchemy-v2");
  });

  it("enforces compile-time & runtime Schema interop (Schema.Class input/output + typed Resolution + RunState.outcome)", async () => {
    const stub = typedEnv.LAYERED.get(typedEnv.LAYERED.newUniqueId());
    const result = await runInDurableObject(stub, async (_inst, ctx) => {
      let step = 0;
      let capturedResponseFormat: Record<string, unknown> | undefined;
      const scriptedModel = Model.layer({
        config: { model: "scripted", baseUrl: "https://scripted.local/v1", api: "Llama" },
        fetch: (req) =>
          Effect.sync(() => {
            const parsedReq = JSON.parse(new TextDecoder().decode(req.body)) as {
              response_format?: Record<string, unknown>;
            };
            capturedResponseFormat = parsedReq.response_format;
            step += 1;
            if (step === 1) {
              return [
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "lbl_1",
                            type: "function",
                            function: { name: "apply_label", arguments: JSON.stringify({ label: "p0" }) },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
                `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } })}\n\n`,
                "data: [DONE]\n\n",
              ].join("");
            }
            const structuredReply = JSON.stringify({
              value: {
                severity: "high",
                summary: "Crash on startup in acme/app#42",
                approved: true,
              },
            });
            return [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: structuredReply }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 10 } })}\n\n`,
              "data: [DONE]\n\n",
            ].join("");
          }),
      });

      const triageLive = TriageAgent.layer.pipe(
        Layer.provide(
          TriageToolkit.toLayer({
            apply_label: ({ label }) => Effect.succeed({ applied: label }),
          }),
        ),
        Layer.provide(scriptedModel),
      );

      const alchemyState = alchemyFromDurableObjectState(ctx as any);
      const initProgram = DraculaAlchemy.durableObject(TriageAgent, triageLive).pipe(
        Effect.provideService(AlchemyDurableObjectState, alchemyState),
      );
      const handlers = await Effect.runPromise(Effect.flatten(initProgram));

      // Compile-time type assertions: Input & Output flow through Agent.Service -> DraculaAlchemy.durableObject
      expectTypeOf(handlers.submit).parameter(0).toMatchTypeOf<{
        readonly conversation: string;
        readonly key: string;
        readonly input: TriageInput;
      }>();

      const sub = await Effect.runPromise(
        handlers.submit({
          conversation: "c-triage",
          key: "k1",
          input: new TriageInput({ repo: "acme/app", issue: 42 }),
        }),
      );
      await Effect.runPromise(handlers.waitIdle());

      const paused = await Effect.runPromise(handlers.status(sub.id));
      expectTypeOf(paused.state.input).toEqualTypeOf<TriageInput>();
      const approvals = RunState.pendingApprovals(paused.state);

      // Typed ergonomic Resolution constructor
      await Effect.runPromise(handlers.resolve(sub.id, "lbl_1", Resolution.approve(true)));
      await Effect.runPromise(handlers.waitIdle());

      const finalStatus = await Effect.runPromise(handlers.status(sub.id));
      const outcome = await Effect.runPromise(handlers.outcome(sub.id));
      const history = await Effect.runPromise(handlers.history("c-triage"));

      expectTypeOf(outcome).toEqualTypeOf<RunOutcome<TriageOutput>>();
      expectTypeOf(history).toEqualTypeOf<readonly HistoryEntry<TriageInput>[]>();

      const decodedOut = Option.getOrUndefined(RunState.output(finalStatus.state));
      const firstInput =
        "Input" in history[0] ? history[0].Input["0"] : undefined;

      return {
        hasJsonSchemaFormat: capturedResponseFormat?.type === "json_schema",
        pendingCount: approvals.length,
        pendingTool: approvals[0]?.call.name,
        isInputClass: paused.state.input instanceof TriageInput,
        isHistoryInputClass: firstInput instanceof TriageInput,
        isOutputClass: decodedOut instanceof TriageOutput,
        outcomeTag: outcome._tag,
        severity: decodedOut?.severity,
        summary: decodedOut?.summary,
        approved: decodedOut?.approved,
      };
    });

    expect(result).toEqual({
      hasJsonSchemaFormat: true,
      pendingCount: 1,
      pendingTool: "apply_label",
      isInputClass: true,
      isHistoryInputClass: true,
      isOutputClass: true,
      outcomeTag: "Completed",
      severity: "high",
      summary: "Crash on startup in acme/app#42",
      approved: true,
    });
  });
});
