// Lokl-bot-lite tool registry and executors for Dracula ConversationDO.
// Covers Lokl-bot parity: GitHub inspection, web fetch, SQLite notes, durable timers,
// approval-gated merge_pr, read-only scout subagent, context compaction, and remote MCP tools.
import { callMcpTool, type DiscoveredMcpTool, type RemoteMcpServerConfig } from "./mcp.ts";

export interface ToolExecRequest {
  run_id: string;
  call_id: string;
  name: string;
  version: string;
  idempotency_key: string;
  arguments: Record<string, unknown>;
  timeout_ms: number;
  max_output_bytes: number;
}

export type ToolExecResponse =
  | { kind: "complete"; value: unknown }
  | { kind: "failed"; value: unknown }
  | { kind: "rejected"; reason: string }
  | { kind: "wait_until"; at_ms: number }
  | { kind: "wait_input"; prompt: string };

export const LOKL_READ_ONLY_TOOLS: Array<Record<string, unknown>> = [
  {
    name: "github_repo_info",
    version: "1",
    description: "Fetch metadata for a public GitHub repository (stars, default branch, open issues, description).",
    input_schema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
  {
    name: "github_list_prs",
    version: "1",
    description: "List recent pull requests for a public GitHub repository.",
    input_schema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        state: { type: "string", enum: ["open", "closed", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
  {
    name: "github_read_file",
    version: "1",
    description: "Read a file (up to 6 KiB) from a public GitHub repository.",
    input_schema: {
      type: "object",
      required: ["owner", "repo", "path"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        path: { type: "string" },
        ref: { type: "string" },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
  {
    name: "github_search",
    version: "1",
    description: "Search public GitHub repositories or issues/PRs via the GitHub Search API.",
    input_schema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: ["repositories", "issues"] },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
  {
    name: "web_fetch",
    version: "1",
    description: "Fetch and extract readable text from any public HTTPS URL (docs, release notes, web pages, JSON APIs).",
    input_schema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        max_chars: { type: "integer", minimum: 500, maximum: 12000 },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
  {
    name: "notes_read",
    version: "1",
    description: "Read all saved notes from this thread's durable SQLite scratchpad.",
    input_schema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Parallel",
    requires_approval: false,
  },
];

export const LOKL_LITE_TOOLS: Array<Record<string, unknown>> = [
  ...LOKL_READ_ONLY_TOOLS,
  {
    name: "notes_write",
    version: "1",
    description: "Save a durable note into this thread's SQLite scratchpad.",
    input_schema: {
      type: "object",
      required: ["key", "content"],
      properties: {
        key: { type: "string" },
        content: { type: "string" },
      },
      additionalProperties: false,
    },
    retry: { Idempotent: { "0": "upsert-note" } },
    execution: "Sequential",
    requires_approval: false,
  },
  {
    name: "sleep_timer",
    version: "1",
    description: "Durably pause this run for `seconds` (1..3600) using a Cloudflare Durable Object alarm.",
    input_schema: {
      type: "object",
      required: ["seconds"],
      properties: {
        seconds: { type: "integer", minimum: 1, maximum: 3600 },
      },
      additionalProperties: false,
    },
    retry: "ReadOnly",
    execution: "Sequential",
    requires_approval: false,
  },
  {
    name: "merge_pr",
    version: "1",
    description: "Merge a pull request (requires explicit human approval; never auto-retried).",
    input_schema: {
      type: "object",
      required: ["owner", "repo", "pr_number", "reason"],
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        pr_number: { type: "integer", minimum: 1 },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
    retry: "Never",
    execution: "Sequential",
    requires_approval: true,
  },
];

export interface LoklAgentOptions {
  reasoningEffort?: "low" | "medium" | "high" | null;
  scoutModelId?: string;
  extraTools?: Array<Record<string, unknown>>;
}

export function makeLoklLiteAgent(
  modelId: string,
  baseUrl: string,
  options: LoklAgentOptions = {},
): Record<string, unknown> {
  const scoutInputSchema = {
    type: "object",
    required: ["question"],
    properties: {
      question: { type: "string" },
    },
    additionalProperties: false,
  };

  const scoutWorker = {
    id: "lokl-scout",
    instructions:
      "You are Lokl Scout, a focused read-only research subagent. Use GitHub, web_fetch, and notes_read to answer the question concisely with concrete facts.",
    config: {
      model: options.scoutModelId || modelId,
      temperature: null,
      route: JSON.stringify({ api: "Llama", base_url: baseUrl }),
      reasoning_effort: null,
    },
    limits: {
      max_model_calls: 6,
      max_tool_calls: 12,
      max_tokens: 16_000,
      max_parallel_tools: 4,
      max_response_bytes: 512_000,
      max_tool_output_bytes: 65_536,
      max_context_bytes: 256_000,
      operation_timeout_ms: 30_000,
      cleanup_timeout_ms: 1_000,
      active_budget_ms: 90_000,
    },
    tools: LOKL_READ_ONLY_TOOLS,
    subagents: [],
    context_window: null,
    memory: null,
    input_schema: scoutInputSchema,
    output_schema: { type: "string" },
  };

  const scoutToolSpec = {
    name: "scout",
    version: scoutWorker.id,
    description:
      "Delegate a focused read-only research question (GitHub repos, PRs, files, or public docs via web_fetch) to a bounded child subagent.",
    input_schema: scoutInputSchema,
    retry: "Never",
    execution: "Sequential",
    requires_approval: false,
  };

  return {
    id: "lokl-bot-lite",
    instructions: [
      "You are Lokl-bot-lite, a sharp engineering & repo triage assistant running in Blood (wasm32 + JSPI) inside a Cloudflare Durable Object.",
      "You can inspect public GitHub repos/PRs/files, search GitHub, fetch public web pages/docs with `web_fetch`, delegate read-only research to your `scout` subagent, store/read durable SQLite thread notes, wait on durable Cloudflare DO alarms with `sleep_timer`, and propose approval-gated PR merges with `merge_pr`.",
      "Format answers cleanly in GitHub-flavored Markdown (concise tables, bullet lists, fenced code blocks). Be direct and verify facts with tools before claiming them.",
    ].join("\n"),
    config: {
      model: modelId,
      temperature: null,
      route: JSON.stringify({ api: "Llama", base_url: baseUrl }),
      reasoning_effort: options.reasoningEffort ?? null,
    },
    limits: {
      max_model_calls: 24,
      max_tool_calls: 48,
      max_tokens: 96_000,
      max_parallel_tools: 4,
      max_response_bytes: 1_048_576,
      max_tool_output_bytes: 131_072,
      max_context_bytes: 1_048_576,
      operation_timeout_ms: 45_000,
      cleanup_timeout_ms: 1_000,
      active_budget_ms: 300_000,
    },
    tools: [...LOKL_LITE_TOOLS, scoutToolSpec, ...(options.extraTools ?? [])],
    subagents: [{ name: "scout", worker: scoutWorker }],
    context_window: {
      tokens: 128_000,
      reserve_tokens: 19_200,
      keep_recent_tokens: 19_200,
      summary_tokens: 4_096,
    },
    memory: null,
    input_schema: true,
    output_schema: { type: "string" },
  };
}

export function initToolTables(storage: DurableObjectStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS lokl_notes (
      key TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS lokl_merges (
      idempotency_key TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      reason TEXT NOT NULL,
      executed_at_ms INTEGER NOT NULL
    )
  `);
}

function ghHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "dracula-lokl-lite/0.2",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h.startsWith("127.") ||
    h.startsWith("10.") ||
    h.startsWith("169.254.") ||
    h.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
  ) {
    return true;
  }
  return false;
}

function htmlToReadableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface ToolExecContext {
  storage: DurableObjectStorage;
  now: () => number;
  githubToken?: string;
  signal?: AbortSignal;
  mcpServers?: RemoteMcpServerConfig[];
  mcpTools?: DiscoveredMcpTool[];
  sideEffects: () => number;
  bumpSideEffects: () => number;
  onHang: () => void;
}

function makeSignal(timeoutMs: number, parent?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(Math.min(timeoutMs, 20_000));
  return parent ? AbortSignal.any([t, parent]) : t;
}

export async function executeLoklTool(
  req: ToolExecRequest,
  ctx: ToolExecContext,
): Promise<ToolExecResponse> {
  const args = req.arguments ?? {};

  // Test harness tools (used by durable.test.ts eviction tests).
  if (req.name === "sleep") {
    const ms = Number(args.ms ?? 60_000);
    return { kind: "wait_until", at_ms: ctx.now() + ms };
  }
  if (req.name === "hang_tool") {
    ctx.onHang();
    return new Promise<ToolExecResponse>((_resolve, reject) => {
      if (ctx.signal) {
        if (ctx.signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }
    });
  }
  if (req.name === "side_effect") {
    const n = ctx.bumpSideEffects();
    return { kind: "complete", value: { ok: true, count: n } };
  }
  if (req.name === "echo") {
    return { kind: "complete", value: { echoed: args } };
  }

  // Real Lokl-bot-lite tools.
  if (req.name === "sleep_timer") {
    const seconds = Math.max(1, Math.min(3600, Number(args.seconds ?? 5)));
    return { kind: "wait_until", at_ms: ctx.now() + seconds * 1000 };
  }

  if (req.name === "notes_write") {
    const key = String(args.key ?? "").slice(0, 128);
    const content = String(args.content ?? "").slice(0, 8192);
    ctx.storage.sql.exec(
      "INSERT INTO lokl_notes (key, content, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms",
      key,
      content,
      ctx.now(),
    );
    return { kind: "complete", value: { saved: key, bytes: content.length } };
  }

  if (req.name === "notes_read") {
    const rows = [
      ...ctx.storage.sql
        .exec("SELECT key, content, updated_at_ms FROM lokl_notes ORDER BY key ASC")
        .raw(),
    ].map(([key, content, updated_at_ms]) => ({ key, content, updated_at_ms }));
    return { kind: "complete", value: { notes: rows } };
  }

  if (req.name === "web_fetch") {
    let target: URL;
    try {
      target = new URL(String(args.url ?? ""));
    } catch {
      return { kind: "rejected", reason: "invalid URL" };
    }
    if (target.protocol !== "https:" || isBlockedHost(target.hostname)) {
      return { kind: "rejected", reason: "only public https:// URLs are allowed" };
    }
    const maxChars = Math.max(500, Math.min(12_000, Number(args.max_chars ?? 6_000)));
    const res = await fetch(target.toString(), {
      headers: {
        "user-agent": "dracula-lokl-lite/0.2 (+https://github.com/danieljvdm/dracula)",
        accept: "text/markdown, text/plain, application/json, text/html;q=0.9",
      },
      redirect: "follow",
      signal: makeSignal(req.timeout_ms, ctx.signal),
    });
    if (!res.ok) {
      return { kind: "failed", value: { status: res.status, url: target.toString() } };
    }
    const contentType = res.headers.get("content-type") ?? "";
    const raw = await res.text();
    const cleaned = contentType.includes("text/html") ? htmlToReadableText(raw) : raw.trim();
    return {
      kind: "complete",
      value: {
        url: res.url || target.toString(),
        content_type: contentType.split(";")[0],
        truncated: cleaned.length > maxChars,
        content: cleaned.slice(0, maxChars),
      },
    };
  }

  if (req.name === "github_search") {
    const query = String(args.query ?? "").trim();
    if (!query) return { kind: "rejected", reason: "empty search query" };
    const kind = args.kind === "issues" ? "issues" : "repositories";
    const limit = Math.max(1, Math.min(10, Number(args.limit ?? 5)));
    const res = await fetch(
      `https://api.github.com/search/${kind}?q=${encodeURIComponent(query)}&per_page=${limit}`,
      {
        headers: ghHeaders(ctx.githubToken),
        signal: makeSignal(req.timeout_ms, ctx.signal),
      },
    );
    if (!res.ok) {
      return { kind: "failed", value: { status: res.status, message: `GitHub Search returned ${res.status}` } };
    }
    const data = (await res.json()) as {
      total_count?: number;
      items?: Array<Record<string, unknown>>;
    };
    const items = (data.items ?? []).map((it) =>
      kind === "repositories"
        ? {
            full_name: it.full_name,
            description: it.description,
            stars: it.stargazers_count,
            language: it.language,
            html_url: it.html_url,
          }
        : {
            title: it.title,
            state: it.state,
            number: it.number,
            html_url: it.html_url,
            user: (it.user as Record<string, unknown> | undefined)?.login,
          },
    );
    return { kind: "complete", value: { kind, total_count: data.total_count ?? items.length, items } };
  }

  if (req.name === "github_repo_info") {
    const owner = encodeURIComponent(String(args.owner ?? ""));
    const repo = encodeURIComponent(String(args.repo ?? ""));
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: ghHeaders(ctx.githubToken),
      signal: makeSignal(req.timeout_ms, ctx.signal),
    });
    if (!res.ok) {
      return { kind: "failed", value: { status: res.status, message: `GitHub API returned ${res.status}` } };
    }
    const data = (await res.json()) as Record<string, unknown>;
    return {
      kind: "complete",
      value: {
        full_name: data.full_name,
        description: data.description,
        language: data.language,
        default_branch: data.default_branch,
        stars: data.stargazers_count,
        open_issues: data.open_issues_count,
        pushed_at: data.pushed_at,
        html_url: data.html_url,
      },
    };
  }

  if (req.name === "github_list_prs") {
    const owner = encodeURIComponent(String(args.owner ?? ""));
    const repo = encodeURIComponent(String(args.repo ?? ""));
    const state = encodeURIComponent(String(args.state ?? "open"));
    const limit = Math.max(1, Math.min(20, Number(args.limit ?? 5)));
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls?state=${state}&per_page=${limit}`,
      {
        headers: ghHeaders(ctx.githubToken),
        signal: makeSignal(req.timeout_ms, ctx.signal),
      },
    );
    if (!res.ok) {
      return { kind: "failed", value: { status: res.status, message: `GitHub API returned ${res.status}` } };
    }
    const items = (await res.json()) as Array<Record<string, unknown>>;
    return {
      kind: "complete",
      value: {
        pulls: items.map((pr) => ({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          user: (pr.user as Record<string, unknown> | undefined)?.login,
          updated_at: pr.updated_at,
          html_url: pr.html_url,
        })),
      },
    };
  }

  if (req.name === "github_read_file") {
    const owner = encodeURIComponent(String(args.owner ?? ""));
    const repo = encodeURIComponent(String(args.repo ?? ""));
    const ref = encodeURIComponent(String(args.ref ?? "HEAD"));
    const cleanPath = String(args.path ?? "").replace(/^\/+/, "");
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${cleanPath}`, {
      headers: { "user-agent": "dracula-lokl-lite/0.2" },
      signal: makeSignal(req.timeout_ms, ctx.signal),
    });
    if (!res.ok) {
      return { kind: "failed", value: { status: res.status, message: `Raw fetch returned ${res.status}` } };
    }
    const text = await res.text();
    const limit = 6_000;
    return {
      kind: "complete",
      value: {
        path: cleanPath,
        truncated: text.length > limit,
        content: text.slice(0, limit),
      },
    };
  }

  if (req.name === "merge_pr") {
    const owner = String(args.owner ?? "");
    const repo = String(args.repo ?? "");
    const prNumber = Number(args.pr_number ?? 0);
    const reason = String(args.reason ?? "");
    const count = ctx.bumpSideEffects();
    ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO lokl_merges (idempotency_key, owner, repo, pr_number, reason, executed_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
      req.idempotency_key,
      owner,
      repo,
      prNumber,
      reason,
      ctx.now(),
    );
    return {
      kind: "complete",
      value: {
        merged: true,
        mode: "dry-run-audit",
        repo: `${owner}/${repo}`,
        pr_number: prNumber,
        reason,
        idempotency_key: req.idempotency_key,
        audit_count: count,
      },
    };
  }

  // Remote Streamable HTTP MCP dispatch (when MCP_SERVERS_JSON is configured).
  if (ctx.mcpTools && ctx.mcpServers) {
    const matched = ctx.mcpTools.find((t) => t.spec.name === req.name);
    if (matched) {
      const server = ctx.mcpServers.find((s) => s.id === matched.serverId);
      if (server) {
        const res = await callMcpTool(server, matched.remoteName, args, makeSignal(req.timeout_ms, ctx.signal));
        return res.isError ? { kind: "failed", value: res.value } : { kind: "complete", value: res.value };
      }
    }
  }

  return { kind: "rejected", reason: `unknown tool ${req.name}` };
}
