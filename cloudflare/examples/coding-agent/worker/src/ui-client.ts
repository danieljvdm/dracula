// Workbench client, sent to the browser exactly as written. `String.raw` keeps escapes such as `\n`
// intact; the source must not contain a backtick or a dollar sign followed by a brace.
export const UI_CLIENT = String.raw`
"use strict";
const $ = (id) => document.getElementById(id);
const app = $("app"), log = $("log"), pane = $("pane"), prompt = $("prompt");
const wide = matchMedia("(min-width: 960px)");
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

let threadId = store.get("dracula_coding_thread") || newThreadId();
store.set("dracula_coding_thread", threadId);
let view = null, threads = [], health = {};
let tab = "files", filter = "", file = null;
let sending = null, queued = [], checkingOut = "";
let live = { text: "", reasoning: "", seq: 0 };
// Reasoning is streamed but not kept in the durable log, so it lives here until the page reloads:
// "reasoned" by log entry, and "thoughts" by model call of the watched run until its entry arrives.
let reasoned = {}, run = null, thoughts = {};
let events = [], socket = null, socketState = "connecting", retry = 0, retryTimer = 0;
// Open or closed state of each <details>, kept across re-renders.
const folds = new Map();

function newThreadId() { return "code-" + Math.random().toString(36).slice(2, 8); }
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function plural(n, word) { return n.toLocaleString() + " " + word + (n === 1 ? "" : "s"); }
function delta(add, del) {
  return (add ? '<span class="c-ok">+' + add + "</span>" : "") + (del ? '<span class="c-danger">−' + del + "</span>" : "");
}
function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? "now" : s < 3600 ? Math.floor(s / 60) + "m" : s < 86400 ? Math.floor(s / 3600) + "h" : Math.floor(s / 86400) + "d";
}
function fold(key, fallback, cls, summary, body) {
  const open = folds.has(key) ? folds.get(key) : fallback;
  return '<details class="' + cls + '" data-fold="' + esc(key) + '"' + (open ? " open" : "") + "><summary>" + summary + "</summary>" + body + "</details>";
}
const CHEV = '<svg class="chev" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>';

let toastTimer = 0;
function toast(text) {
  $("toast").textContent = text;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3200 + text.length * 25);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Copied patch"); }
  catch { toast("The browser blocked clipboard access."); }
}

/* Requests */
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(readable(data.error) || "Request failed with HTTP " + res.status);
  return data;
}
// Engine errors arrive as "Dracula error (op): {json}"; show the innermost message.
function readable(error) {
  const at = String(error || "").indexOf("): {");
  if (at < 0) return error;
  try {
    let v = JSON.parse(error.slice(at + 3));
    while (v && typeof v === "object") v = Object.values(v)[0];
    return v ? String(v) : error;
  } catch { return error; }
}
const threadUrl = (rest) => "/api/threads/" + encodeURIComponent(threadId) + rest;
const runUrl = (run, op) => threadUrl("/runs/" + encodeURIComponent(run) + "/" + op);

let refreshing = false, refreshAgain = false;
async function refresh() {
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      const id = threadId, seq = live.seq;
      const next = await api(threadUrl("/view"));
      if (id !== threadId) { refreshAgain = true; continue; }
      applyView(next, seq);
    } while (refreshAgain);
  } catch (err) { toast(err.message); }
  finally { refreshing = false; }
}
async function refreshThreads() {
  try { threads = (await api("/api/threads")).threads || []; renderThreads(); } catch {}
}

const RESTING = ["idle", "completed", "cancelled", "stopped", "failed"];
function busy() { return Boolean(view && view.active_run_id) && !RESTING.includes(view.active_phase); }

function applyView(next, seq) {
  const before = view;
  view = next;
  const messages = view.messages || [];
  if (run && (view.active_run_id === run.id || (run.settled && !view.active_run_id))) {
    for (const [n, i] of exchanges(messages).entries()) if (thoughts[n]) { reasoned[i] = thoughts[n]; delete thoughts[n]; }
  }
  // The streamed reply is committed once the run leaves the model call and nothing streamed since.
  if (seq === live.seq && view.active_phase !== "thinking") live.text = live.reasoning = "";
  const steers = messages.filter((m) => m.role === "steer");
  queued = busy() ? queued.filter((q) => !steers.slice(q.after).some((m) => m.text === q.text)) : [];
  if (file && !file.loading && before && before.workspace.diff !== view.workspace.diff) openFile(file.path);
  renderHeader();
  renderHistory();
  renderLive();
  renderPane();
}

// Log positions of the latest run's model replies.
function exchanges(messages) {
  const from = messages.map((m) => m.role).lastIndexOf("user") + 1;
  return messages.map((m, i) => i).filter((i) => i >= from && (messages[i].role === "tools" || messages[i].role === "assistant"));
}

/* Live events */
// A scout is a child run with its own replies; only the thread's run streams into the conversation.
function isChild(id) {
  if (id === "live") return false;
  return view && view.active_run_id ? id !== view.active_run_id : Boolean(run && !run.settled && run.id !== id);
}
// A reply is finished when its tools start or the run settles. Resumed tools start again without a
// new model call, and a retried call starts without finishing, so neither counts twice.
function watchRun(id, e) {
  if (!run || run.id !== id) {
    // Revision 1 is the run's first commit. Joining later, the log says how many calls came before.
    run = { id, calls: e.revision === 1 || !view ? 0 : exchanges(view.messages).length, calling: false, settled: false, reasoning: "" };
    thoughts = {};
  }
  if (e.kind === "model_started") { run.calling = true; run.reasoning = ""; }
  else if (e.kind === "reasoning_delta") run.reasoning += e.text || "";
  else if (run.calling && (e.kind === "tools_started" || e.kind === "settled")) {
    if (run.reasoning) thoughts[run.calls] = run.reasoning;
    run.calls++;
    run.calling = false;
  }
  if (e.kind === "settled" || e.kind === "cancelled") run.settled = true;
}
function connect() {
  clearTimeout(retryTimer);
  if (socket) { socket.onclose = null; socket.close(); }
  socketState = "connecting";
  const id = threadId;
  const ws = socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + threadUrl("/live"));
  ws.onopen = () => {
    if (retry) refresh();
    retry = 0; socketState = "connected";
    if (tab === "runtime") renderPane();
  };
  ws.onclose = () => {
    if (id !== threadId) return;
    socketState = "reconnecting";
    retryTimer = setTimeout(connect, Math.min(15000, 600 * 2 ** retry++));
    if (tab === "runtime") renderPane();
  };
  ws.onmessage = (msg) => {
    let e, from;
    try { const data = JSON.parse(msg.data); e = data.event || {}; from = data.runId; } catch { return; }
    const last = events[events.length - 1];
    if (last && last.kind === e.kind && e.text) { last.count++; last.chars += e.text.length; }
    else events.push({ at: new Date(), kind: e.kind, count: 1, chars: (e.text || "").length, n: e.revision ?? e.count });
    if (events.length > 80) events.shift();

    const child = isChild(from);
    if (!child && from !== "live" && from !== "workspace") watchRun(from, e);

    if (child && /delta$|^model_started$/.test(e.kind)) { /* listed in Runtime only */ }
    else if (e.kind === "model_started") { live = { text: "", reasoning: "", seq: live.seq + 1 }; refresh(); }
    else if (e.kind === "text_delta") { live.text += e.text || ""; live.seq++; renderLive(); }
    else if (e.kind === "reasoning_delta") { live.reasoning += e.text || ""; live.seq++; renderLive(); }
    else {
      refresh();
      if (e.kind === "settled" || e.kind === "cancelled") refreshThreads();
    }
    if (tab === "runtime") renderPane();
  };
}

/* Header and rail */
const PHASES = {
  idle: ["Idle", ""], completed: ["Idle", ""], ready: ["Starting", "busy"], thinking: ["Thinking", "busy"], tools: ["Running tools", "busy"],
  delegating: ["Scout is reading", "busy"], sleeping: ["Sleeping", "busy"], waiting_approval: ["Needs approval", "warn"],
  cancelled: ["Stopped", ""], stopped: ["Stopped", "warn"], failed: ["Failed", "danger"],
};
function totals() {
  return ((view && view.workspace.diff_stats) || []).reduce((t, s) => ({ add: t.add + s.additions, del: t.del + s.deletions }), { add: 0, del: 0 });
}
function renderHeader() {
  const meta = view && view.workspace.meta;
  $("repoName").textContent = meta ? meta.owner + "/" + meta.repo : "No repository";
  $("repoRef").textContent = meta ? meta.git_ref + " " + String(meta.sha || "").slice(0, 7) : "";
  $("repoBtn").title = meta ? "Check out a different repository" : "Check out a repository";
  const [label, tone] = PHASES[(view && view.active_phase) || "idle"] || [view.active_phase, ""];
  if ($("phaseText").textContent !== label) $("phaseText").textContent = label;
  $("phase").className = "phase " + tone;
  const changed = view ? view.workspace.modified_count : 0, t = totals();
  $("changeCount").textContent = changed || "";
  $("changeDelta").innerHTML = $("diffDelta").innerHTML = delta(t.add, t.del);
  $("inspBtn").setAttribute("aria-label", "Workspace inspector" + (changed ? ", " + plural(changed, "changed file") : ""));
  const running = busy();
  $("stopBtn").hidden = !running;
  $("sendBtn").textContent = running ? "Steer" : "Send";
  prompt.placeholder = running ? "Steer the current run" : "Ask a question or request a change";
}
function renderThreads() {
  const rows = threads.some((t) => t.id === threadId) ? threads : [{ id: threadId, title: "New thread", repo: "", updated_at: Date.now() }, ...threads];
  $("threadList").innerHTML = rows.map((t) =>
    '<button class="thread" type="button" data-thread="' + esc(t.id) + '"' + (t.id === threadId ? ' aria-current="true"' : "") + ">" +
    '<b class="clip">' + esc(t.title && t.title !== t.id ? t.title : "Untitled thread") + "</b>" +
    '<small><span class="clip">' + esc(t.repo || "no repository") + "</span><span>" + ago(t.updated_at) + "</span></small></button>").join("");
}

/* Conversation */
function entry(no, body, cls) {
  return '<div class="entry ' + (cls || "") + '"><div class="no" aria-hidden="true">' + no + "</div><div>" + body + "</div></div>";
}
function thought(key, text, open) {
  return fold(key, open, "thought", CHEV + (open ? "Thinking" : "Reasoning"), '<div class="thought-body">' + esc(text) + "</div>");
}
function callArg(args) {
  for (const k of ["path", "query", "question", "repo", "name", "number", "instruction", "prefix", "path_prefix"]) if (args[k]) return String(args[k]);
  return args.seconds ? args.seconds + "s" : "";
}
function pretty(text) {
  if (!/^\s*[[{]/.test(text)) return text;
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
function toolCall(call, key, running) {
  let args = {};
  try { args = JSON.parse(call.arguments || "{}") || {}; } catch {}
  const out = call.result_text || "", at = out.indexOf("diff --git ");
  const diff = at >= 0 && !/^\s*[[{]/.test(out) ? parseDiff(out.slice(at)) : [];
  const changed = diff.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 });
  const files = /"total_files":(\d+)/.exec(out);
  const result = call.is_error ? "failed" : !out ? (running ? "running" : "no output")
    : diff.length ? delta(changed.add, changed.del) : files ? plural(+files[1], "file")
    : call.name === "scout" || /^\s*[[{]/.test(out) ? "done" : plural(out.trimEnd().split("\n").length, "line");
  let body = "";
  if (!diff.length && Object.keys(args).length > 1) body += '<pre class="args">' + esc(JSON.stringify(args, null, 2)) + "</pre>";
  if (diff.length) body += diff.map(diffCode).join("");
  else {
    const text = pretty(out);
    body += "<pre>" + (text ? esc(text.slice(0, 20000)) + (text.length > 20000 ? "\n… " + plural(text.length - 20000, "more character") : "") : '<span class="quiet">' + (running ? "Waiting for the result" : "No output") + "</span>") + "</pre>";
  }
  return fold(key, false, "call" + (call.is_error ? " err" : ""),
    '<span class="name">' + esc(call.name) + '</span><span class="arg clip">' + esc(callArg(args)) + '</span><span class="res">' + result + "</span>",
    '<div class="call-body">' + body + "</div>");
}
function toolGroup(group, latest) {
  const rows = group.map((g) => toolCall(g.call, "call:" + g.entry + ":" + g.call.id, latest && busy())).join("");
  if (group.length < 5) return '<div class="calls">' + rows + "</div>";
  const failed = group.filter((g) => g.call.is_error).length;
  return fold("group:" + group[0].entry, latest, "calls", CHEV + plural(group.length, "tool call") +
    (failed ? ' <span class="c-danger">' + failed + " failed</span>" : ""), rows);
}
function approval(a) {
  let args = {};
  try { args = JSON.parse(a.arguments || "{}") || {}; } catch {}
  const patch = a.tool_name === "export_patch", t = totals();
  const facts = Object.entries(args).map(([k, v]) => k + ": " + (typeof v === "string" ? v : JSON.stringify(v))).join("\n");
  const data = ' data-run="' + esc(a.run_id) + '" data-call="' + esc(a.call_id) + '"';
  return entry("", '<div class="approval"><h3>Approve <code>' + esc(a.tool_name) + "</code>?</h3><p>" +
    (patch ? "Saves the current diff as a patch: " + plural(view.workspace.modified_count, "file") + ', <span class="mono">' + delta(t.add, t.del).replace("</span><", "</span> <") + "</span>."
           : "The run is paused until you decide.") +
    "</p>" + (facts ? "<pre>" + esc(facts) + "</pre>" : "") + '<div class="actions"><button class="btn primary" type="button" data-resolve="yes"' + data + ">Approve</button>" +
    '<button class="btn" type="button" data-resolve="no"' + data + ">Deny</button>" +
    (patch ? '<button class="btn bare spacer" type="button" data-show="diff">Review diff</button>' : "") + "</div></div>");
}

const PRESETS = ["danieljvdm/dracula", "anomalyco/blood", "honojs/hono"];
const STARTERS = [
  ["Explain how checkpoints and recovery work", "Check out danieljvdm/dracula and use scout to summarize how checkpoints and recovery work."],
  ["Improve the README and show the diff", "Check out danieljvdm/dracula, read README.md, and propose a crisp improvement using edit_file, then show git_diff."],
  ["List open pull requests on anomalyco/blood", "Use tool_search to load GitHub PR tools and list open PRs on anomalyco/blood."],
  ["Export the current edits as a patch", "Use tool_search to load export_patch and export my current workspace edits as demo.patch."],
];
function presets() {
  return '<div class="presets">' + PRESETS.map((r) => '<button class="preset" type="button" data-repo="' + r + '">' + r + "</button>").join("") + "</div>";
}
function startScreen() {
  const meta = view.workspace.meta;
  const starters = STARTERS.filter((s, i) => i < 3 || view.workspace.modified_count > 0);
  return '<div class="start"><h1>' + (meta ? "Ask about " + esc(meta.owner + "/" + meta.repo) : "Check out a repository") + "</h1><p>" +
    (meta ? plural(meta.file_count, "file") + ' at <span class="mono">' + esc(String(meta.sha).slice(0, 7)) + "</span>. Edits stay in this thread’s workspace until you export a patch."
          : "Any public GitHub repository works. Edits stay in this thread’s workspace until you export a patch.") + "</p>" +
    (meta ? "" : '<form class="checkout" data-checkout><label class="sr" for="startRepo">Public GitHub repository</label><input class="field" id="startRepo" name="repo" placeholder="owner/repo" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false"><button class="btn primary" type="submit">Check out</button></form>' + presets()) +
    "<h2>" + (meta ? "Try a task" : "Or start with a task") + '</h2><div class="starters">' +
    starters.map((s) => '<button class="starter" type="button" data-prompt="' + esc(s[1]) + '">' + esc(s[0]) + "</button>").join("") + "</div></div>";
}

let shownHistory = "";
function renderHistory() {
  if (!view) return;
  const messages = view.messages || [];
  let html = "";
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i], no = i + 1;
    if (reasoned[i]) html += entry("", thought("thought:" + i, reasoned[i], false));
    if (m.role === "user") html += entry(no, '<div class="prompt-text">' + esc(m.text) + "</div>", "prompt");
    else if (m.role === "steer") html += entry(no, '<div class="steer-text"><em>Steered</em>' + esc(m.text) + "</div>");
    else if (m.role === "assistant") html += entry(no, '<div class="prose">' + (m.html || esc(m.text)) + "</div>");
    else if (m.role === "compaction") html += entry(no, fold("compaction:" + i, false, "thought", CHEV + "Earlier conversation, summarized", '<div class="thought-body prose" style="white-space:normal">' + (m.html || esc(m.text)) + "</div>"));
    else if (m.role === "tools") {
      const group = [];
      let j = i;
      for (; j < messages.length && messages[j].role === "tools" && (j === i || !reasoned[j]); j++) {
        for (const call of messages[j].tools || []) group.push({ call, entry: j });
      }
      html += entry(no, toolGroup(group, j === messages.length));
      i = j - 1;
    }
  }
  for (const a of view.pending_approvals || []) html += approval(a);
  if (!html && !sending && !live.text && !live.reasoning) html = "@start" + startScreen();
  if (html === shownHistory) return;
  const typed = $("startRepo") && $("startRepo").value;
  const follow = atEnd();
  shownHistory = html;
  const start = html.startsWith("@start");
  $("history").innerHTML = start ? html.slice(6) : html;
  $("history").classList.toggle("column", !start);
  if (typed && $("startRepo")) $("startRepo").value = typed;
  syncCheckout();
  for (const code of $("history").querySelectorAll('.prose pre code[class*="language-"]')) {
    code.innerHTML = highlight(code.textContent, code.className.replace(/.*language-(\S+).*/, "$1")).join("\n");
  }
  for (const a of $("history").querySelectorAll('.prose a[href^="http"]')) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
  if (start) log.scrollTop = 0; else if (follow) toEnd();
}
function renderLive() {
  const follow = atEnd();
  let html = "";
  if (sending) html += entry("", '<div class="prompt-text">' + esc(sending) + "</div>", "prompt");
  if (live.reasoning) html += entry("", thought("live", live.reasoning, !live.text));
  if (live.text) html += entry("", '<div class="prose streaming">' + esc(live.text) + "</div>");
  for (const q of queued) html += entry("", '<div class="steer-text quiet"><em>Queued</em>' + esc(q.text) + "</div>");
  $("live").innerHTML = html;
  if (follow) toEnd();
}
function atEnd() { return log.scrollHeight - log.scrollTop - log.clientHeight < 96; }
function toEnd() { log.scrollTop = log.scrollHeight; }

/* Unified diffs from Blood */
function parseDiff(text) {
  const files = [];
  let f = null, h = null, a = 0, b = 0;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("diff --git ")) { files.push(f = { path: "", status: "M", add: 0, del: 0, hunks: [] }); h = null; continue; }
    if (!f) continue;
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (at) { f.hunks.push(h = { head: line, rows: [] }); a = +at[1]; b = +at[2]; continue; }
    if (!h) {
      const path = line.slice(4);
      if (line.startsWith("--- ")) { if (path === "/dev/null") f.status = "A"; else f.path = path.slice(2); }
      else if (line.startsWith("+++ ")) { if (path === "/dev/null") f.status = "D"; else f.path = path.slice(2); }
      continue;
    }
    if (line[0] === "+") { f.add++; h.rows.push(["add", "", b++, line.slice(1)]); }
    else if (line[0] === "-") { f.del++; h.rows.push(["del", a++, "", line.slice(1)]); }
    else h.rows.push(["", a++, b++, line.slice(1)]);
  }
  return files;
}
const SIGN = { add: "+", del: "−", "": " " };
function diffCode(f) {
  return '<div class="code" tabindex="0" aria-label="Diff of ' + esc(f.path) + '"><div>' + f.hunks.map((h) => '<div class="hunk">' + esc(h.head) + "</div>" + h.rows.map((r) =>
    '<div class="dl ' + r[0] + '"><i>' + r[1] + "</i><i>" + (r[2] || "<s>" + r[1] + "</s>") + "</i><b>" + SIGN[r[0]] + "</b><span>" + esc(r[3]) + "</span></div>").join("")).join("") + "</div></div>";
}

/* Code colouring: each token borrows an existing ink, as in Blood's Tok.ink */
const KEYWORDS = new Set(("fn pub priv let const var struct enum match if else elif for while loop in of return break continue namespace use import from export default class extends implements " +
  "interface type async await function new try catch finally throw fail fails needs provide layer effect test assert derive impl trait mut self this static def lambda as is and or not with " +
  "yield package func go defer select switch case do then end fi done esac where move ref unsafe extern crate mod super dyn SELECT FROM WHERE INSERT UPDATE DELETE CREATE TABLE").split(" "));
const LITERALS = new Set("true false null undefined None True False nil".split(" "));
function highlight(text, lang) {
  if (/^(md|markdown|txt|text|lock|csv|svg|html|xml|diff|patch)?$/.test(lang) || text.length > 200000) return text.split("\n").map(esc);
  const comment = /^(py|python|sh|bash|zsh|shell|rb|yml|yaml|toml|makefile|dockerfile|gitignore|r)$/.test(lang) ? "#[^\\n]*"
    : /^(sql|lua|hs)$/.test(lang) ? "--[^\\n]*" : "//[^\\n]*|/\\*[\\s\\S]*?\\*/";
  const single = /^(blood|rs|rust|go|c|h|cpp|java|swift)$/.test(lang) ? "'(?:\\\\[^'\\n]+|[^'\\\\\\n])'" : "'(?:\\\\.|[^'\\\\\\n])*'|\\x60(?:\\\\.|[^\\x60\\\\])*\\x60";
  const token = new RegExp("(" + comment + ")|(\"(?:\\\\.|[^\"\\\\\\n])*\"|" + single + ")|(\\b\\d[\\w.]*)|([A-Za-z_][\\w]*)", "g");
  const lines = [""];
  const push = (cls, s) => s.split("\n").forEach((part, i) => {
    if (i) lines.push("");
    if (part) lines[lines.length - 1] += cls ? '<span class="' + cls + '">' + esc(part) + "</span>" : esc(part);
  });
  let last = 0;
  for (const m of text.matchAll(token)) {
    push("", text.slice(last, m.index));
    last = m.index + m[0].length;
    push(m[1] ? "c" : m[2] ? "s" : m[3] || LITERALS.has(m[0]) ? "n" : KEYWORDS.has(m[0]) ? "k" : /^[A-Z]/.test(m[0]) ? "t" : "", m[0]);
  }
  push("", text.slice(last));
  return lines;
}

/* Inspector */
function renderPane() {
  for (const t of document.querySelectorAll(".tab")) {
    t.setAttribute("aria-selected", String(t.dataset.tab === tab));
    t.tabIndex = t.dataset.tab === tab ? 0 : -1;
  }
  pane.setAttribute("aria-labelledby", "tab-" + tab);
  if (!view) return;
  if (tab === "files") file ? renderFile() : renderFiles();
  else if (tab === "diff") renderDiff();
  else renderRuntime();
}
// Replaces the pane only when its markup changed, and keeps the reader's place.
let shownPane = "";
function setPane(name, html) {
  const key = name + "\n" + html;
  if (key === shownPane) return false;
  const same = shownPane.startsWith(name + "\n");
  const old = pane.querySelector("[data-scroll]"), top = old ? old.scrollTop : 0, left = old ? old.scrollLeft : 0;
  shownPane = key;
  pane.innerHTML = html;
  const now = pane.querySelector("[data-scroll]");
  if (same && now) { now.scrollTop = top; now.scrollLeft = left; }
  return true;
}
const STATUS = { modified: ["M", "c-warn"], added: ["A", "c-ok"], deleted: ["D", "c-danger"] };
function fileRow(f, label, leaf) {
  const s = STATUS[f.status], n = s && view.workspace.diff_stats.find((d) => d.path === f.path);
  return '<button class="file' + (leaf ? " leaf" : "") + '" type="button" data-file="' + esc(f.path) + '" title="' + esc(f.path) + '">' +
    (s ? '<span class="st ' + s[1] + '" aria-label="' + f.status + '">' + s[0] + "</span>" : "") +
    '<span class="clip">' + esc(label) + "</span>" + (n ? '<span class="delta">' + delta(n.additions, n.deletions) + "</span>" : "") + "</button>";
}
function tree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/"), name = parts.pop();
    let node = root;
    for (const p of parts) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push([name, f]);
  }
  const draw = (node, path) =>
    [...node.dirs].map(([name, child]) => {
      // Chains of single directories share one row.
      let label = name, at = path + name;
      while (!child.files.length && child.dirs.size === 1) { const [n, c] = [...child.dirs][0]; label += "/" + n; at += "/" + n; child = c; }
      return fold("dir:" + at, false, "dir", CHEV + '<span class="clip">' + esc(label) + "</span>", "<div>" + draw(child, at + "/") + "</div>");
    }).join("") + node.files.map(([name, f]) => fileRow(f, name, !STATUS[f.status])).join("");
  return draw(root, "");
}
function renderFiles() {
  const ws = view.workspace;
  if (!ws.meta && !ws.files.length) { setPane("files", '<p class="blank">Check out a repository to browse its files here.</p>'); return; }
  if (!$("filter")) {
    setPane("files", '<div class="pane-filter"><label class="sr" for="filter">Filter files</label><input class="field" id="filter" type="search" autocapitalize="off" autocorrect="off" spellcheck="false"></div><div class="pane-scroll" id="fileList" data-scroll></div>');
    $("filter").value = filter;
  }
  $("filter").placeholder = "Filter " + plural(ws.files.length, "file");
  const q = filter.trim().toLowerCase();
  let html = "";
  if (q) {
    const hits = ws.files.filter((f) => f.path.toLowerCase().includes(q));
    html = hits.map((f) => fileRow(f, f.path, false)).join("") || '<p class="note">No path contains “' + esc(filter.trim()) + "”.</p>";
  } else {
    const changed = ws.files.filter((f) => STATUS[f.status]);
    if (changed.length) html += '<div class="group-title">Changed</div>' + changed.map((f) => fileRow(f, f.path, false)).join("") + '<div class="group-title">All files</div>';
    html += tree(ws.files);
  }
  const listed = ws.files.filter((f) => f.status !== "added").length;
  if (ws.total_files > listed) html += '<p class="note">Listing ' + listed.toLocaleString() + " of " + ws.total_files.toLocaleString() + " files. The agent can read all of them.</p>";
  if ($("fileList").dataset.html !== html) { $("fileList").innerHTML = html; $("fileList").dataset.html = html; }
}
async function openFile(path) {
  const id = threadId, again = file && file.path === path;
  const ticket = file = { path, loading: true, data: again ? file.data : null, error: "" };
  tab = "files";
  renderPane();
  try { ticket.data = await api(threadUrl("/file?path=" + encodeURIComponent(path))); }
  catch (err) { ticket.data = null; ticket.error = err.message; }
  ticket.loading = false;
  if (file !== ticket || id !== threadId) return;
  renderPane();
  const change = !again && pane.querySelector(".ln.new");
  if (change) pane.querySelector("[data-scroll]").scrollTop = change.offsetTop - pane.querySelector("[data-scroll]").offsetTop - 96;
}
function renderFile() {
  const entryOf = view.workspace.files.find((f) => f.path === file.path);
  const edited = file.data ? file.data.modified : Boolean(entryOf && STATUS[entryOf.status]);
  let html = '<div class="pane-bar"><button class="btn bare" type="button" data-back style="margin-left:-10px"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>Files</button>' +
    '<span class="mono clip" title="' + esc(file.path) + '">' + esc(file.path) + "</span>" +
    (edited ? '<button class="btn bare danger" type="button" data-revert="' + esc(file.path) + '">Revert</button>' : "") + "</div>";
  if (file.data) {
    const text = file.data.content.replace(/\n$/, "");
    const name = file.path.split("/").pop(), lang = name.includes(".") ? name.split(".").pop().toLowerCase() : name.toLowerCase();
    const added = new Set();
    for (const f of parseDiff(file.data.diff || "")) for (const h of f.hunks) for (const r of h.rows) if (r[0] === "add") added.add(r[2]);
    html += '<div class="code" data-scroll tabindex="0" aria-label="Contents of ' + esc(file.path) + '"><div>' + highlight(text, lang).map((line, i) =>
      '<div class="ln' + (added.has(i + 1) ? " new" : "") + '"><i>' + (i + 1) + "</i><span>" + (line || " ") + "</span></div>").join("") + "</div></div>";
  } else html += '<p class="blank">' + (file.loading ? "Loading" : esc(file.error)) + "</p>";
  setPane("file:" + file.path, html);
}
function renderDiff() {
  const ws = view.workspace, files = parseDiff(ws.diff || ""), t = totals();
  let html = "";
  if (files.length) {
    html += '<div class="pane-bar"><span class="clip">' + plural(files.length, "changed file") + '</span><button class="btn" type="button" data-copy="workspace">Copy .patch</button></div>';
  } else if (!ws.patches.length) {
    setPane("diff", '<p class="blank">No edits yet. Changes the agent makes show up here as a unified diff.</p>');
    return;
  }
  html += '<div class="pane-scroll" data-scroll>' + files.map((f) =>
    '<section class="dfile"><header><span class="c-' + { M: "warn", A: "ok", D: "danger" }[f.status] + '">' + f.status + '</span><button class="clip" type="button" data-file="' + esc(f.path) + '" title="Open ' + esc(f.path) + '">' + esc(f.path) + "</button>" + delta(f.add, f.del) + "</header>" + diffCode(f) + "</section>").join("");
  if (ws.patches.length) {
    html += '<div class="group-title">Exported patches</div>' + ws.patches.map((p, i) =>
      '<div class="pane-bar" style="padding:0 0 0 8px"><span class="clip"><span class="mono">' + esc(p.name) + '</span> <span class="quiet">' + plural(p.files_changed, "file") + '</span></span><button class="btn bare" type="button" data-copy="' + i + '">Copy .patch</button></div>').join("");
  }
  setPane("diff", html + "</div>");
}
function facts(rows) {
  return '<dl class="facts">' + rows.map(([k, v]) => "<dt>" + k + '</dt><dd class="clip" title="' + esc(v) + '">' + esc(v) + "</dd>").join("") + "</dl>";
}
function bytes(n) { return n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB"; }
function renderRuntime() {
  const s = view.storage || {}, u = view.usage || {}, w = view.wake || {}, pool = view.wasmPool || {};
  const memory = (pool.memory || []).reduce((a, b) => a + b, 0);
  setPane("runtime", '<div class="pane-scroll" data-scroll><div class="group-title">Run</div>' + facts([
    ["Phase", view.active_phase], ["Run", view.active_run_id || "none"],
    ["Next wake", w.at ? new Date(w.at).toLocaleTimeString() : w.active ? "active now" : "none"],
    ["Model", health.model || "unknown"], ["Model calls", (u.model_calls || 0).toLocaleString()],
    ["Tokens in", (u.input_tokens || 0).toLocaleString()], ["Tokens out", (u.output_tokens || 0).toLocaleString()],
  ]) + '<div class="group-title">Durable Object SQLite</div>' + facts([
    ["Size", bytes(s.databaseSize || 0)], ["Log entries", (s.entries || 0).toLocaleString()],
    ["Records", (s.records || 0).toLocaleString()], ["Open records", (s.openRecords || 0).toLocaleString()],
  ]) + '<div class="group-title">Blood Wasm</div>' + facts([
    ["Engine", health.engine || "unknown"], ["Pooled instances", String(pool.pooled ?? 0)], ["Pool memory", bytes(memory)],
  ]) + '<div class="group-title">Live events, ' + socketState + "</div>" + (events.length
    ? '<div class="events">' + events.slice().reverse().map((e) => "<div><time>" + e.at.toTimeString().slice(0, 8) + "</time><span>" + esc(e.kind) + "</span><span>" +
      (e.chars ? e.chars.toLocaleString() + " chars" : e.n != null ? "#" + e.n : "") + "</span></div>").join("") + "</div>"
    : '<p class="note">Events appear here while a run is active.</p>') + "</div>");
}

/* Actions */
async function send(text) {
  text = text.trim();
  if (!text || sending) return;
  const steer = busy(), id = threadId;
  if (steer) queued.push({ text, after: view.messages.filter((m) => m.role === "steer").length });
  else sending = text;
  prompt.value = "";
  sizePrompt();
  $("sendBtn").disabled = true;
  renderHistory(); renderLive(); toEnd();
  const seq = live.seq;
  try {
    const res = await api(threadUrl("/messages"), { input: text, reasoning_effort: $("effort").value || null, when_busy: "steer" });
    sending = null;
    if (id === threadId) { applyView(res.view, seq); toEnd(); }
    refreshThreads();
  } catch (err) {
    sending = null;
    queued = queued.filter((q) => q.text !== text);
    if (id === threadId) { if (!prompt.value) prompt.value = text; sizePrompt(); renderHistory(); renderLive(); }
    toast(err.message);
  } finally { $("sendBtn").disabled = false; }
}
async function checkout(input) {
  const m = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/tree\/([^?#\s]+?))?\/?$/.exec(input.trim());
  if (!m) { toast("Enter a repository as owner/repo."); return; }
  if (checkingOut) return;
  checkingOut = m[1];
  syncCheckout();
  const id = threadId;
  try {
    const res = await api(threadUrl("/checkout"), { repo: m[1], ...(m[2] ? { git_ref: m[2] } : {}) });
    if (id === threadId) {
      file = null; filter = "";
      applyView(res.view, live.seq);
      for (const f of document.querySelectorAll("[data-checkout] input")) f.value = "";
      openSheet(null);
    }
    refreshThreads();
  } catch (err) { toast("Could not check out " + m[1] + ". " + err.message); }
  finally { checkingOut = ""; syncCheckout(); }
}
function syncCheckout() {
  for (const f of document.querySelectorAll("[data-checkout]")) {
    f.repo.disabled = f.lastElementChild.disabled = Boolean(checkingOut);
    f.lastElementChild.textContent = checkingOut ? "Checking out" : "Check out";
    if (checkingOut) f.repo.value = checkingOut;
  }
}
function switchThread(id) {
  threadId = id;
  store.set("dracula_coding_thread", id);
  view = null; file = null; filter = ""; sending = null; queued = []; events = []; reasoned = {}; run = null; retry = 0;
  live = { text: "", reasoning: "", seq: live.seq + 1 };
  shownHistory = shownPane = "";
  folds.clear();
  $("history").innerHTML = $("live").innerHTML = pane.innerHTML = "";
  openSheet(null);
  renderThreads();
  connect();
  refresh();
}
async function act(button, work) {
  button.disabled = true;
  const id = threadId;
  try { const next = await work(); if (id === threadId) applyView(next, live.seq); }
  catch (err) { toast(err.message); }
  finally { button.disabled = false; }
}

/* Panels: docked columns when wide, sheets when narrow */
let sheet = null, opener = null;
const closed = { rail: store.get("dracula_rail") === "closed", insp: store.get("dracula_inspector") === "closed" };
function syncPanels() {
  const docked = wide.matches;
  if (docked) sheet = null;
  app.classList.toggle("no-rail", closed.rail);
  app.classList.toggle("no-insp", closed.insp);
  app.classList.toggle("sheet-rail", sheet === "rail");
  app.classList.toggle("sheet-insp", sheet === "insp");
  for (const [name, button] of [["rail", $("railBtn")], ["insp", $("inspBtn")]]) {
    const open = docked ? !closed[name] : sheet === name;
    $(name).inert = !open;
    button.setAttribute("aria-expanded", String(open));
  }
  $("main").inert = Boolean(sheet);
}
function openSheet(name) {
  const was = sheet;
  if (name && !was) opener = document.activeElement;
  sheet = wide.matches ? null : name;
  syncPanels();
  if (sheet) $(sheet).querySelector("[data-close]").focus({ preventScroll: true });
  else if (was && opener) opener.focus({ preventScroll: true });
}
function togglePanel(name) {
  if (!wide.matches) { openSheet(sheet === name ? null : name); return; }
  closed[name] = !closed[name];
  store.set(name === "rail" ? "dracula_rail" : "dracula_inspector", closed[name] ? "closed" : "open");
  syncPanels();
}
function showPanel(name) { if (!wide.matches) openSheet(name); else if (closed[name]) togglePanel(name); }

/* Theme */
const SUN = '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="2.8"/><path d="M8 1.6v1.2M8 13.2v1.2M1.6 8h1.2M13.2 8h1.2M3.5 3.5l.8.8M11.7 11.7l.8.8M12.5 3.5l-.8.8M4.3 11.7l-.8.8"/></svg>';
const MOON = '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z"/></svg>';
function isDark() { const t = document.documentElement.dataset.theme; return t ? t === "dark" : systemDark.matches; }
function syncTheme() {
  const dark = isDark();
  $("themeBtn").innerHTML = dark ? SUN : MOON;
  $("themeBtn").setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  if (document.documentElement.dataset.theme) {
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = dark ? "#0f1216" : "#f4f7fb";
  }
}

/* Composer */
function sizePrompt() {
  prompt.style.height = "auto";
  prompt.style.height = prompt.scrollHeight + "px";
}
// iOS shrinks only the visual viewport when the keyboard opens, so the app follows it.
function fitKeyboard() {
  const v = window.visualViewport;
  const open = v && !wide.matches && v.scale < 1.05 && window.innerHeight - v.height > 120;
  app.classList.toggle("kb", Boolean(open));
  app.style.setProperty("--app-h", open ? v.height + "px" : "100dvh");
  app.style.setProperty("--app-top", open ? v.offsetTop + "px" : "0px");
}

/* Wiring */
document.addEventListener("toggle", (e) => { if (e.target.dataset && e.target.dataset.fold) folds.set(e.target.dataset.fold, e.target.open); }, true);
document.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "composer") send(prompt.value);
  else if (e.target.matches("[data-checkout]")) checkout(e.target.repo.value);
});
document.addEventListener("input", (e) => {
  if (e.target.id === "filter") { filter = e.target.value; renderFiles(); }
  else if (e.target === prompt) sizePrompt();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (e.target.id === "scrim") { openSheet(null); return; }
  if (!b) return;
  const d = b.dataset;
  if (d.thread) { if (d.thread !== threadId) switchThread(d.thread); else openSheet(null); }
  else if (d.repo) checkout(d.repo);
  else if (d.prompt) send(d.prompt);
  else if (d.file) openFile(d.file);
  else if (d.tab) { tab = d.tab; renderPane(); }
  else if (d.show) { tab = d.show; showPanel("insp"); renderPane(); }
  else if ("back" in d) { file = null; renderPane(); }
  else if ("close" in d) openSheet(null);
  else if (d.copy) copy(d.copy === "workspace" ? view.workspace.diff : view.workspace.patches[+d.copy].diff);
  else if (d.resolve) {
    for (const x of b.parentElement.querySelectorAll("[data-resolve]")) if (x !== b) x.disabled = true;
    act(b, () => api(runUrl(d.run, "resolve"), { call_id: d.call, resolution: { Approve: { "0": d.resolve === "yes" } } }))
      .then(() => { for (const x of document.querySelectorAll("[data-resolve]")) x.disabled = false; });
  }
  else if (d.revert) {
    // Reverting discards the edit, so the first press arms the button and the second one acts.
    if (!d.armed) {
      d.armed = "1"; b.textContent = "Discard edits";
      setTimeout(() => { if (b.isConnected && !b.disabled) { delete d.armed; b.textContent = "Revert"; } }, 4000);
      return;
    }
    const added = view.workspace.files.some((f) => f.path === d.revert && f.status === "added");
    act(b, async () => { const next = await api(threadUrl("/revert"), { path: d.revert }); if (added) file = null; return next; });
  }
  else if (b.id === "stopBtn") act(b, () => api(runUrl(view.active_run_id, "cancel"), {}));
  else if (b.id === "newThreadBtn") switchThread(newThreadId());
  else if (b.id === "railBtn") togglePanel("rail");
  else if (b.id === "inspBtn") togglePanel("insp");
  else if (b.id === "repoBtn") { showPanel("rail"); $("railRepo").focus({ preventScroll: true }); }
  else if (b.id === "themeBtn") {
    const next = isDark() ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    store.set("dracula_theme", next);
    syncTheme();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && sheet) openSheet(null);
  if (e.target === prompt && e.key === "Enter" && !e.isComposing) {
    // A touch keyboard has no Shift+Enter, so there Return adds a line and Send sends.
    if (e.metaKey || e.ctrlKey || (!e.shiftKey && !matchMedia("(pointer: coarse)").matches)) { e.preventDefault(); send(prompt.value); }
  }
  if (e.target.dataset && e.target.dataset.tab && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
    const order = ["files", "diff", "runtime"];
    tab = order[(order.indexOf(tab) + (e.key === "ArrowRight" ? 1 : 2)) % 3];
    renderPane();
    $("tab-" + tab).focus();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (!socket || socket.readyState > 1) { retry = 1; connect(); }
  refresh();
});
wide.addEventListener("change", () => { syncPanels(); fitKeyboard(); });
systemDark.addEventListener("change", syncTheme);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", fitKeyboard);
  window.visualViewport.addEventListener("scroll", fitKeyboard);
}
// The socket carries every change; this covers a run that moves while it is down.
setInterval(() => { if (busy() && socketState !== "connected" && !document.hidden) refresh(); }, 5000);

syncTheme();
syncPanels();
renderThreads();
connect();
refresh();
refreshThreads();
api("/api/health").then((h) => {
  health = h;
  $("model").textContent = (h.model || "").split("/").pop();
  $("model").title = h.model || "";
  if (tab === "runtime") renderPane();
}).catch(() => {});
`;
