// Shared deterministic workload and transcript fingerprinting for the
// matched Dracula vs. @earendil-works/pi-durable Cloudflare DO benchmark.

export const CYCLE = [1, 1, 0] as const;
export const MEASURED_TOOLS = 8;

export interface Turn {
  id: string;
  text: string;
}

export interface Message {
  role: "user" | "assistant" | "tool";
  text: string;
  calls?: readonly number[];
}

export type Step = { call: number } | { answer: string };

export function turn(id: string, tools: number): Turn {
  return { id, text: `turn ${id} tools=${tools}` };
}

export function history(from: number, to: number): Turn[] {
  const turns: Turn[] = [];
  for (let i = from; i < to; i++) {
    const idx = ((i % CYCLE.length) + CYCLE.length) % CYCLE.length;
    turns.push(turn(`h-${i}`, CYCLE[idx]!));
  }
  return turns;
}

export function plannedTools(text: string): number {
  const match = /\btools=(\d+)\b/.exec(text);
  return match ? Number(match[1]) : 0;
}

export function payload(n: number): string {
  const size = n % 97 === 0 ? 8192 : 256;
  const prefix = `record ${n}: `;
  if (prefix.length >= size) return prefix.slice(0, size);
  return prefix + "x".repeat(size - prefix.length);
}

export function next(context: readonly Message[]): Step {
  let lastUserIndex = -1;
  let total = 0;
  for (let i = 0; i < context.length; i++) {
    const m = context[i]!;
    if (m.role === "user") lastUserIndex = i;
    else if (m.role === "tool") total++;
  }
  const planned = lastUserIndex >= 0 ? plannedTools(context[lastUserIndex]!.text) : 0;
  let done = 0;
  for (let i = lastUserIndex + 1; i < context.length; i++) {
    if (context[i]!.role === "tool") done++;
  }
  if (done < planned) {
    return { call: total + 1 };
  }
  return { answer: `done after ${done} lookups` };
}

const enc = new TextEncoder();

export async function fingerprint(context: readonly Message[]): Promise<string> {
  const canonical = JSON.stringify(
    context.map((m) => [m.role, m.text, m.calls ?? []]),
  );
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(canonical));
  const bytes = new Uint8Array(digest).subarray(0, 8);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}
