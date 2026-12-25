// The coding agent workbench page: markup here, styles and client beside it.
// Markdown HTML, unified diffs and diff statistics are computed in Blood (`blood/view.blood`).
import { UI_CLIENT } from "./ui-client.ts";
import { UI_STYLES } from "./ui-styles.ts";

export const UI_HTML = /* html */ String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>Dracula coding agent</title>
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f4f7fb">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f1216">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='%23e8605b'%3E%3Cpath d='M1.5 3h6L4.9 13zM8.5 3h6l-3.4 10z'/%3E%3C/svg%3E">
<script>
// Applies a saved theme before first paint. Without one, CSS follows the system.
try { const t = localStorage.getItem("dracula_theme"); if (t === "light" || t === "dark") document.documentElement.dataset.theme = t; } catch {}
</script>
<style>${UI_STYLES}</style>
</head>
<body>
<div class="app" id="app">
  <aside class="rail" id="rail" aria-label="Repository and threads">
    <div class="rail-head">
      <div class="brand"><svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.5 3h6L4.9 13zM8.5 3h6l-3.4 10z"/></svg>Dracula</div>
      <button class="icon" id="themeBtn" type="button"></button>
      <button class="icon sheet-only" type="button" data-close aria-label="Close threads"><svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
    </div>
    <div class="section">
      <div class="section-title">Repository</div>
      <form class="checkout" data-checkout>
        <label class="sr" for="railRepo">Public GitHub repository</label>
        <input class="field" id="railRepo" name="repo" placeholder="owner/repo" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false">
        <button class="btn" type="submit">Check out</button>
      </form>
    </div>
    <div class="threads-head">
      <div class="section-title">Threads</div>
      <button class="btn bare" id="newThreadBtn" type="button"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>New thread</button>
    </div>
    <nav class="threads" id="threadList" aria-label="Threads"></nav>
  </aside>

  <main class="main" id="main">
    <header class="bar">
      <button class="icon" id="railBtn" type="button" aria-controls="rail" aria-label="Threads and repository"><svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6.2 3v10"/></svg></button>
      <button class="repo" id="repoBtn" type="button"><b class="clip" id="repoName">No repository</b><span class="clip" id="repoRef"></span></button>
      <div class="phase" id="phase" role="status"><i></i><span id="phaseText">Connecting</span></div>
      <button class="changes" id="inspBtn" type="button" aria-controls="insp" aria-label="Workspace inspector"><span class="count" id="changeCount"></span><span class="mono" id="changeDelta"></span><span class="label">Inspector</span><svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M9.8 3v10"/></svg></button>
    </header>
    <section class="log" id="log" aria-label="Conversation" tabindex="-1">
      <div class="column" id="history"></div>
      <div class="column" id="live"></div>
    </section>
    <footer class="composer">
      <form class="column" id="composer">
        <div class="box">
          <label class="sr" for="prompt">Message</label>
          <textarea id="prompt" rows="1" placeholder="Ask a question or request a change"></textarea>
          <div class="composer-bar">
            <label class="effort">Reasoning
              <select id="effort"><option value="">default</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>
            </label>
            <span class="model mono clip" id="model"></span>
            <button class="btn danger" id="stopBtn" type="button" hidden>Stop</button>
            <button class="btn primary" id="sendBtn" type="submit">Send</button>
          </div>
        </div>
      </form>
    </footer>
  </main>

  <div class="scrim" id="scrim"></div>
  <aside class="insp" id="insp" aria-label="Workspace inspector">
    <div class="insp-head">
      <div class="tabs" role="tablist" aria-label="Inspector">
        <button class="tab" role="tab" type="button" id="tab-files" data-tab="files" aria-controls="pane">Files</button>
        <button class="tab" role="tab" type="button" id="tab-diff" data-tab="diff" aria-controls="pane">Diff <span class="mono" id="diffDelta"></span></button>
        <button class="tab" role="tab" type="button" id="tab-runtime" data-tab="runtime" aria-controls="pane">Runtime</button>
      </div>
      <button class="icon sheet-only" type="button" data-close aria-label="Close inspector"><svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
    </div>
    <div class="pane" id="pane" role="tabpanel"></div>
  </aside>
  <div class="toast" id="toast" role="alert"></div>
</div>
<script type="module">${UI_CLIENT}</script>
</body>
</html>
`;
