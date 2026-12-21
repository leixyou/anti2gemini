---
name: gemini-bridge
description: >-
  Delegates tasks to the native macOS Gemini App via the anti2gemini MCP server.
  Use this skill when the user wants Antigravity to delegate local project
  development tasks to Mac Gemini App (mounting a workspace folder in Task mode,
  async dispatch/polling, handling approval prompts), ask Gemini App for Q&A or
  a second opinion, summarize long local documents via Gemini, search/recall or
  continue past Gemini App conversations (second brain), or check/switch models
  in Gemini App.
---

# Gemini App Bridge (`anti2gemini` v2.1)

Use the `anti2gemini` MCP server tools to control the native macOS
`/Applications/Gemini.app` via macOS Accessibility. Supports both synchronous
chat/summarization/second-brain recall (**Mode A**) and asynchronous local
project development delegation (**Mode B**).

## Tool Reference (14 Tools)

| Tool | Purpose |
| :--- | :--- |
| `gemini_dispatch_task` | **(Mode B)** Mount a local `workspace_dir` (supports `~/`) in Task (`assign`) mode, dispatch a coding task asynchronously, and return `conversation_id` + pre-task `git_before` immediately. |
| `gemini_task_status` | **(Mode B)** Poll an async task (supports smart `wait_seconds` without blocking the lock during sleep, and `auto_approve: true` by default to auto-click in-chat Gemini confirmation prompts); returns `state`, live `progress_steps`, `auto_approved_actions`, `pending_actions`, structured `touched_files`, `latest_response`, and post-task `git_after` (`diff_stat` + bounded `diff`). |
| `gemini_respond_task` | **(Mode B)** Click a pending approval/confirmation button (`button_label` or `button_index`) or send a non-blocking follow-up `reply_text` into a paused task. |
| `gemini_list_folders` | List local folders already registered in Gemini App's Folder menu and show `mounted_folder`. |
| `gemini_attach_folder` | Mount any local directory (supports `~/`) into Gemini App's Task composer (1-click if saved; automates `NSOpenPanel` with full multi-type clipboard preservation for brand-new directories). |
| `gemini_ask` | Synchronous Q&A, long-document summarization (`file_paths` with bounded reads & safe fences), or short task (`workspace_dir`); returns raw Markdown + `touched_files` (or `needs_approval` JSON if paused). |
| `gemini_search_conversations` | Search across the user's **entire** Gemini App history via Gemini's built-in search sheet (returns IDs, titles, relative times; empty query lists 50+ recent conversations). |
| `gemini_list_conversations` | List recent conversations and notebooks currently visible in Gemini App's sidebar. |
| `gemini_read_conversation` | Read clean Markdown transcript + `touched_files` of the active or specified conversation (auto-searches full history if not in sidebar); supports `include_thinking`, `last_n`, and `output_file`. |
| `gemini_status` | Check Accessibility trust, `in_chat_view`, active conversation, `mounted_folder`, `mode`, `model`, and busy state. |
| `gemini_list_models` | Read current model (plus cached model ring), or enumerate & refresh all models (`discover_all: true`). Auto-recovers from non-chat pages. |
| `gemini_select_model` | Switch Gemini App to a target model (e.g. `Hydrogen`, `Neon 高`, `Carbon`, `自动`) using bidirectional shortest-path stepping (`⇧⌘]` / `⇧⌘[`). |
| `gemini_new_chat` | Start a new conversation (`ask` or `assign` mode, optional `workspace_dir`). |
| `gemini_stop` | Stop an in-progress generation or task execution (optional `conversation_id`). |

---

## Core Workflows

### 1. Local Project Development Delegation (Mode B — Async Task)
When the user wants Mac Gemini App to directly read/edit files and run commands
in a local project directory:

1. **Git Safety Check (Prevent Cross-Agent Conflicts)**
   - Before delegating code edits inside a Git repo, verify the working tree is
     clean or isolate the work on a dedicated branch / `git worktree`.
   - Do **not** edit the same files concurrently from Antigravity while Gemini
     App is actively running in that directory.
2. **Dispatch Asynchronously (`gemini_dispatch_task`)**
   - Pass `workspace_dir` (absolute or `~/` path), clear `prompt` with
     acceptance criteria, and optional `model`.
   - **macOS PATH Tip**: Gemini App's built-in shell runner may not include
     `/opt/homebrew/bin` in its default `PATH`. Whenever the task requires
     Homebrew CLI tools (`node`, `npm`, `python3`, `uv`, `pytest`, etc.),
     explicitly instruct Gemini in the prompt to run
     `export PATH="/opt/homebrew/bin:$PATH"` or use absolute paths.
   - Save the returned `conversation_id` immediately.
3. **Monitor Progress (`gemini_task_status`)**
   - Poll using `gemini_task_status(conversation_id=..., wait_seconds=25, workspace_dir=..., include_diff=true)`.
   - Inspect live `progress_steps` while `state == "running"`. Repeat polling
     until `state` becomes `"completed"`, `"needs_approval"`, or
     `"waiting_for_input"`.
4. **Auto-Approval & Unmatched Prompts (`gemini_respond_task`)**
   - By default, `gemini_task_status` and `gemini_ask` run with
     `auto_approve: true`, automatically clicking positive in-chat Gemini
     confirmation buttons (`始终允许` / `允许` / `批准` / `同意` / `确认` / `继续` / `执行` / `运行` / `Allow` / `Approve` / `Confirm` / `Continue` / `Run`) while strictly skipping reject/cancel buttons, and logging everything clicked in `auto_approved_actions`.
   - If the user wants manual review for a sensitive run, pass
     `auto_approve: false`.
   - If Gemini pauses with an open-ended question or custom multiple-choice
     prompt without a standard approval button, `state` will return
     `"needs_approval"` / `"waiting_for_input"` so you can handle it via
     `gemini_respond_task`.
5. **Verify & Accept Locally**
   - Once `state == "completed"`, inspect `touched_files` and `git_after`
     (`changed_files`, `diff_stat`, `diff`), and run local build/tests from
     Antigravity to verify Gemini's work before reporting completion.

### 2. General Q&A or Second Opinion (Mode A)
Call `gemini_ask` with `new_chat: true` (default) and optional `model` /
`include_thinking`. Reuse the returned `conversation_id` for follow-ups.

### 3. Long-Document Summarization (Context-Saving Pattern)
Do **not** load giant local files into Antigravity's context just to paste them
into `prompt`. Pass `file_paths: ["~/path/to/doc.md"]` directly to `gemini_ask`
(bounded streaming read + safe Markdown fences prevent OOM and broken fences;
use `output_file` to save long outputs straight to disk).

### 4. Second-Brain Recall & Multi-Turn Continuity
1. For recent chats, call `gemini_list_conversations`; for older topics across
   weeks/months, call `gemini_search_conversations(query="...")`.
2. Call `gemini_read_conversation(conversation="<id_or_title>", last_n=6)` to
   pull only the needed tail without flooding context (or export full history
   via `output_file`).
3. Continue in that exact thread via `gemini_ask(conversation_id="<id>", ...)`.

---

## Troubleshooting & Guardrails

- **`accessibility_not_trusted`**: Inform the user to grant Accessibility
  permission in macOS **系统设置 > 隐私与安全性 > 辅助功能**, then retry.
- **Non-chat pages (Connectors / Explore / Skills)**: `gemini-ax` automatically
  recovers back to a chat view when starting tasks or switching models.
- **Binary files in `file_paths`**: Only UTF-8 text files can be embedded via
  `file_paths`. For local project tasks involving diverse files, prefer
  mounting the directory with `workspace_dir` instead.
