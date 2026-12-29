// Standalone Cloudflare Durable Object benchmark worker for @earendil-works/pi-durable (1.11.0).
import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { int, obj } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import {
  fingerprint,
  next,
  payload,
  plannedTools,
  type Message,
  type Turn,
} from "../../src/plan";
import {
  serve,
  tables,
  type BenchEnv,
  type BenchSeedResult,
  type BenchStatsResult,
  type BenchTurnResult,
  type BenchWakeResult,
} from "../../src/serve";

interface PiContentBlock {
  type?: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface PiMessage {
  role?: string;
  content?: string | readonly PiContentBlock[];
}

function extractText(content: PiMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") {
      out += part.text;
    }
  }
  return out;
}

function extractSeenFromPi(rawMessages: readonly PiMessage[]): Message[] {
  const out: Message[] = [];
  for (const msg of rawMessages) {
    if (msg.role === "system" || msg.role === "developer") continue;
    if (msg.role === "user") {
      out.push({
        role: "user",
        text: extractText(msg.content),
      });
    } else if (msg.role === "assistant") {
      const text = extractText(msg.content);
      const calls: number[] = [];
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && part.type === "toolCall") {
            calls.push(Number(part.arguments?.n));
          }
        }
      }
      if (calls.length > 0) {
        out.push({ role: "assistant", text, calls });
      } else {
        out.push({ role: "assistant", text });
      }
    } else if (msg.role === "toolResult" || msg.role === "tool") {
      out.push({
        role: "tool",
        text: extractText(msg.content),
      });
    }
  }
  return out;
}

export class PiBenchDO extends DurableObject<BenchEnv> {
  // Kept per-DO-instance (never module-global) so concurrent DO instances in the
  // same isolate never cross-talk on faux responses or transcript fingerprints.
  #faux!: ReturnType<typeof fauxProvider>;
  #harness!: Harness;
  #root!: Awaited<ReturnType<Harness["root"]>>;
  #seen: Message[] = [];

  constructor(ctx: DurableObjectState, env: BenchEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const context = BACKGROUND_CONTEXT;
      const faux = fauxProvider({
        models: [{ id: "scripted-1", contextWindow: 1e9 }],
        tokenSize: { min: 1e9, max: 1e9 },
      });
      const models = createModels();
      models.setProvider(faux.provider);

      const lookup = defineTool({
        name: "lookup",
        description: "Look up record n",
        parameters: obj({
          n: int({ minimum: 1 }),
        }),
        replay: "safe",
        execute: async ({ n }) => ({
          output: [{ type: "text", text: payload(n) }],
        }),
      });

      const registry = createRegistry();
      registry.install(defineExtension({ name: "bench", tools: [lookup] }));

      const storage = await openDurableObjectSqliteStorage(this.ctx.storage);
      const harness = await Harness.open(
        storage,
        {
          models,
          registry,
          settings: { compaction: { enabled: false } },
        },
        context,
      );

      const model = faux.getModel();
      const root = await harness.root(context, {
        agent: {
          model: {
            provider: model.provider,
            modelId: model.id,
          },
        },
      });

      this.#faux = faux;
      this.#harness = harness;
      this.#root = root;
    });
  }

  async wake(): Promise<BenchWakeResult> {
    const t0 = performance.now();
    // Constructor blockConcurrencyWhile has already opened storage + Harness + root.
    void this.#harness;
    return { ok: true, durationMs: performance.now() - t0 };
  }

  async turn(t: Turn): Promise<BenchTurnResult> {
    const t0 = performance.now();
    const planned = plannedTools(t.text);
    let lastAnswer = "";

    const respond = (ctx: { messages?: readonly PiMessage[] }) => {
      const seen = extractSeenFromPi(ctx.messages ?? []);
      this.#seen = seen;
      const step = next(seen);
      if ("call" in step) {
        return fauxAssistantMessage([fauxToolCall("lookup", { n: step.call })], {
          stopReason: "toolUse",
        });
      }
      lastAnswer = step.answer;
      return fauxAssistantMessage([fauxText(step.answer)], { stopReason: "stop" });
    };

    // Queue exact steps needed for this turn (planned tool calls + final answer).
    this.#faux.setResponses(Array.from({ length: planned + 1 }, () => respond));

    const submission = await this.#root.submit(
      {
        type: "input",
        content: t.text,
        requestId: t.id,
      },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    if (settled.status !== "done") {
      throw new Error(`Pi turn ${t.id} did not settle done: ${JSON.stringify(settled)}`);
    }

    const durationMs = performance.now() - t0;
    return {
      id: t.id,
      answer: lastAnswer,
      fingerprint: await fingerprint(this.#seen),
      durationMs,
    };
  }

  async seed(turns: Turn[]): Promise<BenchSeedResult> {
    const t0 = performance.now();
    for (const t of turns) {
      await this.turn(t);
    }
    const durationMs = performance.now() - t0;
    return {
      turns: turns.length,
      fingerprint: await fingerprint(this.#seen),
      durationMs,
    };
  }

  async stats(): Promise<BenchStatsResult> {
    return {
      bytes: this.ctx.storage.sql.databaseSize,
      tables: tables(this.ctx.storage.sql),
    };
  }
}

export default serve("pi");
