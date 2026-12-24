import {
  DurableObjectState as AlchemyDurableObjectState,
  fromDurableObjectState as alchemyFromDurableObjectState,
} from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as AiTool from "effect/ai/Tool";
import * as AiToolkit from "effect/ai/Toolkit";
import { describe, expect, it } from "vitest";
import { Agent, Compaction, Model } from "../src/index.ts";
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

      // Run the exact two-stage Alchemy `Cloudflare.DurableObject` lifecycle:
      // 1) outer init resolves `Cloudflare.DurableObjectState`,
      // 2) inner per-instance Effect builds handlers & arms alarm.
      const alchemyState = alchemyFromDurableObjectState(ctx as any);
      const initProgram = DraculaAlchemy.durableObject(AlchemyEchoAgent, agentLive).pipe(
        Effect.provideService(AlchemyDurableObjectState, alchemyState),
      );
      const instanceHandlers = await Effect.runPromise(
        Effect.flatten(initProgram),
      );

      const sub = await Effect.runPromise(
        instanceHandlers.submit({ conversation: "c-alch", key: "k1", input: "say alchemy-v2" }),
      );
      await Effect.runPromise(instanceHandlers.waitIdle());
      const st = await Effect.runPromise(instanceHandlers.status(sub.id));
      const hist = await Effect.runPromise(instanceHandlers.history("c-alch"));
      return { state: st.state, historyJson: JSON.stringify(hist) };
    });

    const phase = result.state.phase as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
    expect(phase?.Settled?.["0"]?.Completed?.["0"]).toBe("alchemy-ok");
    expect(result.historyJson).toContain("echo:alchemy-v2");
  });
});
