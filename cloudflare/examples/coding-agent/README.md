# Dracula Coding Agent (Blood Wasm + Cloudflare Durable Objects)

A `lokl-bot` / `pi-durable`-style durable coding agent running on Cloudflare Workers + Durable Objects where **almost everything runs in Blood WebAssembly (`coding_agent.wasm`)**:

- **Durable Agent Engine (`agent/`):** Intent checkpoints before every external call, optimistic CAS fencing, append-only `agent_entries` DO SQLite store, alarm recovery, live steering, abort, native `tool_search`, and deterministic `OutputLimits`.
- **Virtual Git Workspace (`blood/workspace_store.blood`):** Check out any public GitHub repository (`owner/repo`) directly into DO SQLite (`ws_meta`, `ws_tree`, `ws_base`, `ws_edit`, `ws_patches`) — no containers required.
- **Pure-Blood Coding Tools (`blood/repo_tools.blood` & `blood/diff.blood`):** `repo_checkout`, `list_files`, `read_file`, `grep`, `edit_file`, `write_file`, `revert_file`, `git_status`, `git_diff` (LCS unified diff generator), read-only `scout` subagent, deferred GitHub PR/issue tools, durable `sleep_timer`, and approval-gated `export_patch`.
- **Workbench (`worker/src/ui.ts`):** One self-contained page on Blood's official theme tokens, light and dark. Threads, conversation and inspector dock side by side from 960px and become sheets below it. Diffs, diff statistics and token usage come from Blood.
- **Blood GFM Markdown (`blood/view.blood`):** Renders assistant Markdown to HTML inside Wasm using Blood's built-in `pkg/md` package.
- **Thin Cloudflare Host (`worker/`):** Pooled wasm32 + JSPI shim with only 2 async host imports (`dracula_model_fetch` and read-only public GitHub `dracula_http_get`), keeping API keys out of Wasm.

## Commands

```bash
# Check, lint, run native Blood tests, and build coding_agent.wasm
make -C cloudflare/examples/coding-agent test-blood wasm

# Install worker deps and run Cloudflare workerd integration tests
cd cloudflare/examples/coding-agent/worker && npm install && npm test

# Local dev / deploy to Cloudflare
make -C cloudflare/examples/coding-agent dev
make -C cloudflare/examples/coding-agent deploy
```

Configure `OPENAI_API_KEY` (e.g. an OpenRouter key with `wrangler secret put OPENAI_API_KEY`) and optional `GITHUB_TOKEN` (for higher public GitHub API rate limits), or omit `OPENAI_API_KEY` to fall back to Workers AI.
