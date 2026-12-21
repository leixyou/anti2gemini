import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { resolveUserPath } from "./lib.mjs";
import {
  loadProjectPool,
  reclaimStaleSlotLocks,
  formatProjectPoolSummary,
} from "./session-pool.mjs";
import {
  loadSwarm,
  listSwarms,
  readBoard,
  getSwarmHome,
  DEFAULT_SESSION_POLICY,
  DEFAULT_MAX_SESSION_TASKS,
  DEFAULT_SESSION_TTL_HOURS,
  DEFAULT_PERSISTENT_WORKTREES,
} from "./swarm.mjs";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PANEL_RESOURCE_URI = "ui://anti2gemini/swarm-panel.html";
export const PANEL_RESOURCE_NAME = "gemini-swarm-panel";
export const PANEL_RESOURCE_TITLE = "Gemini Swarm Panel";
export const PANEL_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
export const PANEL_RESOURCE_META = {
  ui: { prefersBorder: false },
};

export const PANEL_TOOL_META = {
  ui: { resourceUri: PANEL_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Gemini Swarm", hideFloatingComposer: true },
      { type: "global", title: "Gemini Swarm" },
    ],
  },
};

export const APP_ONLY_TOOL_META = {
  ui: { visibility: ["app"] },
};

const DEFAULT_PANEL_HTML_PATH = path.resolve(__dirname, "../ui/dist/swarm-panel.html");

