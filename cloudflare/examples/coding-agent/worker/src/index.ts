// Cloudflare Worker + Durable Object entry for the Blood/Wasm Coding Agent.
// All agent orchestration, virtual Git workspace, coding tools, unified diffs,
// and GFM Markdown rendering run inside Blood (`coding_agent.wasm`).
import {
  DraculaDO,
  getDraculaRuntimeStats,
  type DraculaHttpGetRequest,
} from "../../../../sdk/src/durable-object.ts";
import codingAgentWasm from "./coding_agent.wasm";
import { fetchPublicGitHub } from "./github.ts";
import { RouterDO } from "./router-do.ts";
import { UI_HTML } from "./ui.ts";

export { RouterDO };

const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export interface CodingAgentEnv {
  readonly AGENTS: DurableObjectNamespace<CodingAgentDO>;
  readonly ROUTER: DurableObjectNamespace<RouterDO>;
  readonly AI?: Ai;
  readonly MODEL_ID?: string;
  readonly SCOUT_MODEL_ID?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_BASE_URL?: string;
  readonly GITHUB_TOKEN?: string;
}

export class CodingAgentDO extends DraculaDO<CodingAgentEnv> {
  protected override wasm() {
    return codingAgentWasm;
  }

  protected override wasmConfig(options?: Record<string, unknown>) {
    const external = Boolean(this.env.OPENAI_API_KEY);
    const model = this.env.MODEL_ID || (external ? DEFAULT_MODEL : DEFAULT_WORKERS_AI_MODEL);
    const baseUrl = external
      ? this.env.OPENAI_BASE_URL || "https://openrouter.ai/api/v1"
      : "https://workers-ai.internal/v1";
    return {
      model,
      scout_model: this.env.SCOUT_MODEL_ID || model,
      route: JSON.stringify({ api: "Llama", base_url: baseUrl }),
      reasoning_effort: (options?.reasoningEffort as string | null | undefined) ?? null,
    };
  }

  protected override httpGet = (req: DraculaHttpGetRequest) =>
    fetchPublicGitHub(req, this.env.GITHUB_TOKEN);

  async checkout(params: { repo: string; git_ref?: string; path_prefix?: string; preload_files?: number }) {
    const res = await this.callWasm("checkout", {
      repo: params.repo,
      git_ref: params.git_ref ?? "",
      path_prefix: params.path_prefix ?? "",
      preload_files: params.preload_files ?? 12,
    });
    this.broadcast("workspace", { kind: "workspace_updated" });
    return res;
  }

  readFile(path: string) {
    return this.callWasm("read_file", { path });
  }

  async revertFile(path: string) {
    const res = await this.callWasm("revert_file", { path });
    this.broadcast("workspace", { kind: "workspace_updated" });
    return res;
  }

  async threadView(conversation: string) {
    const [view, wake, wasmPool] = await Promise.all([
      this.callWasm<Record<string, unknown>>("thread_view", { conversation }),
      this.wake(),
      this.wasmStats(),
    ]);
    return { ...view, wake, storage: this.stats(), wasmPool };
  }
}

async function handleThreadRoute(
  request: Request,
  env: CodingAgentEnv,
  url: URL,
  threadId: string,
  rest: readonly string[],
): Promise<Response | null> {
  const stub = env.AGENTS.get(env.AGENTS.idFromName(threadId));
  const router = env.ROUTER.get(env.ROUTER.idFromName("global"));
  const [action, runId, runAction] = rest;

  if (action === "live") return stub.fetch(request);
  if (request.method === "GET" && action === "view") return Response.json(await stub.threadView(threadId));
  if (request.method === "GET" && action === "file") {
    return Response.json(await stub.readFile(url.searchParams.get("path") ?? ""));
  }

  if (request.method === "POST" && action === "checkout") {
    const body = (await request.json()) as {
      repo: string;
      git_ref?: string;
      path_prefix?: string;
      preload_files?: number;
    };
    const summary = (await stub.checkout(body)) as { repo?: string };
    await router.record({ id: threadId, repo: summary.repo ?? body.repo, status: "ready" });
    return Response.json({ summary, view: await stub.threadView(threadId) });
  }

  if (request.method === "POST" && action === "revert") {
    const { path } = (await request.json()) as { path: string };
    await stub.revertFile(path);
    return Response.json(await stub.threadView(threadId));
  }

  if (request.method === "POST" && action === "messages") {
    const body = (await request.json()) as {
      input: string;
      key?: string;
      reasoning_effort?: string | null;
      when_busy?: "reject" | "steer";
      wait?: boolean;
    };
    const res = await stub.submit({
      conversation: threadId,
      key: body.key || `msg-${crypto.randomUUID()}`,
      input: body.input,
      whenBusy: body.when_busy ?? "steer",
      configOptions: { reasoningEffort: body.reasoning_effort ?? null },
    });
    if (body.wait) await stub.waitIdle();
    const view = (await stub.threadView(threadId)) as {
      active_phase?: string;
      workspace?: { meta?: { owner?: string; repo?: string } | null };
    };
    const meta = view.workspace?.meta;
    await router.record({
      id: threadId,
      title: body.input.slice(0, 72),
      repo: meta?.owner ? `${meta.owner}/${meta.repo}` : undefined,
      status: view.active_phase ?? "running",
    });
    return Response.json({ id: res.id, steered: res.steered, view });
  }

  if (request.method === "POST" && action === "runs" && runId) {
    const id = decodeURIComponent(runId);
    if (runAction === "resolve") {
      const body = (await request.json()) as { call_id: string; resolution: Record<string, unknown>; wait?: boolean };
      await stub.resolve(id, body.call_id, body.resolution);
      if (body.wait) await stub.waitIdle();
      return Response.json(await stub.threadView(threadId));
    }
    if (runAction === "steer") {
      const body = (await request.json()) as { instruction: string; key?: string };
      await stub.steer(id, body.key || `steer-${Date.now()}`, body.instruction);
      return Response.json(await stub.threadView(threadId));
    }
    if (runAction === "cancel") {
      await stub.cancel(id);
      await router.record({ id: threadId, status: "cancelled" });
      return Response.json(await stub.threadView(threadId));
    }
  }

  return null;
}

export default {
  async fetch(request: Request, env: CodingAgentEnv): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (request.method === "GET" && url.pathname === "/") {
        return new Response(UI_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (request.method === "GET" && url.pathname === "/api/health") {
        const external = Boolean(env.OPENAI_API_KEY);
        return Response.json({
          ok: true,
          app: "dracula-coding-agent",
          engine: "blood-wasm32-jspi",
          backend: external ? "openai-compatible" : env.AI ? "workers-ai" : "unconfigured",
          model: env.MODEL_ID || (external ? DEFAULT_MODEL : DEFAULT_WORKERS_AI_MODEL),
          wasmPool: getDraculaRuntimeStats(codingAgentWasm),
        });
      }
      if (request.method === "GET" && url.pathname === "/api/threads") {
        const router = env.ROUTER.get(env.ROUTER.idFromName("global"));
        return Response.json({ threads: await router.list(40) });
      }
      if (parts[0] === "api" && parts[1] === "threads" && parts[2]) {
        const res = await handleThreadRoute(request, env, url, decodeURIComponent(parts[2]), parts.slice(3));
        if (res) return res;
      }
      return Response.json({ error: "not found" }, { status: 404 });
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
};
