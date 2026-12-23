// Streaming model fetch (OpenAI-compatible / OpenRouter / Workers AI) + deterministic test script hook.

export interface ScriptedStep {
  readonly kind?: "text" | "tools" | "hang" | "error";
  readonly text?: string;
  readonly reasoning?: string;
  readonly calls?: ReadonlyArray<{ id: string; name: string; arguments: Record<string, unknown> }>;
  readonly error?: string;
}

export interface ScriptState {
  readonly steps: ScriptedStep[];
  next: number;
}

export interface LiveStreamDelta {
  readonly kind: "text_delta" | "reasoning_delta";
  readonly text: string;
}

const dec = new TextDecoder();

function sseEvent(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function buildScriptedSse(step: ScriptedStep, wrapJsonValue = false): string {
  let sse = "";
  if (step.reasoning) {
    sse += sseEvent({ choices: [{ index: 0, delta: { reasoning: step.reasoning }, finish_reason: null }] });
  }
  if (step.kind === "tools" && step.calls?.length) {
    for (let i = 0; i < step.calls.length; i += 1) {
      const c = step.calls[i];
      sse += sseEvent({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: i,
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    }
    sse += sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
  } else {
    const text = step.text ?? "ok";
    const content = wrapJsonValue ? JSON.stringify({ value: text }) : text;
    sse += sseEvent({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
    sse += sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  }
  sse += sseEvent({ choices: [], usage: { prompt_tokens: 64, completion_tokens: 24 } });
  sse += "data: [DONE]\n\n";
  return sse;
}

export async function runModelFetch(
  req: { readonly url: string; readonly body: Uint8Array; readonly timeoutMs: number; readonly maxBytes: number },
  ctx: {
    readonly storage: DurableObjectStorage;
    readonly env: { readonly OPENAI_API_KEY?: string; readonly AI?: Ai };
    readonly signal?: AbortSignal;
    readonly onHang?: () => void;
    readonly onLiveDelta?: (delta: LiveStreamDelta) => void;
  },
): Promise<string> {
  // Deterministic test script hook (stored in DO KV so it survives evictions).
  const script = ctx.storage.kv.get<ScriptState>("dracula_test_script");
  if (script && script.next < script.steps.length) {
    const step = script.steps[script.next];
    script.next += 1;
    ctx.storage.kv.put("dracula_test_script", script);
    if (step.kind === "hang") {
      ctx.onHang?.();
      return await new Promise<string>((_resolve, reject) => {
        ctx.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (step.kind === "error") throw new Error(step.error ?? "scripted model error");
    if (step.reasoning) ctx.onLiveDelta?.({ kind: "reasoning_delta", text: step.reasoning });
    if (step.text) ctx.onLiveDelta?.({ kind: "text_delta", text: step.text });
    return buildScriptedSse(step);
  }

  // Workers AI fallback if no external API key is configured.
  if (req.url.startsWith("https://workers-ai.internal/")) {
    if (!ctx.env.AI) throw new Error("Workers AI binding missing and OPENAI_API_KEY unset");
    const parsed = JSON.parse(dec.decode(req.body)) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
      tools?: unknown[];
    };
    const res = (await ctx.env.AI.run(parsed.model as Parameters<Ai["run"]>[0], {
      messages: parsed.messages,
      ...(parsed.tools ? { tools: parsed.tools } : {}),
    } as Record<string, unknown>)) as {
      response?: string;
      tool_calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
    };
    if (res.tool_calls?.length) {
      return buildScriptedSse({
        kind: "tools",
        calls: res.tool_calls.map((c, idx) => ({
          id: `wai_${Date.now()}_${idx}`,
          name: c.name,
          arguments: c.arguments ?? {},
        })),
      });
    }
    const text = res.response ?? "";
    if (text) ctx.onLiveDelta?.({ kind: "text_delta", text });
    return buildScriptedSse({ kind: "text", text });
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ctx.env.OPENAI_API_KEY) {
    headers.authorization = `Bearer ${ctx.env.OPENAI_API_KEY}`;
  }

  const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([timeoutSignal, ctx.signal]) : timeoutSignal;

  const response = await fetch(req.url, {
    method: "POST",
    headers,
    body: req.body,
    signal,
  });
  if (!response.ok) {
    const errText = (await response.text()).slice(0, 400);
    throw new Error(`Model HTTP ${response.status}: ${errText}`);
  }

  if (!response.body) return await response.text();

  const reader = response.body.getReader();
  let full = "";
  let lineBuf = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = dec.decode(value, { stream: true });
    full += chunk;
    if (full.length > req.maxBytes) {
      await reader.cancel();
      throw new Error("model response exceeded byte cap");
    }
    lineBuf += chunk;
    let nl = lineBuf.indexOf("\n");
    while (nl >= 0) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line.startsWith("data:") && line !== "data: [DONE]") {
        try {
          const obj = JSON.parse(line.slice(5).trim()) as {
            choices?: Array<{ delta?: { content?: string; reasoning?: string; reasoning_content?: string } }>;
          };
          const delta = obj.choices?.[0]?.delta;
          const reasoning = delta?.reasoning ?? delta?.reasoning_content;
          if (reasoning) ctx.onLiveDelta?.({ kind: "reasoning_delta", text: reasoning });
          if (delta?.content) ctx.onLiveDelta?.({ kind: "text_delta", text: delta.content });
        } catch {}
      }
      nl = lineBuf.indexOf("\n");
    }
  }
  return full;
}
