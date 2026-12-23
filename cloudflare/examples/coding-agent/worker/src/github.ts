// Public GitHub HTTP transport for the Blood coding agent's `HttpGet` effect.
// When `GITHUB_TOKEN` is unset, resolves public repos via Git smart HTTP + `codeload.github.com`
// tarballs so Cloudflare Workers shared IPs never hit the 60 req/hr unauthenticated REST limit.
import type { DraculaHttpGetRequest } from "../../../../sdk/src/durable-object.ts";

const dec = new TextDecoder();

function isAllowedGitHubUrl(url: string): boolean {
  return (
    url.startsWith("https://api.github.com/repos/") ||
    url.startsWith("https://raw.githubusercontent.com/")
  );
}

async function fetchGitRefs(
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<{ defaultBranch: string; headSha: string; refs: Map<string, string> }> {
  const resp = await fetch(`https://github.com/${owner}/${repo}.git/info/refs?service=git-upload-pack`, {
    headers: { "user-agent": "git/2.45.0" },
    signal,
  });
  if (!resp.ok) throw new Error(`Git info/refs HTTP ${resp.status}`);
  const text = await resp.text();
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
}

async function fetchCodeloadTree(
  owner: string,
  repo: string,
  gitRef: string,
  signal?: AbortSignal,
): Promise<string> {
  const info = await fetchGitRefs(owner, repo, signal);
  const sha = info.refs.get(gitRef) ?? (gitRef === "HEAD" ? info.headSha : gitRef);
  const resp = await fetch(`https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(sha)}`, {
    headers: { "user-agent": "dracula-coding-agent/0.1" },
    signal,
  });
  if (!resp.ok || !resp.body) throw new Error(`GitHub archive HTTP ${resp.status}`);

  const bytes = new Uint8Array(await new Response(resp.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const tree: Array<{ path: string; type: string; size: number }> = [];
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
      paxPath = dec.decode(bytes.subarray(dataStart, dataEnd)).match(/\d+ path=([^\n]+)\n/)?.[1] ?? null;
    } else if (typeFlag === 48 || typeFlag === 0) {
      const slash = fullPath.indexOf("/");
      const rel = slash >= 0 ? fullPath.slice(slash + 1) : fullPath;
      if (rel && !rel.endsWith("/")) tree.push({ path: rel, type: "blob", size });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return JSON.stringify({ sha, tree });
}

export async function fetchPublicGitHub(req: DraculaHttpGetRequest, token?: string): Promise<string> {
  if (!isAllowedGitHubUrl(req.url)) {
    throw new Error(`Blocked non-GitHub URL: ${req.url}`);
  }
  if (!token) {
    const repoMatch = req.url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?]+)$/);
    if (repoMatch) {
      const info = await fetchGitRefs(repoMatch[1], repoMatch[2], req.signal);
      return JSON.stringify({ default_branch: info.defaultBranch, description: "" });
    }
    const treeMatch = req.url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^?]+)\?recursive=1$/);
    if (treeMatch) {
      return fetchCodeloadTree(treeMatch[1], treeMatch[2], decodeURIComponent(treeMatch[3]), req.signal);
    }
  }

  const headers: Record<string, string> = {
    "user-agent": "dracula-coding-agent/0.1",
    accept: req.url.startsWith("https://api.github.com/") ? "application/vnd.github+json" : "text/plain",
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const resp = await fetch(req.url, { headers, signal: req.signal });
  if (!resp.ok) throw new Error(`GitHub HTTP ${resp.status}: ${(await resp.text()).slice(0, 240)}`);
  const text = await resp.text();
  return text.length > req.maxBytes ? text.slice(0, req.maxBytes) : text;
}
