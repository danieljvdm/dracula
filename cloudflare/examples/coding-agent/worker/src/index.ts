// Alchemy v2 Cloudflare Worker + Durable Objects for the Blood/Wasm Coding Agent.
// All orchestration, virtual Git workspace, coding tools, unified diffs, and GFM Markdown
// rendering run inside Blood (`coding_agent.wasm`). Env, secrets, AI, and DO stubs are
// typed automatically through Alchemy + Effect.
import { AI } from "@alchemy.run/cloudflare/Workers/AI";
import { AIBinding } from "@alchemy.run/cloudflare/Workers/AIBinding";
import { DurableObject } from "@alchemy.run/cloudflare/Workers/DurableObject";
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { DraculaAlchemy } from "@dracula/cf/alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import codingAgentWasm from "./coding_agent.wasm";
import { fetchPublicGitHub } from "./github.ts";
import { RouterDO } from "./router-do.ts";
import { UI_HTML } from "./ui.ts";

export { RouterDO };

const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
const DEFAULT_WORKERS_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const CodingAgentConfig = Config.all({
  modelId: Config.option(Config.String("MODEL_ID")),
  scoutModelId: Config.option(Config.String("SCOUT_MODEL_ID")),
  openAiBaseUrl: Config.option(Config.String("OPENAI_BASE_URL")),
  openAiApiKey: Config.option(Config.Redacted("OPENAI_API_KEY")),
  githubToken: Config.option(Config.Redacted("GITHUB_TOKEN")),
});

export class CodingAgentDO extends DurableObject<CodingAgentDO>()(
  "CodingAgentDO",
  Effect.gen(function* () {
    const state = yield* DurableObjectState;
    const ai = yield* AI();
    const cfg = yield* CodingAgentConfig;

    const apiKey = Option.map(cfg.openAiApiKey, Redacted.value);
    const githubToken = Option.map(cfg.githubToken, Redacted.value);

    return DraculaAlchemy.wasmHandlers(
      state,
      {
        wasm: codingAgentWasm,
        ai,
        apiKey: () => Option.getOrUndefined(apiKey),
        httpGet: (req) => fetchPublicGitHub(req, Option.getOrUndefined(githubToken)),
        config: (options) => {
          const external = Option.isSome(apiKey);
          const model = Option.getOrElse(cfg.modelId, () =>
            external ? DEFAULT_MODEL : DEFAULT_WORKERS_AI_MODEL,
          );
          const baseUrl = external
            ? Option.getOrElse(cfg.openAiBaseUrl, () => "https://openrouter.ai/api/v1")
            : "https://workers-ai.internal/v1";
          return {
            model,
            scout_model: Option.getOrElse(cfg.scoutModelId, () => model),
            route: JSON.stringify({ api: "Llama", base_url: baseUrl }),
            reasoning_effort: (options?.reasoningEffort as string | null | undefined) ?? null,
          };
        },
      },
      (wasm) => ({
        checkout: Effect.fn("CodingAgentDO.checkout")(function* (params: {
          readonly repo: string;
          readonly git_ref?: string;
          readonly path_prefix?: string;
          readonly preload_files?: number;
        }) {
          const res = yield* wasm.callWasm<{ readonly repo?: string }>("checkout", {
            repo: params.repo,
            git_ref: params.git_ref ?? "",
            path_prefix: params.path_prefix ?? "",
            preload_files: params.preload_files ?? 12,
          });
          wasm.broadcast("workspace", { kind: "workspace_updated" });
          return res;
        }),

        readFile: (path: string) => wasm.callWasm<Record<string, unknown>>("read_file", { path }),

        revertFile: Effect.fn("CodingAgentDO.revertFile")(function* (path: string) {
          const res = yield* wasm.callWasm("revert_file", { path });
          wasm.broadcast("workspace", { kind: "workspace_updated" });
          return res;
        }),

        threadView: Effect.fn("CodingAgentDO.threadView")(function* (conversation: string) {
          const view = yield* wasm.callWasm<Record<string, unknown>>("thread_view", { conversation });
          const wake = yield* wasm.wake;
          return { ...view, wake, storage: wasm.stats(), wasmPool: wasm.wasmStats() };
        }),
      }),
    );
  }).pipe(Effect.provide(AIBinding)),
) {}

const jsonResponse = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status });

