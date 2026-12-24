// Effect `HttpClient`-backed public GitHub transport for the Blood coding agent's `HttpGet` effect.
// When `GITHUB_TOKEN` is unset, resolves public repos via Git smart HTTP + `codeload.github.com`
// tarballs so Cloudflare Workers shared IPs never hit the 60 req/hr unauthenticated REST limit.
import type { WasmHttpGetRequest } from "@dracula/cf/alchemy";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const dec = new TextDecoder();

export class GitHubBlockedUrlError extends Schema.TaggedError<GitHubBlockedUrlError>()(
  "GitHubBlockedUrlError",
  { url: Schema.String },
) {}

export class GitHubTransportError extends Schema.TaggedError<GitHubTransportError>()(
  "GitHubTransportError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type GitHubError = GitHubBlockedUrlError | GitHubTransportError;

const isAllowedGitHubUrl = (url: string): boolean =>
  url.startsWith("https://api.github.com/repos/") ||
  url.startsWith("https://raw.githubusercontent.com/");

const parseGitRefs = (text: string) => {
  const refs = new Map<string, string>();
  const defaultBranch = text.match(/symref=HEAD:refs\/heads\/([^\s\0]+)/)?.[1] ?? "main";
  let headSha = "";
  for (const line of text.split("\n")) {
    const m = line.match(/^[0-9a-f]{4}([0-9a-f]{40}) ([^\s\0]+)/);
    if (!m) continue;
    const [, sha, refName] = m;
    if (refName === "HEAD" && !headSha) headSha = sha;
    refs.set(refName, sha);
    if (refName.startsWith("refs/heads/")) refs.set(refName.slice("refs/heads/".length), sha);
    if (refName.startsWith("refs/tags/")) refs.set(refName.slice("refs/tags/".length), sha);
  }
  return { defaultBranch, headSha: headSha || refs.get(defaultBranch) || defaultBranch, refs };
};

const parseTarTree = (bytes: Uint8Array) => {
  const tree: Array<{ readonly path: string; readonly type: string; readonly size: number }> = [];
  let paxPath: string | null = null;

  for (let offset = 0; offset + 512 <= bytes.length; ) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const readStr = (start: number, len: number) => {
      let end = start;
      while (end < start + len && header[end] !== 0) end += 1;
      return dec.decode(header.subarray(start, end));
    };
    const name = readStr(0, 100);
    const size = Number.parseInt(readStr(124, 12).trim() || "0", 8) || 0;
    const typeFlag = header[156];
    const prefix = readStr(345, 155);
    const fullPath = paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = null;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (typeFlag === 120 && dataEnd <= bytes.length) {
      paxPath =
        dec.decode(bytes.subarray(dataStart, dataEnd)).match(/\d+ path=([^\n]+)\n/)?.[1] ?? null;
    } else if (typeFlag === 48 || typeFlag === 0) {
      const slash = fullPath.indexOf("/");
      const rel = slash >= 0 ? fullPath.slice(slash + 1) : fullPath;
      if (rel && !rel.endsWith("/")) tree.push({ path: rel, type: "blob", size });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return tree;
};

const gunzip = Effect.fnUntraced(function* (compressed: ArrayBuffer) {
  const body = new Response(compressed).body;
  if (!body) {
    return yield* new GitHubTransportError({
      operation: "gunzip",
      cause: new Error("empty archive stream"),
    });
  }
  const buffer = yield* Effect.tryPromise({
    try: () => new Response(body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer(),
    catch: (cause) => new GitHubTransportError({ operation: "gunzip", cause }),
  });
  return new Uint8Array(buffer);
});

export class GitHubTransport extends Context.Service<
  GitHubTransport,
  {
    readonly fetch: (req: WasmHttpGetRequest) => Effect.Effect<string, GitHubError>;
  }
>()("dracula/coding-agent/GitHubTransport") {
  static readonly layerNoDeps: Layer.Layer<
    GitHubTransport,
    Config.ConfigError,
    HttpClient.HttpClient
  > = Layer.effect(
    GitHubTransport,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const token = yield* Config.option(Config.Redacted("GITHUB_TOKEN"));

      const fetchGitRefs = Effect.fnUntraced(function* (owner: string, repo: string) {
        const req = HttpClientRequest.get(
          `https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`,
        ).pipe(HttpClientRequest.setHeader("user-agent", "git/2.45.0"));
        const text = yield* client.execute(req).pipe(
          Effect.flatMap((res) => res.text),
          Effect.mapError((cause) => new GitHubTransportError({ operation: "git-info-refs", cause })),
        );
        return parseGitRefs(text);
      });

      const fetchCodeloadTree = Effect.fnUntraced(function* (
        owner: string,
        repo: string,
        gitRef: string,
      ) {
        const info = yield* fetchGitRefs(owner, repo);
        const sha = info.refs.get(gitRef) ?? (gitRef === "HEAD" ? info.headSha : gitRef);
        const req = HttpClientRequest.get(
          `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(sha)}`,
        ).pipe(HttpClientRequest.setHeader("user-agent", "dracula-coding-agent/0.1"));
        const compressed = yield* client.execute(req).pipe(
          Effect.flatMap((res) => res.arrayBuffer),
          Effect.mapError((cause) => new GitHubTransportError({ operation: "codeload-archive", cause })),
        );
        const bytes = yield* gunzip(compressed);
        return JSON.stringify({ sha, tree: parseTarTree(bytes) });
      });

      const fetch = Effect.fn("GitHubTransport.fetch")(function* (req: WasmHttpGetRequest) {
        yield* Effect.annotateCurrentSpan({ maxBytes: req.maxBytes });

        if (!isAllowedGitHubUrl(req.url)) {
          return yield* new GitHubBlockedUrlError({ url: req.url });
        }

        if (Option.isNone(token)) {
          const repoMatch = req.url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?]+)$/);
          if (repoMatch) {
            const info = yield* fetchGitRefs(repoMatch[1], repoMatch[2]);
            return JSON.stringify({ default_branch: info.defaultBranch, description: "" });
          }
          const treeMatch = req.url.match(
            /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^?]+)\?recursive=1$/,
          );
          if (treeMatch) {
            return yield* fetchCodeloadTree(
              treeMatch[1],
              treeMatch[2],
              decodeURIComponent(treeMatch[3]),
            );
          }
        }

        let httpReq = HttpClientRequest.get(req.url).pipe(
          HttpClientRequest.setHeader("user-agent", "dracula-coding-agent/0.1"),
          HttpClientRequest.accept(
            req.url.startsWith("https://api.github.com/")
              ? "application/vnd.github+json"
              : "text/plain",
          ),
        );
        if (Option.isSome(token)) {
          httpReq = HttpClientRequest.bearerToken(httpReq, token.value);
        }

        const text = yield* client.execute(httpReq).pipe(
          Effect.flatMap((res) => res.text),
          Effect.mapError((cause) => new GitHubTransportError({ operation: "github-http", cause })),
        );
        return text.length > req.maxBytes ? text.slice(0, req.maxBytes) : text;
      });

      return GitHubTransport.of({ fetch });
    }),
  );

  static readonly layer: Layer.Layer<GitHubTransport, Config.ConfigError> =
    GitHubTransport.layerNoDeps.pipe(Layer.provide(FetchHttpClient.layer));
}
