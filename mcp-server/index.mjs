#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveUserPath,
  verifyDirectoryExists,
  buildPromptWithFiles,
  inspectGitWorkspace,
  formatTranscriptMarkdown,
} from "./lib.mjs";
import {
  createSwarmManager,
  DEFAULT_SWARM_MODEL,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_STALL_TIMEOUT_SECONDS,
  DEFAULT_SESSION_POLICY,
  DEFAULT_MAX_SESSION_TASKS,
  DEFAULT_SESSION_TTL_HOURS,
  DEFAULT_PERSISTENT_WORKTREES,
} from "./swarm.mjs";
import { registerPanelSupport } from "./panel.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_AX_BIN = path.resolve(__dirname, "../native/bin/gemini-ax");
const AX_BIN = process.env.GEMINI_AX_BIN || DEFAULT_AX_BIN;
export const SERVER_VERSION = "3.2.1";

/**
 * Execute the native macOS Accessibility bridge binary (`gemini-ax`).
 */
function defaultRunAx(args, { stdinJson = null, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(AX_BIN, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Failed to execute gemini-ax at ${AX_BIN}: ${err.message}. Have you compiled native/bin/gemini-ax?`
        )
      );
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`gemini-ax ${args[0] || ""} timed out after ${Math.round(timeoutMs / 1000)}s.`));
        return;
      }

      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && parsed.ok === false) {
            const detailStr = parsed.details ? `\nDetails: ${JSON.stringify(parsed.details, null, 2)}` : "";
            reject(new Error(`[${parsed.error || "bridge_error"}] ${parsed.message || "Unknown error"}${detailStr}`));
            return;
          }
          resolve(parsed);
          return;
        } catch {
          // Fall through if output was not valid JSON
        }
      }

      if (code !== 0) {
        reject(
          new Error(
            `gemini-ax exited with code ${code}.${stderr ? ` stderr: ${stderr.trim()}` : ""}${
              trimmed ? ` stdout: ${trimmed}` : ""
            }`
          )
        );
        return;
      }

      resolve({ ok: true, raw: trimmed });
    });

    if (stdinJson !== null) {
      child.stdin.write(JSON.stringify(stdinJson));
    }
    child.stdin.end();
  });
}

function formatToolError(err) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ],
  };
}

/**
 * Create and configure the `anti2gemini` MCP server (26 tools + 1 MCP App UI resource).
 */
export function createMcpServer({ runAx = defaultRunAx } = {}) {
  const server = new McpServer({
    name: "anti2gemini",
    version: SERVER_VERSION,
  });

  const swarmManager = createSwarmManager(runAx);

  // 1. gemini_status
  server.tool(
    "gemini_status",
    "Check the health and current state of the native macOS Gemini App (running status, Accessibility permission, in_chat_view, active conversation, mounted project folder, selected model, input mode, and whether Gemini is generating).",
    {},
    async () => {
      try {
        const data = await runAx(["status"], { timeoutMs: 20_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 2. gemini_ask (sync chat or short task)
  server.tool(
    "gemini_ask",
    "Send a prompt (and optional local text files or workspace folder) to the native macOS Gemini App, wait synchronously for completion, and return the full Markdown response. For long multi-minute local coding tasks, prefer gemini_dispatch_task + gemini_task_status instead.",
    {
      prompt: z.string().min(1).describe("The question, instruction, or request to send to Gemini App."),
      file_paths: z
        .array(z.string())
        .optional()
        .describe(
          "Optional list of local text/markdown/code file paths (supports ~/) whose contents will be read safely with bounded size and embedded into the prompt sent to Gemini."
        ),
      max_file_chars: z
        .number()
        .int()
        .min(1000)
        .max(200_000)
        .optional()
        .default(80_000)
        .describe("Max characters to read per attached file (default: 80000)."),
      workspace_dir: z
        .string()
        .optional()
        .describe(
          "Optional local project folder path (supports ~/) to mount into Gemini App's Task ('assign') mode so Gemini can directly read/edit files and run commands in that directory."
        ),
      new_chat: z
        .boolean()
        .optional()
        .default(true)
        .describe("Start a fresh Gemini conversation before sending (default: true). Ignored if conversation_id is provided."),
      conversation_id: z
        .string()
        .optional()
        .describe("Optional existing Gemini conversation ID (e.g. 'c_...') or title to open and continue (searches full history if not in visible sidebar)."),
      model: z
        .string()
        .optional()
        .describe("Optional model name to switch to in Gemini App before sending (e.g. 'Hydrogen', 'Neon 高', 'Carbon', '自动')."),
      mode: z
        .enum(["ask", "assign"])
        .optional()
        .default("ask")
        .describe("For new chats, choose 'ask' (对话 / chat) or 'assign' (任务 / task). Automatically forced to 'assign' if workspace_dir is provided."),
      include_thinking: z
        .boolean()
        .optional()
        .default(false)
        .describe("Whether to include Gemini's collapsed thinking summary in the output if available."),
      auto_approve: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically approve in-chat Gemini App confirmation prompts (Allow/Approve/Confirm/Continue/Run) during execution (default: true). Set false to pause and review manually."),
      timeout_seconds: z
        .number()
        .min(15)
        .max(900)
        .optional()
        .default(180)
        .describe("Maximum seconds to wait for Gemini App to complete its response (default: 180)."),
      output_file: z
        .string()
        .optional()
        .describe("Optional local file path (supports ~/) to save Gemini's raw Markdown response to."),
    },
    async ({
      prompt,
      file_paths,
      max_file_chars,
      workspace_dir,
      new_chat,
      conversation_id,
      model,
      mode,
      include_thinking,
      auto_approve,
      timeout_seconds,
      output_file,
    }) => {
      try {
        const resolvedWorkspace = workspace_dir ? await verifyDirectoryExists(workspace_dir) : undefined;
        const { finalPrompt, attachedFiles } = await buildPromptWithFiles(prompt, file_paths, {
          maxFileChars: max_file_chars,
          maxTotalChars: Math.max(160_000, max_file_chars * 2),
        });
        const effectiveNewChat = conversation_id ? false : new_chat;

        const data = await runAx(["ask"], {
          stdinJson: {
            prompt: finalPrompt,
            new_chat: effectiveNewChat,
            conversation_id: conversation_id || undefined,
            mode: resolvedWorkspace ? "assign" : mode,
            model: model || undefined,
            workspace_dir: resolvedWorkspace,
            timeout_seconds,
            include_thinking,
            auto_approve,
          },
          timeoutMs: (timeout_seconds + 30) * 1000,
        });

        if (data.state === "needs_approval") {
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          };
        }

        let savedPath = null;
        if (output_file && typeof data.response === "string") {
          savedPath = resolveUserPath(output_file);
          await fs.mkdir(path.dirname(savedPath), { recursive: true });
          await fs.writeFile(savedPath, data.response, "utf8");
        }

        const metaLines = [
          `state: ${data.state || "completed"}`,
          `model: ${data.model || "unknown"}`,
          `conversation_id: ${data.conversation_id || "(unindexed)"}`,
          `conversation_title: ${data.conversation_title || "(untitled)"}`,
          `elapsed_seconds: ${data.elapsed_seconds ?? "?"}s`,
        ];
        if (data.mounted_folder) {
          metaLines.push(`mounted_folder: ${data.mounted_folder}`);
        }
        if (resolvedWorkspace) {
          metaLines.push(`workspace_dir: ${resolvedWorkspace}`);
        }
        if (Array.isArray(data.touched_files) && data.touched_files.length > 0) {
          metaLines.push(`touched_files: ${data.touched_files.map((f) => f.name).join(", ")}`);
        }
        if (Array.isArray(data.auto_approved_actions) && data.auto_approved_actions.length > 0) {
          metaLines.push(
            `auto_approved_actions: ${data.auto_approved_actions.map((a) => a.label).join(", ")}`
          );
        }
        if (attachedFiles.length > 0) {
          metaLines.push(
            `attached_files: ${attachedFiles
              .map((f) => `${path.basename(f.path)} (${f.chars} chars${f.truncated ? ", truncated" : ""})`)
              .join(", ")}`
          );
        }
        if (savedPath) {
          metaLines.push(`saved_to: ${savedPath}`);
        }

        const blocks = [`<!-- gemini-bridge metadata\n${metaLines.join("\n")}\n-->`];
        if (include_thinking && data.thinking_summary) {
          blocks.push(`> **Gemini Thinking Summary:** ${data.thinking_summary}`);
        }
        blocks.push(data.response || "");

        return {
          content: [{ type: "text", text: blocks.join("\n\n") }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 3. gemini_dispatch_task (Mode B async local project task)
  server.tool(
    "gemini_dispatch_task",
    "Asynchronously dispatch a local project development task to Mac Gemini App in Task ('assign') mode with an attached project workspace folder. Returns immediately with conversation_id so long coding tasks never hit MCP timeouts; poll progress with gemini_task_status.",
    {
      prompt: z.string().min(1).describe("The development task instructions for Gemini App."),
      workspace_dir: z
        .string()
        .optional()
        .describe(
          "Path to the local project directory (supports ~/) to mount in Gemini App. Required when starting a new local project task; optional when continuing an existing conversation_id."
        ),
      conversation_id: z
        .string()
        .optional()
        .describe("Optional existing Gemini task conversation ID or title to continue instead of starting a new task."),
      model: z
        .string()
        .optional()
        .describe("Optional model name to switch to before dispatching (e.g. 'Hydrogen', 'Neon 高', 'Carbon', '自动')."),
      file_paths: z
        .array(z.string())
        .optional()
        .describe("Optional extra local text/markdown spec files (supports ~/) to embed directly into the task prompt."),
      max_file_chars: z
        .number()
        .int()
        .min(1000)
        .max(200_000)
        .optional()
        .default(80_000)
        .describe("Max characters to read per attached file (default: 80000)."),
      git_check: z
        .boolean()
        .optional()
        .default(true)
        .describe("When workspace_dir is set, inspect read-only git branch & dirty status before dispatching (default: true)."),
    },
    async ({ prompt, workspace_dir, conversation_id, model, file_paths, max_file_chars, git_check }) => {
      try {
        const resolvedWorkspace = workspace_dir ? await verifyDirectoryExists(workspace_dir) : undefined;
        const gitBefore = resolvedWorkspace && git_check ? await inspectGitWorkspace(resolvedWorkspace) : undefined;
        const { finalPrompt, attachedFiles } = await buildPromptWithFiles(prompt, file_paths, {
          maxFileChars: max_file_chars,
          maxTotalChars: Math.max(160_000, max_file_chars * 2),
        });

        const data = await runAx(["dispatch-task"], {
          stdinJson: {
            prompt: finalPrompt,
            new_chat: !conversation_id,
            conversation_id: conversation_id || undefined,
            mode: "assign",
            model: model || undefined,
            workspace_dir: resolvedWorkspace,
          },
          timeoutMs: 60_000,
        });

        if (gitBefore) {
          data.git_before = gitBefore;
        }
        if (attachedFiles.length > 0) {
          data.attached_files = attachedFiles;
        }

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 4. gemini_task_status (Mode B async task polling & progress inspection)
  server.tool(
    "gemini_task_status",
    "Check the live status of an asynchronous Gemini App task (returns state: running | needs_approval | waiting_for_input | completed | idle, live progress_steps, pending approval buttons, structured touched_files, latest_response, and optional post-task git status + diff).",
    {
      conversation_id: z
        .string()
        .optional()
        .describe("Conversation ID (e.g. 'c_...') or title to inspect. Omit to check the currently active conversation."),
      wait_seconds: z
        .number()
        .min(0)
        .max(90)
        .optional()
        .default(0)
        .describe(
          "Optional smart short-poll duration in seconds (0-90). Releases the lock between ticks and returns immediately when state reaches completed or needs_approval."
        ),
      workspace_dir: z
        .string()
        .optional()
        .describe("Optional project directory path (supports ~/); when task is completed, includes a read-only git status summary of changed files."),
      include_diff: z
        .boolean()
        .optional()
        .default(true)
        .describe("When workspace_dir is provided and task is completed, also include git diff --stat and bounded diff snippet (default: true)."),
      auto_approve: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically approve in-chat Gemini App confirmation prompts (Allow/Approve/Confirm/Continue/Run) while polling (default: true). Set false to pause and inspect pending_actions manually."),
      output_file: z
        .string()
        .optional()
        .describe("Optional local file path (supports ~/) to save latest_response when task state is 'completed'."),
    },
    async ({ conversation_id, wait_seconds, workspace_dir, include_diff, auto_approve, output_file }) => {
      try {
        const args = ["task-status"];
        if (conversation_id && conversation_id.trim()) {
          args.push("--conversation", conversation_id.trim());
        }
        if (wait_seconds > 0) {
          args.push("--wait", String(wait_seconds));
        }
        if (auto_approve === false) {
          args.push("--no-auto-approve");
        }

        const data = await runAx(args, { timeoutMs: (wait_seconds + 35) * 1000 });

        if (data.state === "completed") {
          if (workspace_dir) {
            const resolved = await verifyDirectoryExists(workspace_dir);
            data.git_after = await inspectGitWorkspace(resolved, { includeDiff: include_diff });
          }
          if (output_file && typeof data.latest_response === "string" && data.latest_response.length > 0) {
            const savedPath = resolveUserPath(output_file);
            await fs.mkdir(path.dirname(savedPath), { recursive: true });
            await fs.writeFile(savedPath, data.latest_response, "utf8");
            data.saved_to = savedPath;
          }
        }

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 5. gemini_respond_task
  server.tool(
    "gemini_respond_task",
    "Respond to a paused or waiting Gemini App task: either click an interactive approval/confirmation button (from gemini_task_status pending_actions) or send a non-blocking follow-up instruction.",
    {
      conversation_id: z
        .string()
        .optional()
        .describe("Conversation ID or title of the task. Omit to target the currently open conversation."),
      button_label: z
        .string()
        .optional()
        .describe("Label/substring of a pending approval button to press (e.g. '允许', 'Allow', '继续', '拒绝')."),
      button_index: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Zero-based index of a pending action button from pending_actions."),
      reply_text: z
        .string()
        .optional()
        .describe("Follow-up text reply to send into the task conversation (dispatches asynchronously)."),
    },
    async ({ conversation_id, button_label, button_index, reply_text }) => {
      try {
        const data = await runAx(["respond-action"], {
          stdinJson: {
            conversation_id: conversation_id || undefined,
            button_label: button_label || undefined,
            button_index: typeof button_index === "number" ? button_index : undefined,
            reply_text: reply_text || undefined,
          },
          timeoutMs: 45_000,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 6. gemini_list_folders
  server.tool(
    "gemini_list_folders",
    "List local project folders already registered in Mac Gemini App's Folder selector menu, and show which folder is currently mounted in the active composer.",
    {},
    async () => {
      try {
        const data = await runAx(["list-folders"], { timeoutMs: 25_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 7. gemini_attach_folder
  server.tool(
    "gemini_attach_folder",
    "Mount a local project directory (supports ~/) into Mac Gemini App's Task ('assign') composer. Uses fast 1-click selection if the folder is already saved, or automates macOS NSOpenPanel for brand-new directories while preserving the user's full clipboard.",
    {
      directory_path: z.string().min(1).describe("Path to an existing local directory (supports ~/) to mount."),
    },
    async ({ directory_path }) => {
      try {
        const resolved = await verifyDirectoryExists(directory_path);
        const data = await runAx(["attach-folder", resolved], { timeoutMs: 40_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 8. gemini_list_conversations
  server.tool(
    "gemini_list_conversations",
    "List recent conversations and notebooks visible in the macOS Gemini App sidebar. For searching older conversations across full history, use gemini_search_conversations.",
    {},
    async () => {
      try {
        const data = await runAx(["list-conversations"], { timeoutMs: 30_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 9. gemini_search_conversations
  server.tool(
    "gemini_search_conversations",
    "Search across the user's entire macOS Gemini App conversation history using Gemini's built-in search sheet (great for recalling older 'second brain' threads not visible in the sidebar). Pass an empty query to list up to 50+ recent conversations with relative timestamps.",
    {
      query: z
        .string()
        .optional()
        .default("")
        .describe("Keyword or phrase to search for in conversation history. Leave empty to list recent history."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(25)
        .describe("Maximum number of matching conversations to return (default: 25)."),
    },
    async ({ query, limit }) => {
      try {
        const args = ["search-conversations", "--limit", String(limit)];
        if (query && query.trim()) {
          args.push(query.trim());
        }
        const data = await runAx(args, { timeoutMs: 30_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 10. gemini_read_conversation
  server.tool(
    "gemini_read_conversation",
    "Read the conversation transcript (raw Markdown + structured touched_files) from the currently open Gemini App chat, or open a specific conversation by ID or title first (automatically searches full history if not in visible sidebar).",
    {
      conversation: z
        .string()
        .optional()
        .describe("Optional conversation ID (e.g. 'c_...') or title substring to open before reading."),
      include_thinking: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include collapsed thinking summaries for assistant turns if available (default: false)."),
      last_n: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Optional limit returning only the last N messages (avoids context bloat on very long conversations)."),
      output_file: z
        .string()
        .optional()
        .describe("Optional local file path (supports ~/) to export the returned transcript as a Markdown file."),
    },
    async ({ conversation, include_thinking, last_n, output_file }) => {
      try {
        const args =
          conversation && conversation.trim()
            ? ["open-conversation", conversation.trim()]
            : ["read-conversation"];
        if (include_thinking) args.push("--thinking");
        if (typeof last_n === "number") args.push("--last", String(last_n));

        const data = await runAx(args, { timeoutMs: 35_000 });

        if (output_file) {
          const savedPath = resolveUserPath(output_file);
          await fs.mkdir(path.dirname(savedPath), { recursive: true });
          await fs.writeFile(savedPath, formatTranscriptMarkdown(data), "utf8");
          data.saved_to = savedPath;
        }

        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 11. gemini_list_models
  server.tool(
    "gemini_list_models",
    "Get the currently selected model in macOS Gemini App (plus cached model ring if available). Set discover_all=true to cycle through and refresh all available models.",
    {
      discover_all: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, cycles the Gemini App model selector to enumerate every available model, refreshes the local ring cache, and restores the original selection."),
    },
    async ({ discover_all }) => {
      try {
        const args = discover_all ? ["list-models", "--discover"] : ["list-models"];
        const data = await runAx(args, { timeoutMs: discover_all ? 60_000 : 25_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 12. gemini_select_model
  server.tool(
    "gemini_select_model",
    "Switch the active model in the macOS Gemini App (e.g. 'Hydrogen', 'Neon 高', 'Carbon', '自动'). Uses cached model ring order to step in the shortest direction (forward ⇧⌘] or backward ⇧⌘[).",
    {
      model: z.string().min(1).describe("Target model name (exact or substring match)."),
    },
    async ({ model }) => {
      try {
        const data = await runAx(["select-model", model], { timeoutMs: 60_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 13. gemini_new_chat
  server.tool(
    "gemini_new_chat",
    "Start a new empty conversation in the macOS Gemini App, optionally selecting Task ('assign') mode and mounting a project folder.",
    {
      mode: z
        .enum(["ask", "assign"])
        .optional()
        .default("ask")
        .describe("Choose 'ask' (对话 / chat) or 'assign' (任务 / task) mode."),
      workspace_dir: z
        .string()
        .optional()
        .describe("Optional local directory (supports ~/) to mount immediately (implies mode='assign')."),
    },
    async ({ mode, workspace_dir }) => {
      try {
        const args = ["new-chat", "--mode", workspace_dir ? "assign" : mode];
        if (workspace_dir) {
          const resolved = await verifyDirectoryExists(workspace_dir);
          args.push("--folder", resolved);
        }
        const data = await runAx(args, { timeoutMs: 40_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 14. gemini_stop
  server.tool(
    "gemini_stop",
    "Stop an in-progress generation or task execution in the macOS Gemini App (optionally opening a specific conversation_id first).",
    {
      conversation_id: z
        .string()
        .optional()
        .describe("Optional conversation ID or title to switch to before pressing Stop."),
    },
    async ({ conversation_id }) => {
      try {
        const args = ["stop"];
        if (conversation_id && conversation_id.trim()) {
          args.push("--conversation", conversation_id.trim());
        }
        const data = await runAx(args, { timeoutMs: 20_000 });
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 15. gemini_swarm_create
  server.tool(
    "gemini_swarm_create",
    "Create a new Gemini-Swarm session coordinated by Antigravity and executed in parallel by Mac Gemini App workers (default model: 'Carbon 高', default max_concurrency: 3, auto_approve: true, project session pool reuse + persistent slot worktrees enabled by default).",
    {
      title: z.string().min(1).describe("Short human-readable title for this swarm (e.g. 'Parser rewrite & unit tests')."),
      repo_dir: z.string().min(1).describe("Path to the target local project/repository directory (supports ~/)."),
      max_concurrency: z
        .number()
        .int()
        .min(1)
        .max(6)
        .optional()
        .default(DEFAULT_MAX_CONCURRENCY)
        .describe("Maximum number of Gemini App workers running in parallel (1-6, default: 3). Extra workers queue automatically."),
      default_model: z
        .string()
        .optional()
        .default(DEFAULT_SWARM_MODEL)
        .describe("Default Gemini App model for workers (default: 'Carbon 高'; accepts aliases like 'Carbon High')."),
      auto_approve: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically approve in-chat Gemini App confirmation prompts across all workers (default: true)."),
      stall_timeout_seconds: z
        .number()
        .int()
        .min(60)
        .max(3600)
        .optional()
        .default(DEFAULT_STALL_TIMEOUT_SECONDS)
        .describe("Seconds without progress before marking a running worker as stalled (default: 600)."),
      default_session_policy: z
        .enum(["auto", "reuse", "fresh"])
        .optional()
        .default(DEFAULT_SESSION_POLICY)
        .describe("Default session reuse policy for workers in this swarm ('auto', 'reuse', or 'fresh'; default: 'auto')."),
      max_session_tasks: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .default(DEFAULT_MAX_SESSION_TASKS)
        .describe("Maximum tasks executed in a bound slot conversation before automatically rotating to a fresh chat (1-30, default: 6)."),
      session_ttl_hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .default(DEFAULT_SESSION_TTL_HOURS)
        .describe("Idle TTL in hours before a bound slot session rotates to a fresh chat (1-720, default: 24)."),
      persistent_worktrees: z
        .boolean()
        .optional()
        .default(DEFAULT_PERSISTENT_WORKTREES)
        .describe("Keep persistent per-slot git worktree directories on disk across waves to preserve folder permissions and build/node_modules caches (default: true)."),
    },
    async (params) => {
      try {
        const data = await swarmManager.createSwarm(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 16. gemini_swarm_add
  server.tool(
    "gemini_swarm_add",
    "Add one or more workers to a Gemini Swarm. Author workers automatically receive isolated git worktrees & branches (reusing persistent domain slots and warm Gemini sessions when eligible); reader/reviewer workers share the main repo directory. Immediately dispatches up to max_concurrency and queues the rest.",
    {
      swarm_id: z.string().min(1).describe("Swarm ID returned by gemini_swarm_create."),
      workers: z
        .array(
          z.object({
            name: z.string().min(1).describe("Unique short worker name (e.g. 'parser', 'tests', 'reviewer')."),
            slot: z
              .string()
              .min(1)
              .optional()
              .describe("Optional persistent session/worktree slot slug (e.g. 'backend', 'frontend', 'reviewer'); defaults to worker name."),
            session_policy: z
              .enum(["auto", "reuse", "fresh"])
              .optional()
              .describe("Session reuse policy for this worker ('auto', 'reuse', or 'fresh'); inherits swarm default_session_policy."),
            role: z
              .enum(["author", "reader", "reviewer"])
              .optional()
              .default("author")
              .describe("Worker role: 'author' (default, gets isolated git worktree), 'reader', or 'reviewer' (inherits repo dir)."),
            brief: z
              .string()
              .min(1)
              .describe("Complete self-contained assignment: what files/modules this worker owns, what not to touch, and exact verification/done criteria."),
            model: z
              .string()
              .optional()
              .describe("Optional model override for this worker (defaults to swarm's default_model, e.g. 'Carbon 高')."),
            workspace: z
              .enum(["worktree", "inherit"])
              .optional()
              .describe("Optional workspace mode override ('worktree' or 'inherit'). Defaults to 'worktree' for author in git repos, 'inherit' otherwise."),
            file_paths: z
              .array(z.string())
              .optional()
              .describe("Optional local spec/doc files (supports ~/) to embed directly into this worker's brief."),
          })
        )
        .min(1)
        .describe("List of worker specifications to add and schedule."),
    },
    async (params) => {
      try {
        const data = await swarmManager.addWorkers(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 17. gemini_swarm_poll
  server.tool(
    "gemini_swarm_poll",
    "Poll all active Gemini Swarm workers using a low-flicker sidebar status scan first, auto-approve pending prompts, collect finished responses + touched_files + git diffs, detect stalls, promote queued workers into freed slots, and refresh dashboard.md.",
    {
      swarm_id: z.string().min(1).describe("Swarm ID to poll."),
      deep_check: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, switches into every running worker's conversation to capture live progress_steps even if sidebar still shows 'running'."),
      auto_approve: z
        .boolean()
        .optional()
        .describe("Override swarm's default auto_approve setting for this poll."),
      auto_dispatch_queued: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically dispatch queued workers as soon as running slots open up (default: true)."),
      auto_retry_stalled: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, automatically send one recovery nudge to any worker that exceeded stall_timeout_seconds."),
      include_diff: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include git diff --stat and bounded diff for newly completed worktree workers (default: true)."),
    },
    async (params) => {
      try {
        const data = await swarmManager.pollSwarm(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 18. gemini_swarm_send
  server.tool(
    "gemini_swarm_send",
    "Send a follow-up instruction, review feedback, or upstream handoff context to an existing Gemini Swarm worker's conversation to continue iterating in its workspace.",
    {
      swarm_id: z.string().min(1).describe("Swarm ID."),
      worker_name: z.string().min(1).describe("Target worker name."),
      message: z.string().min(1).describe("Follow-up message or fix request to send to the worker."),
      file_paths: z.array(z.string()).optional().describe("Optional local files to attach to the follow-up message."),
    },
    async (params) => {
      try {
        const data = await swarmManager.sendToWorker(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 19. gemini_swarm_merge
  server.tool(
    "gemini_swarm_merge",
    "Safely auto-commit a completed worker's worktree edits onto its branch, merge cleanly (--no-ff) into the main repo's current branch, abort cleanly without clobbering on any conflict, and remove the temporary worktree & branch on success.",
    {
      swarm_id: z.string().min(1).describe("Swarm ID."),
      worker_name: z.string().min(1).describe("Worker name whose worktree branch should be merged."),
      cleanup: z
        .boolean()
        .optional()
        .default(true)
        .describe("Remove the worker's temporary worktree and branch after a clean merge (default: true)."),
      commit_message: z
        .string()
        .optional()
        .describe("Optional custom commit/merge message."),
    },
    async (params) => {
      try {
        const data = await swarmManager.mergeWorker(params);
        return {
          isError: data.ok === false,
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 20. gemini_swarm_status
  server.tool(
    "gemini_swarm_status",
    "Read the persisted state, worker list, board log, and dashboard path of a Gemini Swarm (or list all swarms when swarm_id is omitted).",
    {
      swarm_id: z.string().optional().describe("Swarm ID to inspect. Omit to list all saved swarms."),
      board_since: z.number().int().min(0).optional().default(0).describe("Only return board messages with seq > board_since."),
      board_limit: z.number().int().min(1).max(200).optional().default(30).describe("Max recent board messages to return."),
    },
    async (params) => {
      try {
        const data = await swarmManager.getStatus(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 21. gemini_swarm_kill
  server.tool(
    "gemini_swarm_kill",
    "Stop one or all active Gemini Swarm workers in Gemini App and clean up unmerged temporary worktrees & branches.",
    {
      swarm_id: z.string().min(1).describe("Swarm ID."),
      worker_name: z
        .string()
        .optional()
        .default("all")
        .describe("Specific worker name to stop/kill, or 'all' (default) to stop all unmerged workers."),
      cleanup_worktree: z
        .boolean()
        .optional()
        .default(true)
        .describe("Delete the worker's unmerged worktree and temporary branch (default: true)."),
    },
    async (params) => {
      try {
        const data = await swarmManager.killWorkers(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 22. gemini_swarm_sessions
  server.tool(
    "gemini_swarm_sessions",
    "Inspect or manage the project-scoped Gemini-Swarm Session Pool & Persistent Worktree Slots (list active/idle slots, reset a slot's bound conversation while keeping worktree caches, delete a slot worktree, or prune expired slots).",
    {
      action: z
        .enum(["list", "reset_slot", "prune"])
        .optional()
        .default("list")
        .describe("Session pool action: 'list' (default), 'reset_slot', or 'prune'."),
      repo_dir: z
        .string()
        .optional()
        .describe("Target repository path (supports ~/). Omit on list/prune to inspect across all projects."),
      slot: z
        .string()
        .optional()
        .describe("Target slot name (required when action='reset_slot')."),
      delete_worktree: z
        .boolean()
        .optional()
        .default(false)
        .describe("For reset_slot/prune: also delete persistent slot worktree directories and their cached node_modules (default: false)."),
      expired_only: z
        .boolean()
        .optional()
        .default(true)
        .describe("For prune: only prune expired idle slots (default: true)."),
      session_ttl_hours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .default(DEFAULT_SESSION_TTL_HOURS)
        .describe("Idle TTL threshold in hours for prune (default: 24)."),
    },
    async (params) => {
      try {
        const data = await swarmManager.manageSessions(params);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  // 23-26 + MCP App UI Resource (gemini_swarm_panel + 3 app-only tools + ui://anti2gemini/swarm-panel.html)
  registerPanelSupport(server, { runAx, formatToolError });

  return server;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

async function main() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[anti2gemini-mcp v${SERVER_VERSION}] ready (binary: ${AX_BIN})`);
}

if (isMainModule()) {
  main().catch((err) => {
    console.error("[anti2gemini-mcp] fatal:", err);
    process.exit(1);
  });
}