function escapeHtml(raw) {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildFallbackPanelHtml(targetPath) {
  const safePath = escapeHtml(targetPath);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Gemini Swarm Panel — Build Required</title>
  <style>
    :root {
      color-scheme: dark light;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    }
    body {
      margin: 0;
      padding: 24px;
      background: #0f1117;
      color: #e6edf3;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: calc(100vh - 48px);
    }
    .card {
      max-width: 520px;
      width: 100%;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 20px 22px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 16px;
      font-weight: 600;
      color: #f0f6fc;
    }
    p {
      margin: 0 0 12px;
      font-size: 13px;
      line-height: 1.55;
      color: #9ca3af;
    }
    pre {
      margin: 0 0 12px;
      padding: 10px 12px;
      border-radius: 8px;
      background: #0d1117;
      border: 1px solid #21262d;
      color: #79c0ff;
      font-family: "SF Mono", Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      overflow-x: auto;
    }
    .meta {
      margin: 0;
      font-size: 11px;
      color: #6b7280;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Gemini Swarm Panel UI Bundle Not Built</h1>
    <p>The single-file MCP App bundle <code>ui/dist/swarm-panel.html</code> was not found or is empty. Build the project once from the repository root:</p>
    <pre>./scripts/build.sh</pre>
    <p class="meta">Checked path: ${safePath}</p>
  </div>
</body>
</html>
`;
}

/**
 * Load the single-file MCP App HTML bundle from disk without caching across reads.
 * Honors `process.env.ANTI2GEMINI_SWARM_PANEL_HTML` for instant dev hot-reload,
 * falling back to `../ui/dist/swarm-panel.html` and a self-contained fallback HTML page.
 */
export async function loadPanelHtml() {
  const envOverride = process.env.ANTI2GEMINI_SWARM_PANEL_HTML;
  let targetPath = DEFAULT_PANEL_HTML_PATH;

  if (typeof envOverride === "string" && envOverride.trim()) {
    try {
      targetPath = resolveUserPath(envOverride);
    } catch {
      return buildFallbackPanelHtml(envOverride);
    }
  }

  try {
    const html = await fs.readFile(targetPath, "utf8");
    if (html && html.trim().length > 0) {
      return html;
    }
  } catch {
    // Fall through to self-contained fallback document
  }

  return buildFallbackPanelHtml(targetPath);
}

function isSafeIdentifier(raw) {
  return (
    typeof raw === "string" &&
    raw.trim().length > 0 &&
    !raw.includes("/") &&
    !raw.includes("\\") &&
    !raw.includes("..") &&
    raw.trim() !== "."
  );
}

function countWorkersByStatus(rawSwarm) {
  const counts = {
    total: 0,
    queued: 0,
    running: 0,
    needs_approval: 0,
    completed: 0,
    merged: 0,
    stalled: 0,
    failed: 0,
    killed: 0,
  };
  for (const w of Object.values(rawSwarm?.workers || {})) {
    counts.total += 1;
    if (w && counts[w.status] !== undefined) {
      counts[w.status] += 1;
    }
  }
  return counts;
}

function formatWorkerForSnapshot(rawSwarm, w) {
  const brief = typeof w.brief === "string" ? w.brief : "";
  const latestResponse = typeof w.latest_response === "string" ? w.latest_response : "";
  const gs = w.git_summary;

  return {
    name: w.name,
    slot: w.slot ?? null,
    session_policy: w.session_policy ?? null,
    slot_persistent: Boolean(w.slot_persistent),
    session_origin: w.session_origin ?? null,
    session_turn: Number(w.session_turn ?? 0),
    rotation_reason: w.rotation_reason ?? null,
    role: w.role || "author",
    status: w.status || "queued",
    model: w.model || rawSwarm.default_model || "",
    workspace_mode: w.workspace_mode || "inherit",
    workspace_dir: w.workspace_dir ?? null,
    branch: w.branch ?? null,
    conversation_id: w.conversation_id ?? null,
    conversation_title: w.conversation_title ?? "",
    mounted_folder: w.mounted_folder ?? null,
    queued_at: w.queued_at ?? null,
    started_at: w.started_at ?? null,
    last_progress_at: w.last_progress_at ?? null,
    completed_at: w.completed_at ?? null,
    merged_at: w.merged_at ?? null,
    merge_commit: w.merge_commit ?? null,
    retries: Number(w.retries ?? 0),
    brief_preview: brief.slice(0, 320),
    brief_length: brief.length,
    last_progress_steps: Array.isArray(w.last_progress_steps) ? w.last_progress_steps.slice(-40) : [],
    auto_approved_actions: Array.isArray(w.auto_approved_actions) ? w.auto_approved_actions.slice(-50) : [],
    pending_actions: Array.isArray(w.pending_actions) ? w.pending_actions : [],
    pending_prompt: w.pending_prompt ?? null,
    latest_response_preview: latestResponse.slice(0, 1500),
    latest_response_length: latestResponse.length,
    touched_files: Array.isArray(w.touched_files) ? w.touched_files.slice(0, 100) : [],
    git_summary_brief: gs
      ? {
          is_git_repo: Boolean(gs.is_git_repo),
          branch: gs.branch || w.branch || rawSwarm.base_branch || "",
          dirty: Boolean(gs.dirty),
          changed_files_count: Number(
            gs.changed_files_count ?? (Array.isArray(gs.changed_files) ? gs.changed_files.length : 0)
          ),
          changed_files: Array.isArray(gs.changed_files) ? gs.changed_files.slice(0, 50) : [],
          diff_stat: gs.diff_stat || "",
          commits_ahead: Number(gs.commits_ahead || 0),
        }
      : {
          is_git_repo: Boolean(rawSwarm.is_git_repo),
          branch: w.branch || rawSwarm.base_branch || "",
          dirty: false,
          changed_files_count: 0,
          changed_files: [],
          diff_stat: "",
          commits_ahead: 0,
        },
    error: w.error ?? null,
  };
}

function formatSwarmForSnapshot(rawSwarm, boardEntries) {
  return {
    swarm_id: rawSwarm.id,
    title: rawSwarm.title,
    repo_dir: rawSwarm.repo_dir,
    is_git_repo: Boolean(rawSwarm.is_git_repo),
    base_branch: rawSwarm.base_branch ?? null,
    base_commit: rawSwarm.base_commit ?? null,
    max_concurrency: rawSwarm.max_concurrency,
    default_model: rawSwarm.default_model,
    auto_approve: Boolean(rawSwarm.auto_approve),
    stall_timeout_seconds: rawSwarm.stall_timeout_seconds,
    default_session_policy: rawSwarm.default_session_policy ?? DEFAULT_SESSION_POLICY,
    max_session_tasks: rawSwarm.max_session_tasks ?? DEFAULT_MAX_SESSION_TASKS,
    session_ttl_hours: rawSwarm.session_ttl_hours ?? DEFAULT_SESSION_TTL_HOURS,
    persistent_worktrees: rawSwarm.persistent_worktrees ?? DEFAULT_PERSISTENT_WORKTREES,
    created_at: rawSwarm.created_at,
    updated_at: rawSwarm.updated_at,
    dashboard_path: path.join(getSwarmHome(), rawSwarm.id, "dashboard.md"),
    worker_counts: countWorkersByStatus(rawSwarm),
    workers: Object.values(rawSwarm.workers || {}).map((w) => formatWorkerForSnapshot(rawSwarm, w)),
    board: boardEntries.map((e) => ({
      seq: e.seq,
      timestamp: e.timestamp,
      from: e.from,
      to: e.to,
      kind: e.kind,
      text: typeof e.text === "string" && e.text.length > 2000 ? `${e.text.slice(0, 2000)}…` : e.text || "",
      ...(e.meta !== undefined ? { meta: e.meta } : {}),
    })),
  };
}

/**
 * Pure disk-only panel snapshot builder shared by `gemini_swarm_panel` and `gemini_swarm_app_state`.
 * Never invokes `runAx` or switches Gemini App windows.
 */
export async function buildPanelSnapshot({ swarm_id, board_since = 0, board_limit = 80 } = {}) {
  const generatedAt = new Date().toISOString();
  const swarms = await listSwarms();
  const requestedId = typeof swarm_id === "string" ? swarm_id.trim() : "";
  const clampedLimit = Math.max(1, Math.min(300, Math.trunc(board_limit || 80)));
  const clampedSince = Math.max(0, Math.trunc(board_since || 0));

  let warning;
  let rawSwarm = null;

  if (requestedId) {
    if (isSafeIdentifier(requestedId)) {
      try {
        rawSwarm = await loadSwarm(requestedId);
      } catch {
        rawSwarm = null;
      }
    }
    if (!rawSwarm) {
      warning = `Swarm '${requestedId}' not found`;
      const fallbackId = swarms[0]?.swarm_id ?? null;
      if (fallbackId) {
        try {
          rawSwarm = await loadSwarm(fallbackId);
        } catch {
          rawSwarm = null;
        }
      }
    }
  } else if (swarms.length > 0) {
    const latestId = swarms[0].swarm_id;
    try {
      rawSwarm = await loadSwarm(latestId);
    } catch {
      rawSwarm = null;
    }
  }

  let formattedSwarm = null;
  let selectedSwarmId = null;
  let sessionPool = null;
  if (rawSwarm) {
    selectedSwarmId = rawSwarm.id;
    const boardEntries = await readBoard(rawSwarm.id, {
      since: clampedSince,
      limit: clampedLimit,
    });
    formattedSwarm = formatSwarmForSnapshot(rawSwarm, boardEntries);

    if (rawSwarm.repo_dir) {
      try {
        const pool = await loadProjectPool(rawSwarm.repo_dir);
        await reclaimStaleSlotLocks(pool, loadSwarm);
        sessionPool = await formatProjectPoolSummary(pool, {
          maxSessionTasks: rawSwarm.max_session_tasks ?? DEFAULT_MAX_SESSION_TASKS,
          sessionTtlHours: rawSwarm.session_ttl_hours ?? DEFAULT_SESSION_TTL_HOURS,
        });
      } catch {
        sessionPool = null;
      }
    }
  }

  return {
    ok: true,
    generated_at: generatedAt,
    ...(warning ? { warning } : {}),
    selected_swarm_id: selectedSwarmId,
    swarms,
    swarm: formattedSwarm,
    session_pool: sessionPool,
  };
}

/**
 * Build a concise text summary for model consumption in `gemini_swarm_panel`.
 */
export function buildCompactPanelSummary(snapshot) {
  return {
    ok: snapshot.ok,
    generated_at: snapshot.generated_at,
    ...(snapshot.warning ? { warning: snapshot.warning } : {}),
    selected_swarm_id: snapshot.selected_swarm_id,
    swarms_count: snapshot.swarms.length,
    session_pool_slots: snapshot.session_pool?.slots?.length ?? 0,
    swarm: snapshot.swarm
      ? {
          swarm_id: snapshot.swarm.swarm_id,
          title: snapshot.swarm.title,
          repo_dir: snapshot.swarm.repo_dir,
          base_branch: snapshot.swarm.base_branch,
          max_concurrency: snapshot.swarm.max_concurrency,
          default_model: snapshot.swarm.default_model,
          default_session_policy: snapshot.swarm.default_session_policy,
          persistent_worktrees: snapshot.swarm.persistent_worktrees,
          worker_counts: snapshot.swarm.worker_counts,
          workers: snapshot.swarm.workers.map((w) => ({
            name: w.name,
            slot: w.slot,
            session_origin: w.session_origin,
            session_turn: w.session_turn,
            role: w.role,
            status: w.status,
            model: w.model,
            branch: w.branch,
            conversation_id: w.conversation_id,
            changed_files_count: w.git_summary_brief.changed_files_count,
            error: w.error,
          })),
          board_messages_returned: snapshot.swarm.board.length,
        }
      : null,
  };
}

async function runGit(cwd, args, { timeout = 8000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return execFileAsync("git", ["-C", cwd, ...args], { timeout, maxBuffer });
}

async function directoryExists(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    const st = await fs.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function unquoteGitPath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Build bounded synthetic unified diff blocks for untracked text files inside `workspaceDir`.
 */
async function buildUntrackedDiffPreview(workspaceDir, untrackedRelPaths, maxCharsBudget) {
  if (!untrackedRelPaths.length || maxCharsBudget <= 0) {
    return "";
  }

  const rootResolved = path.resolve(workspaceDir);
  const chunks = [];
  let used = 0;
  const maxFilesToPreview = 20;

  for (let i = 0; i < untrackedRelPaths.length; i += 1) {
    if (i >= maxFilesToPreview || used >= maxCharsBudget) {
      const remaining = untrackedRelPaths.length - i;
      if (remaining > 0) {
        chunks.push(`# ... ${remaining} more untracked file(s) not previewed`);
      }
      break;
    }

    const cleanRel = unquoteGitPath(untrackedRelPaths[i]);
    const absPath = path.resolve(rootResolved, cleanRel);
    if (!absPath.startsWith(rootResolved + path.sep)) {
      continue;
    }

    try {
      const lst = await fs.lstat(absPath);
      if (!lst.isFile()) {
        continue;
      }

      const maxReadBytes = Math.min(lst.size, Math.max(4096, (maxCharsBudget - used) * 4));
      const fh = await fs.open(absPath, "r");
      let buf;
      try {
        buf = Buffer.allocUnsafe(maxReadBytes);
        let offset = 0;
        while (offset < maxReadBytes) {
          const { bytesRead } = await fh.read(buf, offset, maxReadBytes - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        buf = buf.subarray(0, offset);
      } finally {
        await fh.close();
      }

      let isBinary = false;
      const probeLen = Math.min(buf.length, 8192);
      for (let b = 0; b < probeLen; b += 1) {
        if (buf[b] === 0) {
          isBinary = true;
          break;
        }
      }

      if (isBinary) {
        const binBlock = `diff --git a/${cleanRel} b/${cleanRel}\nnew file mode 100644\nBinary untracked file ${cleanRel} (${lst.size} bytes)\n`;
        chunks.push(binBlock);
        used += binBlock.length;
        continue;
      }

      const content = buf.toString("utf8");
      const rawLines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.length ? content.split("\n") : [];
      const plusBody = rawLines.map((l) => `+${l}`).join("\n");
      const header =
        `diff --git a/${cleanRel} b/${cleanRel}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ b/${cleanRel}\n` +
        `@@ -0,0 +${rawLines.length ? `1,${rawLines.length}` : "0,0"} @@\n`;
      const block = rawLines.length ? `${header}${plusBody}\n` : header;
      chunks.push(block);
      used += block.length;
    } catch {
      // Skip unreadable untracked entry safely
    }
  }

  return chunks.join("\n");
}

function truncateDiff(rawDiff, maxDiffChars) {
  if (!rawDiff) {
    return { diff: "", diff_truncated: false };
  }
  if (rawDiff.length > maxDiffChars) {
    return {
      diff: `${rawDiff.slice(0, maxDiffChars)}\n... [truncated at ${maxDiffChars}/${rawDiff.length} chars]`,
      diff_truncated: true,
    };
  }
  return {
    diff: rawDiff,
    diff_truncated: false,
  };
}

async function tryInspectMergeCommit(swarm, worker, { includeDiff, clampedMax }) {
  if (!swarm?.is_git_repo || !worker?.merge_commit || !swarm.repo_dir || !(await directoryExists(swarm.repo_dir))) {
    return null;
  }
  try {
    const mc = worker.merge_commit;
    let diffStat = "";
    let changedFiles = [];
    let rawDiff = "";

    try {
      const { stdout: statOut } = await runGit(swarm.repo_dir, ["diff", "--stat", `${mc}^1..${mc}`]);
      diffStat = statOut.trim();
      const { stdout: nsOut } = await runGit(swarm.repo_dir, ["diff", "--name-status", `${mc}^1..${mc}`]);
      changedFiles = nsOut
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const parts = l.split(/\t+/);
          return `${(parts[0] || "M").slice(0, 1)}  ${parts[parts.length - 1] || ""}`.trimEnd();
        });
      if (includeDiff) {
        const { stdout: diffOut } = await runGit(swarm.repo_dir, ["diff", `${mc}^1..${mc}`]);
        rawDiff = diffOut;
      }
    } catch {
      // Fallback for single-parent or root commits
      const { stdout: statOut } = await runGit(swarm.repo_dir, ["show", "--stat", "--format=", mc]);
      diffStat = statOut.trim();
      const { stdout: nsOut } = await runGit(swarm.repo_dir, ["show", "--name-status", "--format=", mc]);
      changedFiles = nsOut
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const parts = l.split(/\t+/);
          return `${(parts[0] || "M").slice(0, 1)}  ${parts[parts.length - 1] || ""}`.trimEnd();
        });
      if (includeDiff) {
        const { stdout: diffOut } = await runGit(swarm.repo_dir, ["show", "--format=", mc]);
        rawDiff = diffOut;
      }
    }

    const bounded = includeDiff ? truncateDiff(rawDiff, clampedMax) : { diff: "", diff_truncated: false };

    return {
      available: true,
      is_git_repo: true,
      source: "merge_commit",
      worktree_exists: false,
      branch: worker.branch || swarm.base_branch || null,
      merge_commit: mc,
      dirty: false,
      commits_ahead: 0,
      changed_files_count: changedFiles.length,
      changed_files: changedFiles.slice(0, 200),
      diff_stat: diffStat,
      diff: bounded.diff,
      diff_truncated: bounded.diff_truncated,
    };
  } catch {
    return null;
  }
}

