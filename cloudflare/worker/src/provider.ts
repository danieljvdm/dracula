// Model provider bridge for Dracula ConversationDO.
// Keeps all credentials in Worker env (never in Blood Wasm or Agent bindings).
// Streams live SSE text & reasoning deltas over DO WebSockets as tokens arrive,
// while buffering the exact wire bytes for Blood's authoritative `agent.openai.stream`.

export type ScriptedStep =
  | { type: "final"; value: unknown; raw?: boolean; reasoning?: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown; reasoning?: string }
  | { type: "hang" };

export interface ScriptState {
  steps: ScriptedStep[];
  next: number;
}

export interface LiveStreamDelta {
  kind: "text_delta" | "reasoning_delta";
  text: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeChatSse(step: Exclude<ScriptedStep, { type: "hang" }>): string {
  const frames: string[] = [];
  if (step.reasoning) {
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { reasoning: step.reasoning }, finish_reason: null }],
      })}\n\n`,
    );
  }
  if (step.type === "final") {
    const content = step.raw ? String(step.value) : JSON.stringify({ value: step.value });
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
    );
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
  } else {
    frames.push(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: step.id,
                  type: "function",
                  function: {
                    name: step.name,
                    arguments: JSON.stringify(step.arguments),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      })}\n\n`,
    );
  }
  frames.push(
    `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

function workersAiResultToChatSse(result: Record<string, unknown>): string {
  const frames: string[] = [];
  const usageRaw = (result.usage as Record<string, unknown> | undefined) ?? {};
  const promptTokens = Number(usageRaw.prompt_tokens ?? 100);
  const completionTokens = Number(usageRaw.completion_tokens ?? 40);

  const choices = Array.isArray(result.choices) ? (result.choices as Array<Record<string, unknown>>) : null;
  const firstMsg = (choices?.[0]?.message as Record<string, unknown> | undefined) ?? null;

  const rawToolCalls =
    (firstMsg && Array.isArray(firstMsg.tool_calls) ? firstMsg.tool_calls : null) ??
    (Array.isArray(result.tool_calls) ? result.tool_calls : null);

  if (rawToolCalls && rawToolCalls.length > 0) {
    const mapped = rawToolCalls.map((tc: Record<string, unknown>, idx: number) => {
      const fn = (tc.function as Record<string, unknown> | undefined) ?? tc;
      const name = String(fn.name ?? tc.name ?? "");
      const rawArgs = fn.arguments ?? tc.arguments ?? {};
      const argStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
      const id = String(tc.id ?? `call_${crypto.randomUUID().slice(0, 8)}_${idx}`);
      return {
        index: idx,
        id,
        type: "function",
        function: { name, arguments: argStr },
      };
    });
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: mapped }, finish_reason: null }],
      })}\n\n`,
    );
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      })}\n\n`,
    );
  } else {
    const content =
      typeof firstMsg?.content === "string"
        ? firstMsg.content
        : typeof result.response === "string"
          ? result.response
          : JSON.stringify(result.response ?? "");
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
    );
    frames.push(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    );
  }

  frames.push(
    `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: Number.isFinite(promptTokens) ? promptTokens : 100,
        completion_tokens: Number.isFinite(completionTokens) ? completionTokens : 40,
      },
    })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

function normalizeWorkersAiMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const toolNames = new Map<string, string>();
  return messages.map((m) => {
    const copy: Record<string, unknown> = { ...m };
    if (copy.content === null || copy.content === undefined) {
      copy.content = "";
    }
    if (Array.isArray(copy.tool_calls)) {
      for (const tc of copy.tool_calls as Array<Record<string, unknown>>) {
        const id = typeof tc.id === "string" ? tc.id : null;
        const fn = tc.function as Record<string, unknown> | undefined;
        const name = typeof fn?.name === "string" ? fn.name : null;
        if (id && name) toolNames.set(id, name);
      }
    }
    if (copy.role === "tool" && typeof copy.tool_call_id === "string" && !copy.name) {
      const name = toolNames.get(copy.tool_call_id);
      if (name) copy.name = name;
    }
    return copy;
  });
}

