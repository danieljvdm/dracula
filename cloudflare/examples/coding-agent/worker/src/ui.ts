// Clean developer-workbench UI for the Dracula Blood/Wasm Coding Agent.
// Assistant GFM Markdown HTML and unified diffs are computed natively inside Blood Wasm.
export const UI_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Dracula Coding Agent — Blood Wasm on Cloudflare DO</title>
<style>
  :root {
    --bg: #0b0d12;
    --surface: #11151d;
    --surface-2: #171c27;
    --border: rgba(255,255,255,0.08);
    --border-strong: rgba(255,255,255,0.16);
    --text: #e6ebf5;
    --muted: #8b95a7;
    --accent: #e14b6a;
    --accent-soft: rgba(225,75,106,0.14);
    --green: #3ddc97;
    --green-bg: rgba(61,220,151,0.12);
    --red: #ff6b7a;
    --red-bg: rgba(255,107,122,0.12);
    --blue: #6aa9ff;
    --amber: #f5b951;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; line-height: 1.5; }
  button, input, textarea, select { font: inherit; color: inherit; }
  .shell { display: grid; grid-template-columns: 272px minmax(0, 1fr) 400px; height: 100vh; overflow: hidden; }
  @media (max-width: 1120px) { .shell { grid-template-columns: 240px minmax(0, 1fr); } .inspector { display: none; } }

  .sidebar { background: var(--surface); border-right: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; }
  .brand { padding: 14px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .brand-title { font-weight: 650; font-size: 14px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; }
  .brand-dot { width: 8px; height: 8px; border-radius: 99px; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
  .btn { border: 1px solid var(--border-strong); background: var(--surface-2); padding: 6px 10px; border-radius: 7px; cursor: pointer; font-size: 12.5px; font-weight: 500; transition: background 120ms, border-color 120ms; }
  .btn:hover { background: #1e2534; border-color: rgba(255,255,255,0.24); }
  .btn-primary { background: var(--accent); border-color: transparent; color: #fff; }
  .btn-primary:hover { background: #ee5978; }
  .btn-danger { background: var(--red-bg); border-color: rgba(255,107,122,0.35); color: var(--red); }
  .btn-sm { padding: 4px 8px; font-size: 11.5px; }

  .checkout-box { padding: 12px 14px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
  .row { display: flex; gap: 6px; }
  .input { width: 100%; background: var(--bg); border: 1px solid var(--border-strong); border-radius: 7px; padding: 6px 9px; font-size: 12.5px; outline: none; }
  .input:focus { border-color: var(--accent); }
  .presets { display: flex; flex-wrap: wrap; gap: 5px; }
  .chip { font-family: var(--mono); font-size: 11px; padding: 3px 7px; border-radius: 99px; background: rgba(255,255,255,0.05); border: 1px solid var(--border); color: var(--muted); cursor: pointer; }
  .chip:hover { color: var(--text); border-color: var(--border-strong); }

  .threads { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
  .thread-item { padding: 9px 10px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; display: flex; flex-direction: column; gap: 3px; }
  .thread-item:hover { background: rgba(255,255,255,0.03); }
  .thread-item.active { background: var(--accent-soft); border-color: rgba(225,75,106,0.35); }
  .thread-title { font-size: 12.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .thread-meta { font-size: 11px; color: var(--muted); font-family: var(--mono); display: flex; justify-content: space-between; gap: 6px; }

  .main { display: flex; flex-direction: column; overflow: hidden; background: var(--bg); }
  .topbar { padding: 11px 18px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 12px; background: rgba(17,21,29,0.7); }
  .repo-pill { font-family: var(--mono); font-size: 12px; display: flex; align-items: center; gap: 8px; }
  .badge { font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 99px; border: 1px solid var(--border); color: var(--muted); }
  .badge.live { color: var(--green); border-color: rgba(61,220,151,0.35); background: var(--green-bg); }
  .badge.warn { color: var(--amber); border-color: rgba(245,185,81,0.4); background: rgba(245,185,81,0.12); }

  .chat { flex: 1; overflow-y: auto; padding: 20px 24px; display: flex; flex-direction: column; gap: 16px; }
  .empty { margin: auto; max-width: 560px; text-align: center; display: flex; flex-direction: column; gap: 12px; }
  .empty h2 { margin: 0; font-size: 18px; font-weight: 600; }
  .empty p { margin: 0; color: var(--muted); font-size: 13px; }
  .starters { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; text-align: left; margin-top: 6px; }
  .starter { padding: 10px 12px; border-radius: 9px; background: var(--surface); border: 1px solid var(--border); cursor: pointer; font-size: 12.5px; }
  .starter:hover { border-color: var(--border-strong); background: var(--surface-2); }

  .msg { max-width: 820px; width: 100%; }
  .msg.user { align-self: flex-end; max-width: 72%; background: var(--surface-2); border: 1px solid var(--border-strong); border-radius: 12px; padding: 10px 14px; white-space: pre-wrap; }
  .msg.steer { align-self: flex-end; max-width: 72%; background: rgba(106,169,255,0.12); border: 1px solid rgba(106,169,255,0.35); border-radius: 10px; padding: 8px 12px; font-size: 12.5px; }
  .msg.assistant { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px; }
  .msg.assistant :first-child { margin-top: 0; }
  .msg.assistant :last-child { margin-bottom: 0; }
  .msg.assistant pre { background: #090b10; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; overflow-x: auto; font-family: var(--mono); font-size: 12px; }
  .msg.assistant code { font-family: var(--mono); font-size: 12.5px; background: rgba(255,255,255,0.06); padding: 1px 4px; border-radius: 4px; }
  .msg.assistant pre code { background: none; padding: 0; }
  .msg.assistant table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
  .msg.assistant th, .msg.assistant td { border: 1px solid var(--border); padding: 6px 8px; text-align: left; }

  .tools-group { display: flex; flex-direction: column; gap: 6px; max-width: 820px; }
  details.tool-card { background: var(--surface); border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
  details.tool-card summary { list-style: none; padding: 7px 11px; cursor: pointer; display: flex; align-items: center; gap: 8px; font-family: var(--mono); font-size: 12px; color: var(--muted); }
  details.tool-card summary::-webkit-details-marker { display: none; }
  .tool-name { color: var(--blue); font-weight: 600; }
  .tool-card.err .tool-name { color: var(--red); }
  .tool-body { border-top: 1px solid var(--border); padding: 9px 11px; font-family: var(--mono); font-size: 11.5px; background: #090b10; white-space: pre-wrap; max-height: 260px; overflow: auto; color: #cfd7e6; }

  .approval-card { background: rgba(245,185,81,0.08); border: 1px solid rgba(245,185,81,0.4); border-radius: 10px; padding: 12px 14px; display: flex; align-items: center; justify-content: space-between; gap: 12px; max-width: 820px; }
  .reasoning-card { background: rgba(255,255,255,0.02); border: 1px dashed var(--border-strong); border-radius: 9px; padding: 8px 12px; font-size: 12px; color: var(--muted); font-family: var(--mono); white-space: pre-wrap; max-width: 820px; }

  .composer { border-top: 1px solid var(--border); padding: 12px 18px; background: var(--surface); display: flex; flex-direction: column; gap: 8px; }
  .composer textarea { width: 100%; min-height: 52px; max-height: 180px; resize: vertical; background: var(--bg); border: 1px solid var(--border-strong); border-radius: 9px; padding: 10px 12px; outline: none; }
  .composer textarea:focus { border-color: var(--accent); }
  .composer-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

  .inspector { background: var(--surface); border-left: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; }
  .tabs { display: flex; border-bottom: 1px solid var(--border); padding: 6px 8px; gap: 4px; }
  .tab { flex: 1; text-align: center; padding: 6px 8px; border-radius: 7px; cursor: pointer; font-size: 12px; font-weight: 500; color: var(--muted); border: 1px solid transparent; background: none; }
  .tab.active { color: var(--text); background: var(--surface-2); border-color: var(--border-strong); }
  .pane { flex: 1; overflow: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }

  .file-row { padding: 5px 8px; border-radius: 6px; font-family: var(--mono); font-size: 12px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .file-row:hover { background: rgba(255,255,255,0.05); }
  .file-row.selected { background: var(--accent-soft); }
  .st-m { color: var(--amber); font-weight: 700; }
  .st-a { color: var(--green); font-weight: 700; }
  .st-d { color: var(--red); font-weight: 700; }

  .code-viewer { background: #090b10; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: var(--mono); font-size: 11.5px; white-space: pre; overflow: auto; max-height: 45vh; }
  .diff-line { display: block; padding: 0 6px; font-family: var(--mono); font-size: 11.5px; white-space: pre; }
  .diff-add { background: var(--green-bg); color: var(--green); }
  .diff-del { background: var(--red-bg); color: var(--red); }
  .diff-hunk { color: var(--blue); background: rgba(106,169,255,0.08); }
  .stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .stat { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px; }
  .stat-val { font-family: var(--mono); font-size: 15px; font-weight: 650; }
  .ws-log { background: #090b10; border: 1px solid var(--border); border-radius: 8px; padding: 8px; font-family: var(--mono); font-size: 11px; color: var(--muted); max-height: 220px; overflow: auto; white-space: pre-wrap; }
</style>
</head>
<body>
<div class="shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-title"><span class="brand-dot"></span> Dracula Coding</div>
      <button class="btn btn-sm" id="newThreadBtn">+ New</button>
    </div>
    <div class="checkout-box">
      <div class="label">Public GitHub Checkout</div>
      <div class="row">
        <input class="input" id="repoInput" placeholder="owner/repo" value="danieljvdm/dracula" />
        <button class="btn btn-primary btn-sm" id="checkoutBtn">Clone</button>
      </div>
      <div class="presets">
        <span class="chip" data-repo="danieljvdm/dracula">danieljvdm/dracula</span>
        <span class="chip" data-repo="anomalyco/blood">anomalyco/blood</span>
        <span class="chip" data-repo="honojs/hono">honojs/hono</span>
      </div>
    </div>
    <div class="threads" id="threadList"></div>
  </aside>

  <main class="main">
    <header class="topbar">
      <div class="repo-pill">
        <span id="repoHeader">No repo checked out</span>
        <span class="badge" id="phaseBadge">idle</span>
      </div>
      <div class="row" style="align-items:center">
        <span class="badge" id="modelBadge">blood-wasm32</span>
        <button class="btn btn-sm btn-danger" id="stopBtn" style="display:none">Stop</button>
      </div>
    </header>
    <section class="chat" id="chat"></section>
    <footer class="composer">
      <textarea id="promptInput" placeholder="Ask Dracula to inspect a repo, delegate to scout, edit code, or export a patch…"></textarea>
      <div class="composer-bar">
        <div class="row" style="align-items:center">
          <span class="label">Reasoning</span>
          <select id="effortSelect" class="input" style="width:auto;padding:3px 7px">
            <option value="">default</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select>
        </div>
        <button class="btn btn-primary" id="sendBtn">Send</button>
      </div>
    </footer>
  </main>

  <aside class="inspector">
    <div class="tabs">
      <button class="tab active" data-tab="files">Files</button>
      <button class="tab" data-tab="diff" id="diffTab">Diff</button>
      <button class="tab" data-tab="runtime">Runtime</button>
    </div>
    <div class="pane" id="inspectorPane"></div>
  </aside>
</div>

<script>
let threadId = localStorage.getItem("dracula_coding_thread") || ("code-" + Math.random().toString(36).slice(2, 8));
localStorage.setItem("dracula_coding_thread", threadId);

let currentView = null;
let activeTab = "files";
let selectedFile = null;
let selectedFileData = null;
let fileFilter = "";
let liveText = "";
let liveReasoning = "";
let ws = null;
let wsLines = [];

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c]));
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function connectWs() {
  if (ws) { try { ws.close(); } catch {} }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(proto + "//" + location.host + "/api/threads/" + encodeURIComponent(threadId) + "/live");
  ws.onmessage = (ev) => {
    wsLines.push(ev.data);
    if (wsLines.length > 60) wsLines.shift();
    try {
      const msg = JSON.parse(ev.data);
      const e = msg.event || {};
      if (e.kind === "text_delta" && e.text) { liveText += e.text; renderChat(); }
      else if (e.kind === "reasoning_delta" && e.text) { liveReasoning += e.text; renderChat(); }
      else if (e.kind === "committed" || e.kind === "settled" || e.kind === "workspace_updated" || e.kind === "cancelled") {
        if (e.kind === "settled" || e.kind === "cancelled") { liveText = ""; liveReasoning = ""; }
        refreshView();
      }
      if (activeTab === "runtime") renderInspector();
    } catch {}
  };
}

async function refreshThreads() {
  const data = await api("/api/threads");
  const el = $("threadList");
  el.innerHTML = (data.threads || []).map((t) => \`
    <div class="thread-item \${t.id === threadId ? "active" : ""}" data-id="\${esc(t.id)}">
      <div class="thread-title">\${esc(t.title || t.id)}</div>
      <div class="thread-meta"><span>\${esc(t.repo || "no repo")}</span><span>\${esc(t.status)}</span></div>
    </div>
  \`).join("");
  el.querySelectorAll(".thread-item").forEach((node) => {
    node.onclick = () => {
      threadId = node.dataset.id;
      localStorage.setItem("dracula_coding_thread", threadId);
      selectedFile = null; selectedFileData = null; liveText = ""; liveReasoning = "";
      connectWs();
      refreshView();
      refreshThreads();
    };
  });
}

async function refreshView() {
  currentView = await api("/api/threads/" + encodeURIComponent(threadId) + "/view");
  const meta = currentView.workspace?.meta;
  $("repoHeader").textContent = meta
    ? meta.owner + "/" + meta.repo + " @ " + meta.git_ref + " (" + String(meta.sha || "").slice(0, 7) + ")"
    : "No repo checked out";
  const phase = currentView.active_phase || "idle";
  const pb = $("phaseBadge");
  pb.textContent = phase;
  pb.className = "badge " + (phase === "waiting_approval" ? "warn" : phase !== "idle" && phase !== "completed" ? "live" : "");
  $("stopBtn").style.display = currentView.active_run_id && phase !== "idle" && phase !== "completed" ? "inline-block" : "none";
  const modCount = currentView.workspace?.modified_count || 0;
  $("diffTab").textContent = modCount > 0 ? "Diff (" + modCount + ")" : "Diff";
  $("sendBtn").textContent = currentView.active_run_id && phase !== "idle" && phase !== "completed" ? "Steer" : "Send";
  renderChat();
  renderInspector();
}

function renderChat() {
  const chat = $("chat");
  const msgs = currentView?.messages || [];
  if (msgs.length === 0 && !liveText && !liveReasoning) {
    chat.innerHTML = \`
      <div class="empty">
        <h2>Dracula Coding Agent (Blood Wasm)</h2>
        <p>Durable engine, virtual Git workspace, grep, surgical edits, unified diffs, scout subagent, and GFM Markdown — all running inside Blood WebAssembly on a Cloudflare Durable Object.</p>
        <div class="starters">
          <div class="starter" data-p="Check out danieljvdm/dracula and use scout to summarize how checkpoints and recovery work.">Inspect danieljvdm/dracula with scout</div>
          <div class="starter" data-p="Check out danieljvdm/dracula, read README.md, and propose a crisp improvement using edit_file, then show git_diff.">Edit README.md and inspect Blood git_diff</div>
          <div class="starter" data-p="Use tool_search to load GitHub PR tools and list open PRs on anomalyco/blood.">Discover deferred PR tools via tool_search</div>
          <div class="starter" data-p="Use tool_search to load export_patch and export my current workspace edits as demo.patch.">Test human approval gate (export_patch)</div>
        </div>
      </div>\`;
    chat.querySelectorAll(".starter").forEach((s) => {
      s.onclick = () => { $("promptInput").value = s.dataset.p; sendMessage(); };
    });
    return;
  }

  let html = "";
  for (const m of msgs) {
    if (m.role === "user") {
      html += \`<div class="msg user">\${esc(m.text)}</div>\`;
    } else if (m.role === "steer") {
      html += \`<div class="msg steer"><strong>Steer:</strong> \${esc(m.text)}</div>\`;
    } else if (m.role === "assistant") {
      html += \`<div class="msg assistant">\${m.html || esc(m.text)}</div>\`;
    } else if (m.role === "tools") {
      html += '<div class="tools-group">' + (m.tools || []).map((t) => \`
        <details class="tool-card \${t.is_error ? "err" : ""}">
          <summary><span class="tool-name">\${esc(t.name)}</span><span>\${esc((t.arguments || "").slice(0, 90))}</span></summary>
          <div class="tool-body">\${esc(t.result_text || "(pending)")}</div>
        </details>
      \`).join("") + "</div>";
    }
  }
  for (const ap of currentView?.pending_approvals || []) {
    html += \`
      <div class="approval-card">
        <div>
          <div style="font-weight:600;color:var(--amber)">Approval required: <code>\${esc(ap.tool_name)}</code></div>
          <div style="font-family:var(--mono);font-size:11.5px;color:var(--muted);margin-top:3px">\${esc(ap.arguments)}</div>
        </div>
        <div class="row">
          <button class="btn btn-primary btn-sm" onclick="resolveApproval('\${esc(ap.run_id)}','\${esc(ap.call_id)}',true)">Approve</button>
          <button class="btn btn-danger btn-sm" onclick="resolveApproval('\${esc(ap.run_id)}','\${esc(ap.call_id)}',false)">Deny</button>
        </div>
      </div>\`;
  }
  if (liveReasoning) html += \`<div class="reasoning-card">Thinking…\n\${esc(liveReasoning)}</div>\`;
  if (liveText) html += \`<div class="msg assistant" style="white-space:pre-wrap">\${esc(liveText)}</div>\`;
  chat.innerHTML = html;
  chat.scrollTop = chat.scrollHeight;
}

function renderDiffHtml(diffText) {
  if (!diffText) return '<div style="color:var(--muted);font-size:12.5px">No workspace edits yet.</div>';
  return '<div class="code-viewer" style="padding:8px 0">' + diffText.split("\n").map((line) => {
    let cls = "diff-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls += " diff-add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls += " diff-del";
    else if (line.startsWith("@@")) cls += " diff-hunk";
    return \`<span class="\${cls}">\${esc(line)}</span>\`;
  }).join("") + "</div>";
}

function renderInspector() {
  const pane = $("inspectorPane");
  const wsData = currentView?.workspace;
  if (activeTab === "files") {
    const files = (wsData?.files || []).filter((f) => !fileFilter || f.path.toLowerCase().includes(fileFilter.toLowerCase()));
    let html = \`<input class="input" id="fileFilterInput" placeholder="Filter \${wsData?.total_files || 0} files…" value="\${esc(fileFilter)}" />\`;
    if (selectedFileData) {
      html += \`
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span style="font-family:var(--mono);font-size:12px">\${esc(selectedFileData.path)}</span>
          <div class="row">
            \${selectedFileData.modified ? \`<button class="btn btn-sm btn-danger" id="revertFileBtn">Revert</button>\` : ""}
            <button class="btn btn-sm" id="closeFileBtn">Close</button>
          </div>
        </div>
        <div class="code-viewer">\${esc(selectedFileData.content)}</div>\`;
    }
    html += files.length === 0
      ? '<div style="color:var(--muted);font-size:12.5px">Check out a public GitHub repo to browse files.</div>'
      : '<div>' + files.map((f) => {
          const tag = f.status === "modified" ? '<span class="st-m">M</span>'
            : f.status === "added" ? '<span class="st-a">A</span>'
            : f.status === "deleted" ? '<span class="st-d">D</span>' : "";
          return \`<div class="file-row \${selectedFile === f.path ? "selected" : ""}" data-path="\${esc(f.path)}">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${esc(f.path)}</span>
            <span>\${tag}</span>
          </div>\`;
        }).join("") + "</div>";
    pane.innerHTML = html;
    const ff = $("fileFilterInput");
    if (ff) ff.oninput = () => { fileFilter = ff.value; renderInspector(); };
    if ($("closeFileBtn")) $("closeFileBtn").onclick = () => { selectedFile = null; selectedFileData = null; renderInspector(); };
    if ($("revertFileBtn")) $("revertFileBtn").onclick = async () => {
      await api("/api/threads/" + encodeURIComponent(threadId) + "/revert", { method: "POST", body: JSON.stringify({ path: selectedFile }) });
      selectedFileData = await api("/api/threads/" + encodeURIComponent(threadId) + "/file?path=" + encodeURIComponent(selectedFile));
      await refreshView();
    };
    pane.querySelectorAll(".file-row").forEach((row) => {
      row.onclick = async () => {
        selectedFile = row.dataset.path;
        selectedFileData = await api("/api/threads/" + encodeURIComponent(threadId) + "/file?path=" + encodeURIComponent(selectedFile));
        renderInspector();
      };
    });
  } else if (activeTab === "diff") {
    const diff = wsData?.diff || "";
    const patches = wsData?.patches || [];
    let html = \`<div class="row" style="justify-content:space-between;align-items:center">
      <span class="label">Unified Diff (Blood Wasm)</span>
      \${diff ? '<button class="btn btn-sm" id="copyDiffBtn">Copy .patch</button>' : ""}
    </div>\` + renderDiffHtml(diff);
    if (patches.length > 0) {
      html += '<div class="label" style="margin-top:8px">Approved Patch Exports</div>' + patches.map((p) => \`
        <div class="stat"><div style="font-family:var(--mono);font-size:12px">\${esc(p.name)}</div>
        <div style="color:var(--muted);font-size:11px">\${esc(p.repo)} · \${p.files_changed} file(s)</div></div>
      \`).join("");
    }
    pane.innerHTML = html;
    if ($("copyDiffBtn")) $("copyDiffBtn").onclick = () => navigator.clipboard.writeText(diff);
  } else {
    const st = currentView?.storage || {};
    pane.innerHTML = \`
      <div class="stat-grid">
        <div class="stat"><div class="label">DO SQLite</div><div class="stat-val">\${((st.databaseSize || 0)/1024).toFixed(1)} KB</div></div>
        <div class="stat"><div class="label">Entries</div><div class="stat-val">\${st.entries || 0}</div></div>
        <div class="stat"><div class="label">Open Records</div><div class="stat-val">\${st.openRecords || 0} / \${st.records || 0}</div></div>
        <div class="stat"><div class="label">Wasm Pool</div><div class="stat-val">\${currentView?.wasmPool?.pooled ?? 0}</div></div>
      </div>
      <div class="label">Live WebSocket Events</div>
      <div class="ws-log">\${esc(wsLines.join("\n") || "Connected…")}</div>\`;
  }
}

window.resolveApproval = async (runId, callId, approved) => {
  await api("/api/threads/" + encodeURIComponent(threadId) + "/runs/" + encodeURIComponent(runId) + "/resolve", {
    method: "POST",
    body: JSON.stringify({ call_id: callId, resolution: { Approve: { "0": approved } } }),
  });
  await refreshView();
};

async function sendMessage() {
  const input = $("promptInput").value.trim();
  if (!input) return;
  $("promptInput").value = "";
  liveText = ""; liveReasoning = "";
  const effort = $("effortSelect").value || null;
  await api("/api/threads/" + encodeURIComponent(threadId) + "/messages", {
    method: "POST",
    body: JSON.stringify({ input, reasoning_effort: effort, when_busy: "steer" }),
  });
  await refreshView();
  await refreshThreads();
}

async function doCheckout(repo) {
  const target = (repo || $("repoInput").value).trim();
  if (!target) return;
  $("checkoutBtn").disabled = true;
  $("checkoutBtn").textContent = "Cloning…";
  try {
    await api("/api/threads/" + encodeURIComponent(threadId) + "/checkout", {
      method: "POST",
      body: JSON.stringify({ repo: target }),
    });
    selectedFile = null; selectedFileData = null;
    await refreshView();
    await refreshThreads();
  } catch (err) {
    alert(err.message);
  } finally {
    $("checkoutBtn").disabled = false;
    $("checkoutBtn").textContent = "Clone";
  }
}

$("sendBtn").onclick = sendMessage;
$("promptInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});
$("checkoutBtn").onclick = () => doCheckout();
document.querySelectorAll(".chip").forEach((c) => {
  c.onclick = () => { $("repoInput").value = c.dataset.repo; doCheckout(c.dataset.repo); };
});
$("newThreadBtn").onclick = () => {
  threadId = "code-" + Math.random().toString(36).slice(2, 8);
  localStorage.setItem("dracula_coding_thread", threadId);
  selectedFile = null; selectedFileData = null; liveText = ""; liveReasoning = ""; wsLines = [];
  connectWs();
  refreshView();
  refreshThreads();
};
$("stopBtn").onclick = async () => {
  if (!currentView?.active_run_id) return;
  await api("/api/threads/" + encodeURIComponent(threadId) + "/runs/" + encodeURIComponent(currentView.active_run_id) + "/cancel", { method: "POST" });
  await refreshView();
};
document.querySelectorAll(".tab").forEach((t) => {
  t.onclick = () => {
    activeTab = t.dataset.tab;
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    renderInspector();
  };
});

(async () => {
  try {
    const h = await api("/api/health");
    $("modelBadge").textContent = h.model || "blood-wasm32";
  } catch {}
  connectWs();
  await refreshThreads();
  await refreshView();
})();
</script>
</body>
</html>
`;