/**
 * Safely inspect live Git state for a worker without throwing when Git or the worktree is unavailable.
 */
export async function inspectLiveWorkerGit(
  swarm,
  worker,
  { includeDiff = true, maxDiffChars = 60_000 } = {}
) {
  const clampedMax = Math.max(256, Math.min(300_000, Math.trunc(maxDiffChars || 60_000)));

  // 1. Merged worker with a recorded merge_commit: ALWAYS inspect merge_commit FIRST!
  //    With persistent slot worktrees, worker.workspace_dir stays on disk and gets reused by later swarms.
  let triedMergeCommit = false;
  if (worker?.status === "merged" && worker?.merge_commit) {
    triedMergeCommit = true;
    const mergedResult = await tryInspectMergeCommit(swarm, worker, { includeDiff, clampedMax });
    if (mergedResult) {
      return mergedResult;
    }
  }

  // 2. Live worktree / workspace directory on disk (skip for finalized persistent slots to prevent cross-swarm diff leaks!)
  const skipLiveWorktree =
    (worker?.status === "killed" || worker?.status === "merged") && worker?.slot_persistent === true;

  if (
    !skipLiveWorktree &&
    swarm?.is_git_repo &&
    worker?.workspace_dir &&
    (await directoryExists(worker.workspace_dir))
  ) {
    try {
      const { stdout: branchOut } = await runGit(worker.workspace_dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const { stdout: statusOut } = await runGit(worker.workspace_dir, ["status", "--porcelain", "-uall"]);
      const porcelainLines = statusOut
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean);

      const untrackedPaths = porcelainLines
        .filter((l) => l.startsWith("?? "))
        .map((l) => l.slice(3));

      let commitsAhead = 0;
      let baseRef = null;
      if (worker.workspace_mode === "worktree") {
        if (swarm.repo_dir && (await directoryExists(swarm.repo_dir)) && worker.branch) {
          try {
            const { stdout: mbOut } = await runGit(swarm.repo_dir, ["merge-base", "HEAD", worker.branch]);
            if (mbOut.trim()) baseRef = mbOut.trim();
          } catch {
            // Fall back to base_commit
          }
        }
        if (!baseRef && swarm.base_commit) {
          baseRef = swarm.base_commit;
        }
        if (baseRef) {
          try {
            const { stdout: aheadOut } = await runGit(worker.workspace_dir, [
              "rev-list",
              "--count",
              `${baseRef}..HEAD`,
            ]);
            commitsAhead = Number.parseInt(aheadOut.trim(), 10) || 0;
          } catch {
            commitsAhead = 0;
          }
        }
      }

      // Combine porcelain files with any files committed on the worker branch ahead of baseRef
      const changedFiles = [...porcelainLines];
      const seenPaths = new Set(
        porcelainLines.map((line) => unquoteGitPath(line.slice(3).split(" -> ").pop() || line.slice(3)))
      );

      if (commitsAhead > 0 && baseRef) {
        try {
          const { stdout: committedOut } = await runGit(worker.workspace_dir, [
            "diff",
            "--name-status",
            `${baseRef}..HEAD`,
          ]);
          for (const rawLine of committedOut.split("\n").map((l) => l.trim()).filter(Boolean)) {
            const parts = rawLine.split(/\t+/);
            const statusCode = (parts[0] || "M").slice(0, 1);
            const filePath = parts[parts.length - 1] || "";
            if (filePath && !seenPaths.has(unquoteGitPath(filePath))) {
              seenPaths.add(unquoteGitPath(filePath));
              changedFiles.push(`${statusCode}  ${filePath}`);
            }
          }
        } catch {
          // Non-fatal
        }
      }

      // Diff target: compare against baseRef when branch has commits so both committed + uncommitted changes appear
      const diffTargetArgs = commitsAhead > 0 && baseRef ? [baseRef] : ["HEAD"];
      let diffStat = "";
      try {
        const { stdout: statOut } = await runGit(worker.workspace_dir, ["diff", "--stat", ...diffTargetArgs]);
        diffStat = statOut.trim();
      } catch {
        try {
          const { stdout: statFallback } = await runGit(worker.workspace_dir, ["diff", "--stat"]);
          diffStat = statFallback.trim();
        } catch {
          diffStat = "";
        }
      }

      if (untrackedPaths.length > 0) {
        const untrackedNote = `${untrackedPaths.length} untracked file(s): ${untrackedPaths
          .slice(0, 8)
          .map(unquoteGitPath)
          .join(", ")}${untrackedPaths.length > 8 ? ", …" : ""}`;
        diffStat = diffStat ? `${diffStat}\n(${untrackedNote})` : untrackedNote;
      }

      let diff = "";
      let diffTruncated = false;
      if (includeDiff && (changedFiles.length > 0 || commitsAhead > 0)) {
        let trackedDiff = "";
        try {
          const { stdout: diffOut } = await runGit(worker.workspace_dir, ["diff", ...diffTargetArgs]);
          trackedDiff = diffOut;
        } catch {
          try {
            const { stdout: diffFallback } = await runGit(worker.workspace_dir, ["diff"]);
            trackedDiff = diffFallback;
          } catch {
            trackedDiff = "";
          }
        }

        let combinedDiff = trackedDiff;
        if (untrackedPaths.length > 0 && combinedDiff.length < clampedMax + 1024) {
          const untrackedDiff = await buildUntrackedDiffPreview(
            worker.workspace_dir,
            untrackedPaths,
            Math.max(2048, clampedMax - combinedDiff.length + 1024)
          );
          if (untrackedDiff) {
            combinedDiff = combinedDiff.trim()
              ? `${combinedDiff.trimEnd()}\n\n${untrackedDiff}`
              : untrackedDiff;
          }
        }

        const bounded = truncateDiff(combinedDiff, clampedMax);
        diff = bounded.diff;
        diffTruncated = bounded.diff_truncated;
      }

      return {
        available: true,
        is_git_repo: true,
        source: "worktree",
        worktree_exists: true,
        branch: branchOut.trim() || worker.branch || null,
        dirty: porcelainLines.length > 0,
        commits_ahead: commitsAhead,
        changed_files_count: changedFiles.length,
        changed_files: changedFiles.slice(0, 200),
        diff_stat: diffStat,
        diff,
        diff_truncated: diffTruncated,
      };
    } catch {
      // Fall through to merge_commit / cached fallback if worktree git failed
    }
  }

  // 3. Fallback merge_commit check if not already tried above
  if (!triedMergeCommit && worker?.merge_commit) {
    const mergedResult = await tryInspectMergeCommit(swarm, worker, { includeDiff, clampedMax });
    if (mergedResult) {
      return mergedResult;
    }
  }

  // 4. Cached git_summary stored in swarm.json
  if (worker?.git_summary) {
    const cached = worker.git_summary;
    const rawDiff = includeDiff && typeof cached.diff === "string" ? cached.diff : "";
    const bounded = includeDiff
      ? truncateDiff(rawDiff, clampedMax)
      : { diff: "", diff_truncated: false };

    return {
      ...cached,
      available: Boolean(cached.is_git_repo !== false),
      is_git_repo: Boolean(cached.is_git_repo !== false),
      source: "cached",
      worktree_exists: false,
      branch: cached.branch || worker.branch || swarm?.base_branch || null,
      dirty: Boolean(cached.dirty),
      commits_ahead: Number(cached.commits_ahead || 0),
      changed_files_count: Number(
        cached.changed_files_count ?? (Array.isArray(cached.changed_files) ? cached.changed_files.length : 0)
      ),
      changed_files: Array.isArray(cached.changed_files) ? cached.changed_files : [],
      diff_stat: cached.diff_stat || "",
      diff: bounded.diff,
      diff_truncated: includeDiff ? Boolean(cached.diff_truncated || bounded.diff_truncated) : false,
    };
  }

  // 5. No git data available
  return {
    available: false,
    is_git_repo: Boolean(swarm?.is_git_repo),
    source: "none",
    worktree_exists: false,
    branch: worker?.branch || null,
    dirty: false,
    commits_ahead: 0,
    changed_files_count: 0,
    changed_files: [],
    diff_stat: "",
    diff: "",
    diff_truncated: false,
  };
}

