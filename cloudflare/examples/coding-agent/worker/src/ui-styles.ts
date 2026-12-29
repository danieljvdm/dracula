// Workbench styles on Blood's official theme tokens.
export const UI_STYLES = String.raw`
/* Blood's official theme (ui.tokens): five surfaces 0.03 L apart at hue 255, three greys, one
   accent, and Ok, Warn and Danger at one lightness. Each token is light first, then dark. */
:root {
  color-scheme: light dark;
  --sunken: light-dark(#ffffff, #080b0f);
  --base: light-dark(#f4f7fb, #0f1216);
  --raised: light-dark(#ebeff4, #15191e);
  --overlay: light-dark(#e2e7ed, #1d2126);
  --selected: light-dark(#d4dbe5, #232930);
  --text: light-dark(#1e2227, #dee2e7);
  --quiet: light-dark(#4e5359, #9a9fa6);
  --faint: #73787f;
  --accent: light-dark(#c52b30, #e8605b);
  --link: light-dark(#215da5, #93baed);
  --ok: light-dark(#206b38, #7ccd8e);
  --warn: light-dark(#7e4f04, #e0ae57);
  --danger: light-dark(#8e3e3a, #fb9890);
  --ok-ground: color-mix(in oklab, var(--ok) 11%, var(--sunken));
  --danger-ground: color-mix(in oklab, var(--danger) 11%, var(--sunken));
  --hunk-ground: color-mix(in oklab, var(--link) 9%, var(--sunken));
  --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, "Cascadia Code", Menlo, Consolas, monospace;
  --safe-t: env(safe-area-inset-top, 0px);
  --safe-b: env(safe-area-inset-bottom, 0px);
  --safe-l: env(safe-area-inset-left, 0px);
  --safe-r: env(safe-area-inset-right, 0px);
  --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }

*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; overscroll-behavior: none; }
body {
  background: var(--base); color: var(--text);
  font: 400 15px/1.6 var(--sans);
  -webkit-text-size-adjust: 100%; text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent;
}
h1, h2, h3, h4, p { margin: 0; }
button, input, textarea, select { font: inherit; color: inherit; margin: 0; }
button { background: none; border: 0; padding: 0; cursor: pointer; text-align: inherit; }
button:disabled { cursor: default; opacity: 0.55; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
svg { display: block; flex: none; }
[hidden] { display: none !important; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
::selection { background: color-mix(in oklab, var(--link) 32%, transparent); }
* { scrollbar-width: thin; scrollbar-color: var(--selected) transparent; }

.mono { font-family: var(--mono); font-size: 0.86em; font-variant-numeric: tabular-nums; }
.quiet { color: var(--quiet); }
.c-ok { color: var(--ok); } .c-warn { color: var(--warn); } .c-danger { color: var(--danger); } .c-link { color: var(--link); }
.clip { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex: none;
  min-height: 32px; padding: 0 12px; border-radius: 6px; white-space: nowrap;
  background: var(--selected); font-size: 13px; font-weight: 550; line-height: 1;
}
.btn.primary { background: var(--accent); color: var(--sunken); font-weight: 650; }
.btn.danger { color: var(--danger); }
.btn.bare { background: none; }
.icon { display: inline-grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: 6px; color: var(--quiet); }

/* Regions */
.app {
  position: fixed; left: 0; top: var(--app-top, 0px); width: 100%; height: var(--app-h, 100dvh);
  display: grid; grid-template-rows: minmax(0, 1fr);
  grid-template-columns: clamp(232px, 18vw, 272px) minmax(0, 1fr) clamp(344px, 33vw, 560px);
}
.app.no-rail { grid-template-columns: 0 minmax(0, 1fr) clamp(344px, 33vw, 560px); }
.app.no-insp { grid-template-columns: clamp(232px, 18vw, 272px) minmax(0, 1fr) 0; }
.app.no-rail.no-insp { grid-template-columns: 0 minmax(0, 1fr) 0; }
.rail { grid-column: 1; }
.main { grid-column: 2; }
.insp { grid-column: 3; }
.rail, .insp { background: var(--raised); min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.main { min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--base); }
.scrim { display: none; }
.sheet-only { display: none; }

/* Rail */
.rail-head { display: flex; align-items: center; gap: 4px; height: 52px; padding: 0 10px 0 16px; flex: none; }
.brand { display: flex; align-items: center; gap: 9px; margin-right: auto; font-size: 15px; font-weight: 650; letter-spacing: -0.01em; }
.brand svg { color: var(--accent); }
.section { padding: 8px 16px 16px; flex: none; }
.section-title { font-size: 13px; font-weight: 600; line-height: 32px; color: var(--quiet); }
.field {
  width: 100%; min-width: 0; height: 34px; padding: 0 10px; border: 0; border-radius: 6px;
  background: var(--overlay); font-size: 13px; outline-offset: 0;
}
.field::placeholder, .composer textarea::placeholder { color: var(--quiet); opacity: 1; }
.checkout { display: flex; gap: 6px; }
.checkout .field { font-family: var(--mono); font-size: 12.5px; }
.checkout .btn { min-height: 34px; }
.presets { display: flex; flex-direction: column; margin: 6px -8px 0; }
.preset { padding: 4px 8px; border-radius: 6px; font-family: var(--mono); font-size: 12.5px; color: var(--quiet); }
.threads-head { display: flex; align-items: center; justify-content: space-between; padding: 0 10px 4px 16px; flex: none; }
.threads { flex: 1; min-height: 0; overflow-y: auto; padding: 0 8px calc(12px + var(--safe-b)); }
.thread { position: relative; display: block; width: 100%; padding: 7px 10px 8px 14px; border-radius: 6px; line-height: 1.4; }
.thread b { display: block; font-size: 13.5px; font-weight: 450; }
.thread small { display: flex; gap: 8px; justify-content: space-between; font-family: var(--mono); font-size: 11.5px; font-variant-numeric: tabular-nums; color: var(--quiet); }
.thread[aria-current] { background: var(--selected); }
.thread[aria-current] b { font-weight: 650; }
.thread[aria-current]::before { content: ""; position: absolute; left: 5px; top: 12px; width: 3px; height: 12px; border-radius: 2px; background: var(--accent); }

/* Header */
.bar { display: flex; align-items: center; gap: 6px; height: 52px; padding: 0 12px; flex: none; }
.repo { position: relative; top: 1px; display: flex; align-items: baseline; gap: 10px; min-width: 0; padding: 4px 8px; border-radius: 6px; font-family: var(--mono); font-size: 13px; font-variant-numeric: tabular-nums; line-height: 1.5; }
.repo b { font-weight: 600; }
.repo span { color: var(--quiet); font-size: 12px; flex-shrink: 3; }
.phase { display: inline-flex; align-items: center; gap: 7px; margin-right: auto; flex: none; font-size: 13px; color: var(--quiet); white-space: nowrap; }
.phase i { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); }
.phase.busy { color: var(--link); } .phase.busy i { background: var(--link); animation: breathe 1.6s ease-in-out infinite; }
.phase.warn { color: var(--warn); } .phase.warn i { background: var(--warn); }
.phase.danger { color: var(--danger); } .phase.danger i { background: var(--danger); }
@keyframes breathe { 50% { opacity: 0.35; } }
.changes { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; padding: 0 8px; border-radius: 6px; font-size: 13px; color: var(--quiet); flex: none; }
.changes .mono { display: inline-flex; gap: 6px; font-size: 12px; }
.app:not(.no-insp) .changes .mono { display: none; }
.count { display: none; }

/* Conversation: one listing with a numbered gutter, not a stack of bubbles */
.log { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; padding: 12px 0 28px; }
.column { width: 100%; max-width: 52rem; margin: 0 auto; padding: 0 28px 0 16px; }
.entry { display: grid; grid-template-columns: 32px minmax(0, 1fr); column-gap: 12px; margin-top: 18px; }
.entry > .no { padding-top: 5px; text-align: right; font: 400 11.5px/19px var(--mono); font-variant-numeric: tabular-nums; color: var(--faint); user-select: none; }
.entry.prompt { margin-top: 34px; }
.log .column:first-child > .entry:first-child { margin-top: 8px; }
.entry.prompt > .no { padding-top: 13px; color: var(--accent); font-weight: 700; }
.prompt-text { padding: 9px 14px 10px; border-radius: 6px; background: var(--raised); font-weight: 550; white-space: pre-wrap; overflow-wrap: anywhere; }
.steer-text { padding: 3px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.steer-text em { font-style: normal; color: var(--link); font-weight: 600; margin-right: 6px; }

.prose { overflow-wrap: anywhere; min-width: 0; }
.prose > * + * { margin-top: 0.8em; }
.prose h1, .prose h2, .prose h3, .prose h4 { line-height: 1.3; font-weight: 650; letter-spacing: -0.012em; text-wrap: balance; }
.prose h1 { font-size: 20px; } .prose h2 { font-size: 18px; } .prose h3 { font-size: 16px; } .prose h4 { font-size: 15px; }
.prose > * + :is(h1, h2, h3, h4) { margin-top: 1.5em; }
.prose > :is(h1, h2, h3, h4) + * { margin-top: 0.45em; }
.prose p, .prose li { max-width: 74ch; }
.prose ul, .prose ol { margin-bottom: 0; padding-left: 1.4em; }
.prose li + li, .prose li > :is(ul, ol) { margin-top: 0.3em; }
.prose li::marker { color: var(--faint); }
.prose li p { margin: 0; }
.prose a { color: var(--link); text-decoration-thickness: 1px; text-underline-offset: 3px; }
.prose code { font-family: var(--mono); font-size: 0.87em; padding: 0.1em 0.32em; border-radius: 4px; background: var(--raised); }
.prose pre { margin-bottom: 0; padding: 12px 14px; border-radius: 6px; background: var(--sunken); overflow-x: auto; overflow-wrap: normal; font: 400 12.5px/1.6 var(--mono); tab-size: 4; }
.prose pre code { padding: 0; background: none; font-size: inherit; }
.prose blockquote { margin-inline: 0; margin-bottom: 0; padding-left: 14px; box-shadow: inset 2px 0 var(--selected); color: var(--quiet); }
.prose hr { border: 0; height: 1px; background: var(--selected); }
.prose img { max-width: 100%; }
.prose table { display: block; width: max-content; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: 13.5px; line-height: 1.45; font-variant-numeric: tabular-nums; overflow-wrap: normal; }
.prose th { text-align: left; font-weight: 600; color: var(--quiet); }
.prose th, .prose td { padding: 6px 20px 6px 0; vertical-align: top; }
.prose tbody tr { box-shadow: inset 0 1px var(--overlay); }
.streaming { white-space: pre-wrap; }

/* Tool calls */
.calls { margin-left: -8px; }
.calls > summary, .thought > summary { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 6px; font-size: 13px; color: var(--quiet); }
.thought { margin-left: -8px; }
.chev { transition: transform 140ms var(--ease); color: var(--faint); }
details[open] > summary > .chev { transform: rotate(90deg); }
.call > summary { display: flex; align-items: center; gap: 10px; min-height: 28px; padding: 0 8px; border-radius: 6px; font-family: var(--mono); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.call .name { color: var(--link); flex: none; }
.call .arg { color: var(--quiet); flex: 1; }
.call .res { color: var(--faint); flex: none; display: inline-flex; gap: 6px; }
.call.err .name, .call.err .res { color: var(--danger); }
.call-body { margin: 4px 0 10px 28px; border-radius: 6px; background: var(--sunken); overflow: hidden; }
.call-body pre { margin: 0; padding: 10px 12px; max-height: 320px; overflow: auto; font: 400 12px/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.call-body pre.args { color: var(--quiet); padding-bottom: 0; }
.call-body .code { max-height: 360px; }
.thought-body { margin: 4px 0 0 8px; max-height: 280px; overflow: auto; padding: 10px 14px; border-radius: 6px; background: var(--raised); font-size: 13.5px; line-height: 1.6; color: var(--quiet); white-space: pre-wrap; overflow-wrap: anywhere; }

/* Approval */
.approval { padding: 14px 16px; border-radius: 8px; background: var(--overlay); }
.approval h3 { font-size: 15px; font-weight: 650; }
.approval h3 code { font-family: var(--mono); font-size: 0.92em; color: var(--warn); }
.approval p { margin-top: 2px; font-size: 13.5px; color: var(--quiet); }
.approval pre { margin: 10px 0 0; padding: 8px 12px; border-radius: 6px; background: var(--sunken); font: 400 12px/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.actions .spacer { margin-left: auto; }

/* Start */
.start { max-width: 52rem; margin: 0 auto; padding: clamp(24px, 11vh, 120px) 28px 0 60px; }
.start h1 { font-size: 24px; line-height: 1.25; font-weight: 650; letter-spacing: -0.02em; text-wrap: balance; }
.start > p { margin-top: 8px; color: var(--quiet); max-width: 56ch; }
.start .checkout { margin-top: 20px; }
.start .field { height: 42px; padding: 0 14px; font-size: 14px; background: var(--overlay); }
.start .checkout .btn { min-height: 42px; padding: 0 16px; font-size: 14px; }
.start .presets { flex-direction: row; flex-wrap: wrap; margin: 8px -8px 0; }
.start h2 { margin-top: 36px; font-size: 13px; font-weight: 600; color: var(--quiet); }
.starters { margin: 6px -12px 0; }
.starter { display: block; width: 100%; padding: 9px 12px; border-radius: 6px; line-height: 1.45; }

/* Composer */
.composer { flex: none; padding: 0 0 16px; }
.box { background: var(--overlay); border-radius: 10px; margin-left: 44px; }
.box:focus-within { box-shadow: inset 0 0 0 1.5px var(--selected), 0 0 0 0 transparent; }
.composer textarea { display: block; width: 100%; min-height: 48px; max-height: 38vh; padding: 12px 14px 4px; border: 0; resize: none; background: none; outline: none; line-height: 1.5; caret-color: var(--accent); }
.composer-bar { display: flex; align-items: center; gap: 8px; padding: 6px 8px 8px 14px; }
.effort { position: relative; display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--quiet); border-radius: 6px; }
.effort select { appearance: none; border: 0; background: none; padding: 6px 20px 6px 0; font-size: 13px; color: var(--text); border-radius: 4px; }
.effort select option { background: var(--overlay); color: var(--text); }
.effort svg { position: absolute; right: 3px; pointer-events: none; transform: rotate(90deg); }
.composer-bar .model { flex: 1; text-align: right; color: var(--quiet); font-size: 12px; padding-right: 6px; }

/* Inspector */
.insp-head { display: flex; align-items: center; gap: 4px; height: 52px; padding: 0 10px; flex: none; }
.tabs { display: flex; gap: 2px; margin-right: auto; }
.tab { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 11px; border-radius: 6px; font-size: 13px; color: var(--quiet); }
.tab[aria-selected="true"] { background: var(--selected); color: var(--text); font-weight: 650; }
.tab .mono { font-size: 11.5px; display: inline-flex; gap: 5px; font-weight: 500; }
.pane { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.pane-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 0 8px calc(16px + var(--safe-b)); }
.pane-bar { display: flex; align-items: center; gap: 6px; min-height: 40px; padding: 0 10px 8px 16px; flex: none; font-size: 13px; }
.pane-bar > .clip { flex: 1; }
.pane-filter { padding: 0 10px 8px; flex: none; }
.blank { padding: 20px 16px; font-size: 14px; color: var(--quiet); max-width: 44ch; }
.note { padding: 10px 8px; font-size: 13px; color: var(--quiet); }
.group-title { padding: 10px 8px 4px; font-size: 13px; font-weight: 600; color: var(--quiet); }

.file, .dir > summary { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 27px; padding: 0 8px; border-radius: 5px; font-family: var(--mono); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.dir > summary { color: var(--quiet); }
.dir > div { padding-left: 14px; }
.file .clip { flex: 1; }
.file.leaf { padding-left: 25px; }
.file .st { flex: none; width: 10px; font-weight: 700; }
.file .st + .clip { direction: ltr; }
.file .delta { display: inline-flex; gap: 6px; font-size: 11.5px; flex: none; }

.code { background: var(--sunken); overflow: auto; font: 400 12px/1.65 var(--mono); font-variant-numeric: tabular-nums; tab-size: 4; }
.code > div { display: inline-block; min-width: 100%; vertical-align: top; }
.pane .code { flex: 1; min-height: 0; padding: 8px 0 calc(16px + var(--safe-b)); overscroll-behavior: contain; }
.ln { display: flex; white-space: pre; }
.ln > i { position: sticky; left: 0; flex: none; width: 5ch; padding-right: 1.2ch; box-sizing: content-box; text-align: right; font-style: normal; color: var(--faint); background: var(--sunken); user-select: none; }
.ln > span { padding-right: 16px; }
.ln.new > i { box-shadow: inset -3px 0 var(--ok); }
.k { color: var(--link); font-weight: 600; } .t { color: var(--link); } .n { color: var(--warn); } .s { color: var(--ok); } .c { color: var(--quiet); font-style: italic; }

.dfile { margin-bottom: 14px; border-radius: 6px; overflow: hidden; background: var(--sunken); }
.dfile > header { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 0 12px; background: var(--overlay); font-family: var(--mono); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.dfile > header .clip { flex: 1; }
.dfile .code { padding: 0; }
.hunk { padding: 3px 12px; background: var(--hunk-ground); color: var(--link); white-space: pre; }
.dl { display: flex; white-space: pre; }
.dl > i { flex: none; width: 4.5ch; padding-right: 0.8ch; text-align: right; font-style: normal; color: var(--faint); user-select: none; }
.dl s { display: none; }
.dl > b { flex: none; width: 2.2ch; text-align: center; font-weight: 400; user-select: none; }
.dl > span { padding-right: 16px; }
.dl.add { background: var(--ok-ground); color: var(--ok); }
.dl.del { background: var(--danger-ground); color: var(--danger); }
.dl.add > i { color: var(--ok); } .dl.del > i { color: var(--danger); }

.facts { margin: 0; padding: 0 8px; display: grid; grid-template-columns: minmax(96px, auto) minmax(0, 1fr); gap: 0 16px; font-size: 13px; line-height: 26px; }
.facts dt { color: var(--quiet); }
.facts dd { margin: 0; text-align: right; font-family: var(--mono); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.events { border-radius: 6px; background: var(--sunken); padding: 8px 0; font: 400 12px/1.7 var(--mono); font-variant-numeric: tabular-nums; }
.events div { display: flex; gap: 10px; padding: 0 12px; }
.events time { color: var(--faint); flex: none; }
.events span:last-child { margin-left: auto; color: var(--quiet); }

.toast { position: absolute; left: 50%; bottom: calc(132px + var(--safe-b)); z-index: 40; transform: translate(-50%, 6px); max-width: min(92vw, 34rem); padding: 9px 14px; border-radius: 8px; background: var(--text); color: var(--base); font-size: 13.5px; line-height: 1.45; opacity: 0; pointer-events: none; transition: opacity 140ms, transform 140ms var(--ease); overflow-wrap: anywhere; }
.toast.show { opacity: 1; transform: translate(-50%, 0); }

/* Docked beside both panels, the conversation can be narrower than a phone. */
@media (min-width: 960px) {
  .main { container-type: inline-size; }
  @container (max-width: 500px) { .repo span, .composer-bar .model, .changes .label { display: none; } .composer-bar .effort { margin-right: auto; } }
}
@media (max-width: 359.98px) { .repo span { display: none; } }

@media (hover: hover) {
  .btn:hover:not(:disabled) { background: color-mix(in oklab, var(--text) 9%, var(--selected)); }
  .btn.primary:hover:not(:disabled) { background: color-mix(in oklab, var(--text) 14%, var(--accent)); }
  .btn.bare:hover:not(:disabled) { background: var(--selected); }
  .icon:hover { background: var(--selected); color: var(--text); }
  .preset:hover { background: var(--overlay); color: var(--text); }
  .thread:not([aria-current]):hover { background: var(--overlay); }
  .bar .repo:hover { background: var(--raised); }
  .changes:hover { background: var(--raised); color: var(--text); }
  .calls > summary:hover, .thought > summary:hover { background: var(--raised); color: var(--text); }
  .call > summary:hover { background: var(--raised); }
  .starter:hover { background: var(--raised); }
  .tab:hover { color: var(--text); }
  .file:hover, .dir > summary:hover { background: var(--overlay); }
}

@media (max-width: 959.98px) {
  .app, .app.no-rail, .app.no-insp, .app.no-rail.no-insp { display: block; }
  .main { height: 100%; }
  .sheet-only { display: inline-grid; }
  .scrim { display: block; position: absolute; inset: 0; z-index: 10; background: rgb(8 11 15 / 0.56); opacity: 0; pointer-events: none; transition: opacity 200ms; }
  .sheet-rail .scrim, .sheet-insp .scrim { opacity: 1; pointer-events: auto; }
  .rail, .insp { position: absolute; z-index: 20; visibility: hidden; transition: transform 240ms var(--ease), visibility 0s 240ms; }
  .rail { inset: 0 auto 0 0; width: min(86vw, 340px); padding-top: var(--safe-t); padding-left: var(--safe-l); transform: translateX(-100%); }
  .insp { inset: calc(var(--safe-t) + 44px) 0 0 0; border-radius: 14px 14px 0 0; transform: translateY(100%); }
  .sheet-rail .rail, .sheet-insp .insp { visibility: visible; transform: none; transition: transform 240ms var(--ease), visibility 0s; }

  .icon { width: 44px; height: 44px; }
  .btn { min-height: 40px; padding: 0 16px; font-size: 14px; }
  .field, .checkout .field, .start .field, .effort select, .composer textarea { font-size: 16px; }
  .field, .checkout .field, .checkout .btn { height: 42px; min-height: 42px; }
  .preset, .start .preset { padding: 10px 8px; font-size: 13.5px; }
  .thread { padding-block: 10px; } .thread b { font-size: 15px; } .thread small { font-size: 12.5px; }
  .thread[aria-current]::before { top: 16px; }
  .rail-head { height: 56px; padding-right: 6px; }

  .bar { display: grid; grid-template-columns: 44px minmax(0, 1fr) auto; grid-template-rows: 22px 18px; column-gap: 4px; row-gap: 0; align-content: center; height: calc(56px + var(--safe-t)); padding: var(--safe-t) calc(4px + var(--safe-r)) 0 calc(4px + var(--safe-l)); }
  .bar > #railBtn { grid-area: 1 / 1 / 3 / 2; align-self: center; }
  .repo { grid-area: 1 / 2; padding: 0; gap: 8px; font-size: 14px; line-height: 22px; justify-self: start; max-width: 100%; }
  .phase { grid-area: 2 / 2; font-size: 12.5px; line-height: 18px; justify-self: start; }
  .changes { grid-area: 1 / 3 / 3 / 4; align-self: center; min-width: 44px; min-height: 44px; justify-content: center; }
  .changes .label, .changes .mono { display: none; }
  .changes .count:not(:empty) { display: inline-block; min-width: 20px; padding: 0 6px; border-radius: 10px; background: var(--selected); color: var(--text); font: 600 12px/20px var(--mono); font-variant-numeric: tabular-nums; text-align: center; }

  body { font-size: 16px; }
  .column { padding: 0 calc(16px + var(--safe-r)) 0 calc(16px + var(--safe-l)); }
  .entry { display: block; }
  .entry > .no { display: none; }
  .prompt-text { position: relative; padding-left: 18px; }
  .prompt-text::before { content: ""; position: absolute; left: 7px; top: 15px; width: 3px; height: 14px; border-radius: 2px; background: var(--accent); }
  .call > summary { min-height: 40px; }
  .calls > summary, .thought > summary { min-height: 40px; }
  .call-body { margin-left: 8px; }
  .start { padding: 28px 20px 0; }
  .starter { padding-block: 11px; }

  .composer { padding-bottom: max(10px, var(--safe-b)); }
  .composer .column { padding-inline: calc(10px + var(--safe-l)) calc(10px + var(--safe-r)); }
  .kb .composer { padding-bottom: 8px; }
  .box { margin-left: 0; border-radius: 14px; }
  .composer-bar { padding: 4px 8px 8px 14px; }
  .composer-bar .model { visibility: hidden; padding: 0; width: 0; }
  .effort { min-height: 40px; font-size: 15px; }

  .insp-head { height: 56px; padding: 0 4px 0 10px; }
  .tab { height: 40px; font-size: 14px; }
  .file, .dir > summary { min-height: 40px; font-size: 13.5px; }
  .pane-bar { min-height: 48px; }
  .dl > i:first-child { display: none; }
  .dl s { display: inline; text-decoration: none; }
  .facts { line-height: 32px; font-size: 14px; } .facts dd { font-size: 13.5px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition-duration: 0s !important; transition-delay: 0s !important; }
}
`;