export default Worker(
  "DraculaCodingAgent",
  {
    name: "dracula-coding-agent",
    main: import.meta.url,
    compatibility: { date: "2026-03-01", flags: ["nodejs_compat"] },
  },
  Effect.gen(function* () {
    const agents = yield* CodingAgentDO;
    const router = yield* RouterDO;
    const cfg = yield* CodingAgentConfig;
    const external = Option.isSome(cfg.openAiApiKey);
    const activeModel = Option.getOrElse(cfg.modelId, () =>
      external ? DEFAULT_MODEL : DEFAULT_WORKERS_AI_MODEL,
    );

    const handleThread = (
      request: HttpServerRequest.HttpServerRequest,
      url: URL,
      threadId: string,
      rest: readonly string[],
    ) =>
      Effect.gen(function* () {
        const stub = agents.getByName(threadId);
        const dir = router.getByName("global");
        const [action, runId, runAction] = rest;

        if (action === "live") return yield* stub.fetch(request);
        if (request.method === "GET" && action === "view") {
          return jsonResponse(yield* stub.threadView(threadId));
        }
        if (request.method === "GET" && action === "file") {
          return jsonResponse(yield* stub.readFile(url.searchParams.get("path") ?? ""));
        }

        if (request.method === "POST" && action === "checkout") {
          const body = (yield* request.json) as {
            repo: string;
            git_ref?: string;
            path_prefix?: string;
            preload_files?: number;
          };
          const summary = yield* stub.checkout(body);
          yield* dir.record({ id: threadId, repo: summary.repo ?? body.repo, status: "ready" });
          return jsonResponse({ summary, view: yield* stub.threadView(threadId) });
        }

        if (request.method === "POST" && action === "revert") {
          const { path } = (yield* request.json) as { path: string };
          yield* stub.revertFile(path);
          return jsonResponse(yield* stub.threadView(threadId));
        }

        if (request.method === "POST" && action === "messages") {
          const body = (yield* request.json) as {
            input: string;
            key?: string;
            reasoning_effort?: string | null;
            when_busy?: "reject" | "steer";
            wait?: boolean;
          };
          const res = yield* stub.submit({
            conversation: threadId,
            key: body.key || `msg-${crypto.randomUUID()}`,
            input: body.input,
            whenBusy: body.when_busy ?? "steer",
            configOptions: { reasoningEffort: body.reasoning_effort ?? null },
          });
          if (body.wait) yield* stub.waitIdle();
          const view = (yield* stub.threadView(threadId)) as {
            active_phase?: string;
            workspace?: { meta?: { owner?: string; repo?: string } | null };
          };
          const meta = view.workspace?.meta;
          yield* dir.record({
            id: threadId,
            title: body.input.slice(0, 72),
            repo: meta?.owner ? `${meta.owner}/${meta.repo}` : undefined,
            status: view.active_phase ?? "running",
          });
          return jsonResponse({ id: res.id, steered: res.steered, view });
        }

        if (request.method === "POST" && action === "runs" && runId) {
          const id = decodeURIComponent(runId);
          if (runAction === "resolve") {
            const body = (yield* request.json) as {
              call_id: string;
              resolution: Record<string, unknown>;
              wait?: boolean;
            };
            yield* stub.resolve(id, body.call_id, body.resolution);
            if (body.wait) yield* stub.waitIdle();
            return jsonResponse(yield* stub.threadView(threadId));
          }
          if (runAction === "steer") {
            const body = (yield* request.json) as { instruction: string; key?: string };
            yield* stub.steer(id, body.key || `steer-${Date.now()}`, body.instruction);
            return jsonResponse(yield* stub.threadView(threadId));
          }
          if (runAction === "cancel") {
            yield* stub.cancel(id);
            yield* dir.record({ id: threadId, status: "cancelled" });
            return jsonResponse(yield* stub.threadView(threadId));
          }
        }

        return null;
      });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "https://dracula.local");
        const parts = url.pathname.split("/").filter(Boolean);

        if (request.method === "GET" && url.pathname === "/") {
          return HttpServerResponse.html(UI_HTML);
        }
        if (request.method === "GET" && url.pathname === "/api/health") {
          return jsonResponse({
            ok: true,
            app: "dracula-coding-agent",
            engine: "blood-wasm32-jspi",
            backend: external ? "openai-compatible" : "workers-ai",
            model: activeModel,
            wasmPool: DraculaAlchemy.getWasmPoolStats(codingAgentWasm),
          });
        }
        if (request.method === "GET" && url.pathname === "/api/threads") {
          const dir = router.getByName("global");
          return jsonResponse({ threads: yield* dir.list(40) });
        }
        if (parts[0] === "api" && parts[1] === "threads" && parts[2]) {
          const res = yield* handleThread(request, url, decodeURIComponent(parts[2]), parts.slice(3));
          if (res) return res;
        }
        return jsonResponse({ error: "not found" }, 404);
      }).pipe(
        Effect.catch((err) =>
          Effect.succeed(jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500)),
        ),
      ),
    };
  }),
);