/**
 * Load full worker details + live Git diff for the panel drawer/modal (`gemini_swarm_app_worker_detail`).
 */
export async function buildWorkerDetail({
  swarm_id,
  worker_name,
  include_diff = true,
  max_diff_chars = 60_000,
}) {
  const swarmId = typeof swarm_id === "string" ? swarm_id.trim() : "";
  if (!isSafeIdentifier(swarmId)) {
    throw new Error(`Invalid or missing swarm_id '${swarm_id || ""}'.`);
  }
  const swarm = await loadSwarm(swarmId);

  const rawWorkerName = typeof worker_name === "string" ? worker_name.trim() : "";
  const normalizedName = rawWorkerName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const worker = swarm.workers?.[rawWorkerName] || swarm.workers?.[normalizedName];
  if (!worker) {
    throw new Error(`Worker '${rawWorkerName}' not found in swarm '${swarm.id}'.`);
  }

  const liveGit = await inspectLiveWorkerGit(swarm, worker, {
    includeDiff: include_diff !== false,
    maxDiffChars: max_diff_chars,
  });

  // Bound oversized text fields defensively so CallToolResult always remains well under 1 MiB
  const fullBrief = typeof worker.brief === "string" ? worker.brief : "";
  const fullResponse = typeof worker.latest_response === "string" ? worker.latest_response : "";
  const safeBrief =
    fullBrief.length > 100_000 ? `${fullBrief.slice(0, 100_000)}\n... [truncated]` : fullBrief;
  const safeResponse =
    fullResponse.length > 180_000 ? `${fullResponse.slice(0, 180_000)}\n... [truncated]` : fullResponse;

  return {
    ok: true,
    swarm_id: swarm.id,
    repo_dir: swarm.repo_dir,
    base_branch: swarm.base_branch ?? null,
    worker: {
      ...worker,
      merge_commit: worker.merge_commit ?? null,
      brief: safeBrief,
      latest_response: safeResponse,
      live_git: liveGit,
    },
  };
}

