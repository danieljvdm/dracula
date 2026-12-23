// Lightweight Streamable HTTP MCP client for Cloudflare Workers / Durable Objects.
// Matches lokl-bot's remote MCP server integration (Figma, Sentry, custom admin MCPs)
// while keeping credentials strictly in Worker env (`MCP_SERVERS_JSON`), never in bindings.

export interface RemoteMcpServerConfig {
  id: string;
  url: string;
  bearer?: string;
  headers?: Record<string, string>;
  allow?: string[];
  requiresApproval?: boolean;
}

export interface DiscoveredMcpTool {
  serverId: string;
  remoteName: string;
  spec: Record<string, unknown>;
}

export function parseMcpServers(raw: string | undefined): RemoteMcpServerConfig[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is RemoteMcpServerConfig =>
        typeof s === "object" &&
        s !== null &&
        typeof s.id === "string" &&
        typeof s.url === "string" &&
        s.id.length > 0 &&
        s.url.startsWith("https://"),
    );
  } catch {
    return [];
  }
}

async function mcpRpc(
  server: RemoteMcpServerConfig,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(server.headers ?? {}),
  };
  if (server.bearer) {
    headers.authorization = `Bearer ${server.bearer}`;
  }
  const res = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`MCP ${server.id} HTTP ${res.status}`);
  }
  const ct = res.headers.get("content-type") ?? "";
  let payload: Record<string, unknown> | null = null;
  if (ct.includes("text/event-stream")) {
    const body = await res.text();
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if ("result" in msg || "error" in msg) payload = msg;
      } catch {}
    }
  } else {
    payload = (await res.json()) as Record<string, unknown>;
  }
  if (!payload) throw new Error(`MCP ${server.id} returned no JSON-RPC payload`);
  if (payload.error) {
    const errObj = payload.error as Record<string, unknown>;
    throw new Error(`MCP ${server.id} error: ${String(errObj.message ?? JSON.stringify(errObj))}`);
  }
  return (payload.result as Record<string, unknown> | undefined) ?? {};
}

export async function discoverMcpTools(
  servers: RemoteMcpServerConfig[],
  signal?: AbortSignal,
): Promise<DiscoveredMcpTool[]> {
  const out: DiscoveredMcpTool[] = [];
  for (const server of servers) {
    const result = await mcpRpc(server, "tools/list", {}, signal);
    const tools = Array.isArray(result.tools) ? (result.tools as Array<Record<string, unknown>>) : [];
    const allow = server.allow ? new Set(server.allow) : null;
    for (const tool of tools) {
      const remoteName = String(tool.name ?? "");
      if (!remoteName || (allow && !allow.has(remoteName))) continue;
      const localName = `mcp_${server.id}_${remoteName}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
      out.push({
        serverId: server.id,
        remoteName,
        spec: {
          name: localName,
          version: `mcp:${server.id}`,
          description: `[MCP ${server.id}] ${String(tool.description ?? remoteName)}`,
          input_schema:
            typeof tool.inputSchema === "object" && tool.inputSchema !== null
              ? tool.inputSchema
              : { type: "object", properties: {} },
          retry: "Never",
          execution: "Sequential",
          requires_approval: server.requiresApproval ?? true,
        },
      });
    }
  }
  return out;
}

export async function callMcpTool(
  server: RemoteMcpServerConfig,
  remoteName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ isError: boolean; value: unknown }> {
  const result = await mcpRpc(server, "tools/call", { name: remoteName, arguments: args }, signal);
  const isError = Boolean(result.isError);
  return { isError, value: result };
}