function emitLiveSseLine(line: string, onDelta?: (delta: LiveStreamDelta) => void): void {
  if (!onDelta) return;
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return;
  try {
    const parsed = JSON.parse(payload) as {
      choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
    };
    const delta = parsed.choices?.[0]?.delta;
    if (!delta) return;
    const reasoning =
      typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
        ? delta.reasoning_content
        : typeof delta.reasoning === "string" && delta.reasoning.length > 0
          ? delta.reasoning
          : "";
    if (reasoning) {
      onDelta({ kind: "reasoning_delta", text: reasoning });
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      onDelta({ kind: "text_delta", text: delta.content });
    }
  } catch {}
}

export interface ModelFetchContext {
  storage: DurableObjectStorage;
  env: {
    AI?: Ai;
    OPENAI_API_KEY?: string;
  };
  signal?: AbortSignal;
  onHang: () => void;
  onLiveDelta?: (delta: LiveStreamDelta) => void;
}

export async function runModelFetch(
  req: { url: string; body: Uint8Array; timeoutMs: number; maxBytes: number },
  ctx: ModelFetchContext,
): Promise<string | Uint8Array> {
  // 1. Scripted test mode (durable across evictions in DO KV).
  const script = ctx.storage.kv.get<ScriptState>("dracula_test_script");
  if (script) {
    const step = script.steps[script.next];
    script.next += 1;
    ctx.storage.kv.put("dracula_test_script", script);
    if (!step) throw new Error("dracula test script exhausted");
    if (step.type === "hang") {
      ctx.onHang();
      return new Promise<string>((_resolve, reject) => {
        if (ctx.signal) {
          if (ctx.signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }
      });
    }
    if (step.reasoning) ctx.onLiveDelta?.({ kind: "reasoning_delta", text: step.reasoning });
    if (step.type === "final") {
      ctx.onLiveDelta?.({ kind: "text_delta", text: String(step.value) });
    }
    return encodeChatSse(step);
  }

  // 2. Built-in Cloudflare Workers AI binding when route targets `https://workers-ai.internal/v1`
  //    or when no external OPENAI_API_KEY is configured and env.AI is bound.
  if (ctx.env.AI && (req.url.startsWith("https://workers-ai.internal/") || !ctx.env.OPENAI_API_KEY)) {
    const parsed = JSON.parse(dec.decode(req.body)) as {
      model: string;
      messages: Array<Record<string, unknown>>;
      tools?: Array<Record<string, unknown>>;
      max_tokens?: number;
      temperature?: number;
    };
    const aiInput: Record<string, unknown> = {
      messages: normalizeWorkersAiMessages(parsed.messages),
      max_tokens: Math.min(parsed.max_tokens ?? 1024, 2048),
    };
    if (parsed.tools && parsed.tools.length > 0) aiInput.tools = parsed.tools;
    if (typeof parsed.temperature === "number") aiInput.temperature = parsed.temperature;
    const result = (await ctx.env.AI.run(parsed.model as keyof AiModels, aiInput)) as Record<
      string,
      unknown
    >;
    return workersAiResultToChatSse(result);
  }

  // 3. External OpenAI-compatible HTTP endpoint with live SSE streaming + abort support.
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ctx.env.OPENAI_API_KEY) {
    headers.authorization = `Bearer ${ctx.env.OPENAI_API_KEY}`;
  }
  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([timeoutSignal, ctx.signal]) : timeoutSignal;

  const res = await fetch(req.url, {
    method: "POST",
    headers,
    body: req.body,
    signal,
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`provider HTTP ${res.status}: ${bodyText.slice(0, 240)}`);
  }

  if (!res.body) {
    return new Uint8Array(await res.arrayBuffer());
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let lineBuf = "";
  const streamDec = new TextDecoder();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > req.maxBytes) {
        await reader.cancel();
        throw new Error("model response exceeded wire cap");
      }
      chunks.push(value);

      if (ctx.onLiveDelta) {
        lineBuf += streamDec.decode(value, { stream: true });
        let nl: number;
        while ((nl = lineBuf.indexOf("\n")) !== -1) {
          emitLiveSseLine(lineBuf.slice(0, nl), ctx.onLiveDelta);
          lineBuf = lineBuf.slice(nl + 1);
        }
      }
    }
    if (ctx.onLiveDelta && lineBuf.length > 0) {
      emitLiveSseLine(lineBuf, ctx.onLiveDelta);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export { enc };