/**
 * Focus and switch the macOS Gemini App window to a specific worker conversation (`gemini_swarm_app_open_gemini`).
 */
export async function openGeminiConversation(runAx, { conversation_id }) {
  const convId = typeof conversation_id === "string" ? conversation_id.trim() : "";
  if (!convId) {
    throw new Error("conversation_id must be a non-empty string.");
  }
  const data = await runAx(["open-conversation", convId, "--last", "1"], { timeoutMs: 25_000 });
  return {
    ok: true,
    id: data?.id || data?.conversation_id || convId,
    title: data?.title || data?.conversation_title || "",
    model: data?.model || "",
    mounted_folder: data?.mounted_folder || null,
  };
}

/**
 * Register the MCP App UI resource (`ui://anti2gemini/swarm-panel.html`), the entrypoint tool (`gemini_swarm_panel`),
 * and the three app-only tools (`gemini_swarm_app_state`, `gemini_swarm_app_worker_detail`, `gemini_swarm_app_open_gemini`).
 */
export function registerPanelSupport(server, { runAx, formatToolError }) {
  const toError =
    formatToolError ||
    ((err) => ({
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    }));

  // 1. UI Resource: ui://anti2gemini/swarm-panel.html
  server.registerResource(
    PANEL_RESOURCE_NAME,
    PANEL_RESOURCE_URI,
    {
      title: PANEL_RESOURCE_TITLE,
      description:
        "Interactive Gemini-Swarm visual dashboard panel (live worker cards, concurrency slots, shared board timeline, git diffs, and interactive controls).",
      mimeType: PANEL_RESOURCE_MIME_TYPE,
      _meta: PANEL_RESOURCE_META,
    },
    async (uri) => {
      const html = await loadPanelHtml();
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: PANEL_RESOURCE_MIME_TYPE,
            text: html,
            _meta: PANEL_RESOURCE_META,
          },
        ],
      };
    }
  );

  // 2. Entrypoint Tool: gemini_swarm_panel
  server.registerTool(
    "gemini_swarm_panel",
    {
      title: "Gemini Swarm",
      description:
        "Open or refresh the interactive Gemini-Swarm visual dashboard panel (side pane & global sidebar) showing live worker cards, concurrency slots, shared board timeline, git diffs, and interactive controls (poll, send, merge, kill, open in Gemini App).",
      inputSchema: {
        swarm_id: z
          .string()
          .optional()
          .describe(
            "Optional Swarm ID to display. If omitted or blank, automatically selects the most recently updated swarm."
          ),
        board_limit: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .default(80)
          .describe("Maximum recent shared board timeline entries to include (1-300, default: 80)."),
      },
      _meta: PANEL_TOOL_META,
    },
    async ({ swarm_id, board_limit } = {}) => {
      try {
        const snapshot = await buildPanelSnapshot({
          swarm_id,
          board_since: 0,
          board_limit,
        });
        const compactSummary = buildCompactPanelSummary(snapshot);
        return {
          content: [{ type: "text", text: JSON.stringify(compactSummary, null, 2) }],
          structuredContent: snapshot,
        };
      } catch (err) {
        return toError(err);
      }
    }
  );

  // 3. App-only Tool 1: gemini_swarm_app_state (pure disk-only zero-flicker refresh)
  server.registerTool(
    "gemini_swarm_app_state",
    {
      title: "Gemini Swarm App State",
      description:
        "App-only zero-flicker disk state reader for the Gemini-Swarm visual panel (reads swarm.json, board.jsonl, and saved swarms list without invoking Gemini App).",
      inputSchema: {
        swarm_id: z
          .string()
          .optional()
          .describe("Optional Swarm ID to read. Omit or leave blank to auto-select the most recently updated swarm."),
        board_since: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe("Only return board entries with seq > board_since (default: 0)."),
        board_limit: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .default(80)
          .describe("Maximum board entries to return (1-300, default: 80)."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    async ({ swarm_id, board_since, board_limit } = {}) => {
      try {
        const payload = await buildPanelSnapshot({
          swarm_id,
          board_since,
          board_limit,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        return toError(err);
      }
    }
  );

  // 4. App-only Tool 2: gemini_swarm_app_worker_detail
  server.registerTool(
    "gemini_swarm_app_worker_detail",
    {
      title: "Gemini Swarm Worker Detail",
      description:
        "App-only inspector returning a swarm worker's full brief, response, touched files, and live git status/diff (from active worktree, merge commit, or cached summary).",
      inputSchema: {
        swarm_id: z.string().min(1).describe("Swarm ID."),
        worker_name: z.string().min(1).describe("Worker name to inspect."),
        include_diff: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include unified git diff output (default: true)."),
        max_diff_chars: z
          .number()
          .int()
          .min(256)
          .max(300_000)
          .optional()
          .default(60_000)
          .describe("Maximum characters of git diff to return (default: 60000)."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    async ({ swarm_id, worker_name, include_diff, max_diff_chars }) => {
      try {
        const payload = await buildWorkerDetail({
          swarm_id,
          worker_name,
          include_diff,
          max_diff_chars,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      } catch (err) {
        return toError(err);
      }
    }
  );

  // 5. App-only Tool 3: gemini_swarm_app_open_gemini
  server.registerTool(
    "gemini_swarm_app_open_gemini",
    {
      title: "Open Worker in Gemini App",
      description:
        "App-only action to focus macOS Gemini App and switch directly to a swarm worker's conversation.",
      inputSchema: {
        conversation_id: z.string().min(1).describe("Gemini App conversation ID or title to open."),
      },
      _meta: APP_ONLY_TOOL_META,
    },
    async ({ conversation_id }) => {
      try {
        const payload = await openGeminiConversation(runAx, { conversation_id });
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err) {
        return toError(err);
      }
    }
  );
}
