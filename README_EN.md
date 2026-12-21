<p align="center">
  <img src="plugin/assets/logo.svg" width="96" height="96" alt="anti2gemini logo" />
</p>

<h1 align="center">anti2gemini</h1>

<p align="center">
  <strong>Bridge Google Antigravity ↔ Native macOS Gemini App via MCP &amp; Accessibility</strong><br/>
  Let Antigravity delegate Q&amp;A, long-document summarization, full-history second-brain recall, single-project coding tasks, and parallel multi-worker <strong>Gemini-Swarm</strong> runs directly to your signed-in macOS <code>Gemini.app</code>.
</p>

<p align="center">
  <a href="README.md">中文文档</a> | English
</p>

---

## Highlights

- **Mode A — Q&A, Long-Document Summarization & Second-Brain Search**
  - Uses your personal signed-in `/Applications/Gemini.app` subscription directly — no separate API key needed.
  - Stream-bounded local file attachment (`file_paths`) with dynamic Markdown fences saves Antigravity's context window and avoids OOM on large files.
  - Full-history conversation search (`gemini_search_conversations`) across weeks/months of Gemini threads via Gemini App's built-in search sheet.
- **Mode B — Local Project Development Task Delegation**
  - Automatically mounts any local project directory in Gemini App's **Task (`assign`)** mode (1-click if saved; automated `NSOpenPanel` with full multi-type clipboard preservation for brand-new directories).
  - Non-blocking async dispatch + lock-free-sleep polling + opt-out in-chat auto-approval (`auto_approve: true` by default, logged in `auto_approved_actions`) + structured `touched_files` parsing + read-only `git diff` verification.
- **Mode C — Gemini-Swarm (Multi-Worker Parallel Orchestration)**
  - Antigravity stays lightweight as the **Coordinator**, while multiple Mac `Gemini.app` conversations execute tasks concurrently in the background.
  - **Automatic Git Worktree Isolation**: `author` workers receive isolated `git worktree` checkouts and branches; `reader`/`reviewer` workers inherit the main repo directory; non-git directories gracefully fall back to shared access.
  - **Concurrency Queue & Low-Flicker Polling**: Default max concurrency `3` (configurable `1–6`) with FIFO queuing and auto-promotion; reads sidebar status badges (`running` / `needs_attention` / `ready`) before switching conversations.
  - **Safe Merging & Live Dashboard**: Auto-commits worktree edits onto worker branches, runs `--no-ff` merges cleanly (immediately `git merge --abort` on any conflict), cleans up worktrees/branches, and maintains persistent `board.jsonl` + `dashboard.md`.

---

## How It Works

`anti2gemini` does **not** drive a web browser, reverse-engineer private endpoints, steal cookies, or inject into process memory. It uses Apple's official **macOS Accessibility (`AXUIElement`)** API to operate your native `/Applications/Gemini.app`:

```text
Antigravity (Coordinator / Skills: gemini-bridge & gemini-swarm)
  │  Stdio MCP (21 tools)
  ▼
Node.js MCP Server (mcp-server/index.mjs + lib.mjs + swarm.mjs)
  │  JSON stdin/stdout + file lock + git worktree manager
  ▼
Native Swift CLI (native/bin/gemini-ax, Cocoa + ApplicationServices)
  │  macOS Accessibility API (AXValue / AXPress / AXDescription)
  ▼
/Applications/Gemini.app
```

---

## Prerequisites

1. **macOS 15+** with native `/Applications/Gemini.app` installed and signed in.
2. **Node.js 20+** and **Xcode Command Line Tools** (`swiftc`, `git`).
3. Grant **Accessibility** permission to your terminal / Antigravity in **System Settings → Privacy & Security → Accessibility**.

---

## Quick Start

```bash
git clone https://github.com/leixyou/anti2gemini.git
cd anti2gemini

# 1. Compile the native Swift bridge (native/bin/gemini-ax) & install MCP deps
./scripts/build.sh

# 2. Install as a global Antigravity plugin (~/.gemini/config/plugins/anti2gemini)
./scripts/install-plugin.sh

# 3. Optional: run unit tests + live MCP regression tests (restores your open chat afterward)
./scripts/test.sh
```

To use the MCP server from any other Stdio MCP client, point it at:

```json
{
  "command": "node",
  "args": ["/ABS/PATH/TO/anti2gemini/mcp-server/index.mjs"]
}
```

---

## MCP Tools (21 Total)

- **Gemini-Swarm (7):** `gemini_swarm_create`, `gemini_swarm_add`, `gemini_swarm_poll`, `gemini_swarm_send`, `gemini_swarm_merge`, `gemini_swarm_status`, `gemini_swarm_kill`
- **Local Project Tasks (5):** `gemini_dispatch_task`, `gemini_task_status`, `gemini_respond_task`, `gemini_list_folders`, `gemini_attach_folder`
- **Chat, Docs, History & Control (9):** `gemini_ask`, `gemini_search_conversations`, `gemini_list_conversations`, `gemini_read_conversation`, `gemini_status`, `gemini_list_models`, `gemini_select_model`, `gemini_new_chat`, `gemini_stop`

See [README.md](README.md) for the complete parameter reference and Chinese documentation.

## License

[MIT](LICENSE) © 2026 [Francis (leixyou)](https://github.com/leixyou)
