import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveUserPath,
  verifyDirectoryExists,
  buildPromptWithFiles,
  inspectGitWorkspace,
} from "./lib.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_SWARM_MODEL = "Carbon 高";
export const DEFAULT_MAX_CONCURRENCY = 3;
export const DEFAULT_STALL_TIMEOUT_SECONDS = 600;

export function getSwarmHome() {
  if (process.env.ANTI2GEMINI_SWARM_HOME) {
    return resolveUserPath(process.env.ANTI2GEMINI_SWARM_HOME);
  }
  return path.join(os.homedir(), ".gemini", "anti2gemini-swarms");
}

const LEGACY_WORKTREE_BASE = "/tmp/anti2gemini-worktrees";

export function getWorktreeBaseDir() {
  if (process.env.ANTI2GEMINI_WORKTREE_BASE) {
    return resolveUserPath(process.env.ANTI2GEMINI_WORKTREE_BASE);
  }
  const uidSuffix = typeof process.geteuid === "function" ? process.geteuid() : "user";
  return `${LEGACY_WORKTREE_BASE}-${uidSuffix}`;
}

function isManagedWorktreePath(dirPath) {
  if (!dirPath) return false;
  const resolved = path.resolve(dirPath);
  const bases = [path.resolve(getWorktreeBaseDir())];
  if (!process.env.ANTI2GEMINI_WORKTREE_BASE) {
    bases.push(path.resolve(LEGACY_WORKTREE_BASE));
  }
  return bases.some((base) => resolved.startsWith(base + path.sep));
}

function sanitizeName(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    throw new Error(`Invalid worker name '${raw}'. Use lowercase letters, digits, '-' or '_'.`);
  }
  return cleaned;
}

function generateSwarmId() {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(2, 12);
  const rand = crypto.randomBytes(2).toString("hex");
  return `sw-${ts}-${rand}`;
}

async function git(cwd, args, { timeout = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return execFileAsync("git", ["-C", cwd, ...args], { timeout, maxBuffer });
}

async function isGitRepo(dirPath) {
  try {
    const { stdout } = await git(dirPath, ["rev-parse", "--is-inside-work-tree"]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function getGitHeadInfo(dirPath) {
  const { stdout: branch } = await git(dirPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const { stdout: commit } = await git(dirPath, ["rev-parse", "HEAD"]);
  const { stdout: status } = await git(dirPath, ["status", "--porcelain"]);
  const dirtyFiles = status
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  return {
    branch: branch.trim(),
    commit: commit.trim(),
    dirty: dirtyFiles.length > 0,
    dirty_files: dirtyFiles,
  };
}

function swarmDir(swarmId) {
  return path.join(getSwarmHome(), swarmId);
}

function swarmJsonPath(swarmId) {
  return path.join(swarmDir(swarmId), "swarm.json");
}

function boardJsonlPath(swarmId) {
  return path.join(swarmDir(swarmId), "board.jsonl");
}

function dashboardMdPath(swarmId) {
  return path.join(swarmDir(swarmId), "dashboard.md");
}

export async function loadSwarm(swarmId) {
  const p = swarmJsonPath(swarmId);
  try {
    const raw = await fs.readFile(p, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Swarm '${swarmId}' not found at ${p}: ${err.message}`);
  }
}

export async function listSwarms() {
  const home = getSwarmHome();
  try {
    const entries = await fs.readdir(home, { withFileTypes: true });
    const swarms = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      try {
        const s = await loadSwarm(ent.name);
        swarms.push({
          swarm_id: s.id,
          title: s.title,
          repo_dir: s.repo_dir,
          updated_at: s.updated_at,
          worker_counts: countWorkersByStatus(s),
        });
      } catch {
        // skip corrupted dir
      }
    }
    swarms.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
    return swarms;
  } catch {
    return [];
  }
}

async function appendBoard(swarm, { from, to = "all", kind = "note", text, meta = undefined }) {
  const dir = swarmDir(swarm.id);
  await fs.mkdir(dir, { recursive: true });
  swarm.board_seq = (swarm.board_seq || 0) + 1;
  const entry = {
    seq: swarm.board_seq,
    timestamp: new Date().toISOString(),
    from,
    to,
    kind,
    text,
    ...(meta ? { meta } : {}),
  };
  await fs.appendFile(boardJsonlPath(swarm.id), JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

export async function readBoard(swarmId, { since = 0, limit = 50 } = {}) {
  try {
    const raw = await fs.readFile(boardJsonlPath(swarmId), "utf8");
    const entries = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.seq > since);
    if (entries.length > limit) {
      return entries.slice(-limit);
    }
    return entries;
  } catch {
    return [];
  }
}

function countWorkersByStatus(swarm) {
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
  for (const w of Object.values(swarm.workers || {})) {
    counts.total += 1;
    if (counts[w.status] !== undefined) counts[w.status] += 1;
  }
  return counts;
}

export function renderDashboardMarkdown(swarm, boardEntries = []) {
  const counts = countWorkersByStatus(swarm);
  const lines = [
    `# Gemini Swarm: ${swarm.title}`,
    "",
    `- **Swarm ID:** \`${swarm.id}\``,
    `- **Repo:** \`${swarm.repo_dir}\`${swarm.is_git_repo ? ` (branch: \`${swarm.base_branch}\`)` : " (non-git)"}`,
    `- **Max Concurrency:** ${swarm.max_concurrency} | **Default Model:** \`${swarm.default_model}\` | **Auto-Approve:** ${swarm.auto_approve}`,
    `- **Summary:** total=${counts.total} | running=${counts.running} | queued=${counts.queued} | needs_approval=${counts.needs_approval} | completed=${counts.completed} | merged=${counts.merged} | stalled=${counts.stalled} | failed=${counts.failed}`,
    `- **Updated:** ${swarm.updated_at}`,
    "",
    "## Workers",
    "",
    "| Worker | Role | Status | Model | Workspace | Conversation | Summary |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
  ];

  for (const w of Object.values(swarm.workers || {})) {
    const wsLabel = w.workspace_mode === "worktree" ? (w.branch ? `worktree (\`${w.branch}\`)` : "worktree (pending)") : "inherit";
    const conv = w.conversation_id ? `\`${w.conversation_id}\`` : "—";
    const note =
      w.error ||
      (w.last_progress_steps?.length ? w.last_progress_steps.slice(-1)[0] : "") ||
      (w.latest_response ? w.latest_response.replace(/\s+/g, " ").slice(0, 80) : "—");
    lines.push(
      `| \`${w.name}\` | ${w.role} | **${w.status}** | ${w.model} | ${wsLabel} | ${conv} | ${note.replace(/\|/g, "\\|")} |`
    );
  }

  if (boardEntries.length > 0) {
    lines.push("", "## Recent Board Activity", "");
    for (const e of boardEntries.slice(-20)) {
      lines.push(`- **#${e.seq}** \`${e.from} -> ${e.to}\` [${e.kind}] ${e.text}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

async function saveSwarm(swarm) {
  swarm.updated_at = new Date().toISOString();
  const dir = swarmDir(swarm.id);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = swarmJsonPath(swarm.id) + ".tmp";
  await fs.writeFile(tmpPath, JSON.stringify(swarm, null, 2), "utf8");
  await fs.rename(tmpPath, swarmJsonPath(swarm.id));
  const recentBoard = await readBoard(swarm.id, { limit: 20 });
  await fs.writeFile(dashboardMdPath(swarm.id), renderDashboardMarkdown(swarm, recentBoard), "utf8");
}

async function ensureWorkerWorktree(swarm, worker) {
  if (worker.workspace_mode !== "worktree") {
    worker.workspace_dir = swarm.repo_dir;
    worker.branch = null;
    return;
  }
  const branchName = `gemini-swarm/${swarm.id}/${worker.name}`;
  const wtDir = path.join(getWorktreeBaseDir(), swarm.id, worker.name);
  await fs.mkdir(path.dirname(wtDir), { recursive: true });

  // Clean up any stale directory if reusing after retry
  try {
    await fs.stat(wtDir);
    worker.workspace_dir = wtDir;
    worker.branch = branchName;
    return;
  } catch {
    // does not exist yet
  }

  // Create new worktree branching from current HEAD so Wave 2 inherits Wave 1 merges
  try {
    await git(swarm.repo_dir, ["worktree", "add", "-b", branchName, wtDir, "HEAD"]);
  } catch {
    // If branch already exists from an earlier attempt, attach to it
    await git(swarm.repo_dir, ["worktree", "add", wtDir, branchName]);
  }
  worker.workspace_dir = wtDir;
  worker.branch = branchName;
}

async function cleanupWorkerWorktree(swarm, worker, { deleteBranch = false } = {}) {
  if (worker.workspace_mode !== "worktree") return;
  if (isManagedWorktreePath(worker.workspace_dir)) {
    try {
      await git(swarm.repo_dir, ["worktree", "remove", "--force", worker.workspace_dir]);
    } catch {
      await fs.rm(worker.workspace_dir, { recursive: true, force: true }).catch(() => {});
      await git(swarm.repo_dir, ["worktree", "prune"]).catch(() => {});
    }
  }
  if (deleteBranch && worker.branch) {
    try {
      await git(swarm.repo_dir, ["branch", "-D", worker.branch]);
    } catch {
      // ignore if already deleted
    }
  }
}

async function inspectWorktreeGit(swarm, worker, includeDiff = true) {
  if (!swarm.is_git_repo || !worker.workspace_dir) return undefined;
  const summary = await inspectGitWorkspace(worker.workspace_dir, { includeDiff });
  if (worker.workspace_mode === "worktree" && worker.branch) {
    try {
      const { stdout } = await git(swarm.repo_dir, ["rev-list", "--count", `HEAD..${worker.branch}`]);
      summary.commits_ahead = Number.parseInt(stdout.trim(), 10) || 0;
    } catch {
      summary.commits_ahead = 0;
    }
  }
  return summary;
}

/**
 * Create a Swarm orchestration controller backed by a `runAx` executor.
 */
export function createSwarmManager(runAx) {
  async function dispatchSingleWorker(swarm, worker) {
    try {
      await ensureWorkerWorktree(swarm, worker);

      const envHeader =
        worker.workspace_mode === "worktree"
          ? `[Swarm Worker: ${worker.name} | Role: ${worker.role} | Isolated Worktree: ${worker.workspace_dir}]\n` +
            `注意：如果需要在 Shell 中运行 Homebrew 工具（node/npm/python3/uv 等），请先执行 export PATH="/opt/homebrew/bin:$PATH"。\n\n`
          : `[Swarm Worker: ${worker.name} | Role: ${worker.role} | Workspace: ${worker.workspace_dir}]\n\n`;

      const { finalPrompt } = await buildPromptWithFiles(envHeader + worker.brief, worker.file_paths || []);

      const dispatchRes = await runAx(["dispatch-task"], {
        stdinJson: {
          prompt: finalPrompt,
          new_chat: true,
          mode: "assign",
          model: worker.model,
          workspace_dir: worker.workspace_dir,
        },
        timeoutMs: 90_000,
      });

      const now = new Date().toISOString();
      worker.status = dispatchRes.state === "completed" ? "completed" : "running";
      worker.conversation_id = dispatchRes.conversation_id || worker.conversation_id || null;
      worker.conversation_title = dispatchRes.conversation_title || "";
      worker.mounted_folder = dispatchRes.mounted_folder || path.basename(worker.workspace_dir);
      worker.started_at = worker.started_at || now;
      worker.last_progress_at = now;
      worker.last_progress_steps = dispatchRes.progress_steps || [];
      worker.error = null;

      await appendBoard(swarm, {
        from: "coordinator",
        to: worker.name,
        kind: "dispatched",
        text: `Dispatched to Gemini App (model=${worker.model}, workspace=${worker.workspace_mode}, conv=${worker.conversation_id || "pending"})`,
      });

      return { dispatched: true, worker };
    } catch (err) {
      worker.status = "failed";
      worker.error = err instanceof Error ? err.message : String(err);
      await appendBoard(swarm, {
        from: "coordinator",
        to: worker.name,
        kind: "error",
        text: `Dispatch failed: ${worker.error}`,
      });
      return { dispatched: false, worker, error: worker.error };
    }
  }

  async function promoteQueuedWorkers(swarm) {
    const promoted = [];
    const activeStatuses = new Set(["running", "needs_approval"]);
    let activeCount = Object.values(swarm.workers).filter((w) => activeStatuses.has(w.status)).length;

    const queued = Object.values(swarm.workers)
      .filter((w) => w.status === "queued")
      .sort((a, b) => (a.queued_at || "").localeCompare(b.queued_at || ""));

    for (const w of queued) {
      if (activeCount >= swarm.max_concurrency) break;
      const res = await dispatchSingleWorker(swarm, w);
      promoted.push({ name: w.name, status: w.status, conversation_id: w.conversation_id, error: res.error });
      if (activeStatuses.has(w.status)) {
        activeCount += 1;
      }
    }
    return promoted;
  }

  return {
    /**
     * 1. Create a new Gemini Swarm session.
     */
    async createSwarm({
      title,
      repo_dir,
      max_concurrency = DEFAULT_MAX_CONCURRENCY,
      default_model = DEFAULT_SWARM_MODEL,
      auto_approve = true,
      stall_timeout_seconds = DEFAULT_STALL_TIMEOUT_SECONDS,
    }) {
      const resolvedRepo = await verifyDirectoryExists(repo_dir);
      const gitRepo = await isGitRepo(resolvedRepo);
      const warnings = [];
      let baseBranch = null;
      let baseCommit = null;

      if (gitRepo) {
        const head = await getGitHeadInfo(resolvedRepo);
        baseBranch = head.branch;
        baseCommit = head.commit;
        if (head.dirty) {
          warnings.push(
            `Repository has ${head.dirty_files.length} uncommitted change(s). Isolated git worktrees branch from committed HEAD (${baseCommit.slice(0, 7)}) and will not include uncommitted edits.`
          );
        }
      } else {
        warnings.push("Target directory is not a Git repository; all workers will share the directory (workspace='inherit').");
      }

      const id = generateSwarmId();
      const clampedConc = Math.max(1, Math.min(6, Math.trunc(max_concurrency)));
      const now = new Date().toISOString();

      const swarm = {
        id,
        title: title.trim(),
        repo_dir: resolvedRepo,
        is_git_repo: gitRepo,
        base_branch: baseBranch,
        base_commit: baseCommit,
        max_concurrency: clampedConc,
        default_model: (default_model || DEFAULT_SWARM_MODEL).trim(),
        auto_approve: Boolean(auto_approve),
        stall_timeout_seconds: Math.max(60, Math.trunc(stall_timeout_seconds)),
        board_seq: 0,
        created_at: now,
        updated_at: now,
        workers: {},
      };

      await appendBoard(swarm, {
        from: "coordinator",
        to: "all",
        kind: "created",
        text: `Swarm '${swarm.title}' created on ${resolvedRepo} (max_concurrency=${clampedConc}, default_model=${swarm.default_model})`,
      });
      await saveSwarm(swarm);

      return {
        ok: true,
        swarm_id: swarm.id,
        title: swarm.title,
        repo_dir: swarm.repo_dir,
        is_git_repo: swarm.is_git_repo,
        base_branch: swarm.base_branch,
        max_concurrency: swarm.max_concurrency,
        default_model: swarm.default_model,
        auto_approve: swarm.auto_approve,
        dashboard_path: dashboardMdPath(swarm.id),
        warnings,
      };
    },

    /**
     * 2. Add one or more workers to a Swarm; immediately dispatches up to `max_concurrency`, queuing the rest.
     */
    async addWorkers({ swarm_id, workers }) {
      const swarm = await loadSwarm(swarm_id);
      if (!Array.isArray(workers) || workers.length === 0) {
        throw new Error("Provide a non-empty 'workers' array.");
      }

      const added = [];
      for (const spec of workers) {
        const name = sanitizeName(spec.name);
        if (swarm.workers[name]) {
          throw new Error(`Worker '${name}' already exists in swarm '${swarm_id}'.`);
        }
        const role = spec.role || "author";
        let workspaceMode = spec.workspace || (role === "author" ? "worktree" : "inherit");
        if (workspaceMode === "worktree" && !swarm.is_git_repo) {
          workspaceMode = "inherit";
        }
        const now = new Date().toISOString();
        const record = {
          name,
          role,
          workspace_mode: workspaceMode,
          workspace_dir: workspaceMode === "inherit" ? swarm.repo_dir : null,
          branch: null,
          model: (spec.model || swarm.default_model || DEFAULT_SWARM_MODEL).trim(),
          brief: spec.brief,
          file_paths: spec.file_paths || [],
          status: "queued",
          queued_at: now,
          started_at: null,
          last_progress_at: null,
          completed_at: null,
          merged_at: null,
          retries: 0,
          conversation_id: null,
          conversation_title: "",
          mounted_folder: null,
          last_progress_steps: [],
          auto_approved_actions: [],
          pending_actions: [],
          pending_prompt: null,
          latest_response: "",
          touched_files: [],
          git_summary: null,
          error: null,
        };
        swarm.workers[name] = record;
        added.push(name);
        await appendBoard(swarm, {
          from: "coordinator",
          to: name,
          kind: "brief",
          text: `[${role}/${workspaceMode}/${record.model}] ${spec.brief.replace(/\s+/g, " ").slice(0, 220)}`,
        });
      }

      const promoted = await promoteQueuedWorkers(swarm);
      await saveSwarm(swarm);

      return {
        ok: true,
        swarm_id: swarm.id,
        added,
        dispatched_now: promoted,
        worker_counts: countWorkersByStatus(swarm),
        workers: Object.values(swarm.workers).map((w) => ({
          name: w.name,
          role: w.role,
          status: w.status,
          model: w.model,
          workspace_mode: w.workspace_mode,
          workspace_dir: w.workspace_dir,
          branch: w.branch,
          conversation_id: w.conversation_id,
          error: w.error,
        })),
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },

    /**
     * 3. Poll all active workers (zero-flicker sidebar scan first), auto-approve pending prompts,
     *    collect completed outputs + git diffs, detect stalls, and promote queued workers.
     */
    async pollSwarm({
      swarm_id,
      deep_check = false,
      auto_approve = undefined,
      auto_dispatch_queued = true,
      auto_retry_stalled = false,
      include_diff = true,
    }) {
      const swarm = await loadSwarm(swarm_id);
      const effectiveAutoApprove = auto_approve === undefined ? swarm.auto_approve : Boolean(auto_approve);
      const activeWorkers = Object.values(swarm.workers).filter(
        (w) => w.status === "running" || w.status === "needs_approval"
      );

      // Zero-flicker sidebar scan first!
      const sidebarMap = new Map();
      if (activeWorkers.length > 0) {
        try {
          const listRes = await runAx(["list-conversations", "--limit", "30"], { timeoutMs: 25_000 });
          for (const c of listRes.conversations || []) {
            sidebarMap.set(c.id, c);
          }
        } catch {
          // Fall back to deep per-worker inspection if sidebar scan fails
        }
      }

      const newlyCompleted = [];
      const needsAttention = [];
      const stalledWorkers = [];
      const autoApprovedSummary = [];
      const nowMs = Date.now();

      for (const worker of activeWorkers) {
        const sb = worker.conversation_id ? sidebarMap.get(worker.conversation_id) : null;
        const lastProgMs = worker.last_progress_at ? Date.parse(worker.last_progress_at) : nowMs;
        const elapsedSinceProgress = Math.max(0, (nowMs - lastProgMs) / 1000);
        const approachingStall = elapsedSinceProgress >= swarm.stall_timeout_seconds;

        // Skip switching window when sidebar clearly reports 'running' and not deep_check / not stalled!
        if (!deep_check && !approachingStall && worker.status === "running" && sb && sb.status === "running") {
          continue;
        }

        // Switch into worker's conversation to inspect / auto-approve / collect final output
        const args = ["task-status"];
        if (worker.conversation_id) {
          args.push("--conversation", worker.conversation_id);
        } else if (worker.conversation_title) {
          args.push("--conversation", worker.conversation_title);
        }
        if (!effectiveAutoApprove) {
          args.push("--no-auto-approve");
        }

        let snap;
        try {
          snap = await runAx(args, { timeoutMs: 35_000 });
        } catch (err) {
          worker.error = err instanceof Error ? err.message : String(err);
          continue;
        }

        if (snap.conversation_id && !worker.conversation_id) {
          worker.conversation_id = snap.conversation_id;
        }
        if (snap.conversation_title) {
          worker.conversation_title = snap.conversation_title;
        }

        if (Array.isArray(snap.auto_approved_actions) && snap.auto_approved_actions.length > 0) {
          worker.auto_approved_actions.push(...snap.auto_approved_actions);
          worker.last_progress_at = new Date().toISOString();
          autoApprovedSummary.push({
            worker: worker.name,
            actions: snap.auto_approved_actions.map((a) => a.label),
          });
          await appendBoard(swarm, {
            from: "coordinator",
            to: worker.name,
            kind: "auto_approved",
            text: `Auto-approved: ${snap.auto_approved_actions.map((a) => a.label).join(", ")}`,
          });
        }

        const prevStepsKey = JSON.stringify(worker.last_progress_steps || []);
        const newSteps = snap.progress_steps || [];
        const newStepsKey = JSON.stringify(newSteps);
        const prevRespLen = (worker.latest_response || "").length;
        const newResp = snap.latest_response || "";

        if (newStepsKey !== prevStepsKey || newResp.length !== prevRespLen) {
          worker.last_progress_at = new Date().toISOString();
        }
        worker.last_progress_steps = newSteps;
        if (newResp) worker.latest_response = newResp;
        if (Array.isArray(snap.touched_files)) worker.touched_files = snap.touched_files;

        if (snap.state === "completed") {
          worker.status = "completed";
          worker.completed_at = new Date().toISOString();
          worker.pending_actions = [];
          worker.pending_prompt = null;
          worker.git_summary = await inspectWorktreeGit(swarm, worker, include_diff);

          newlyCompleted.push({
            name: worker.name,
            role: worker.role,
            branch: worker.branch,
            workspace_dir: worker.workspace_dir,
            touched_files: worker.touched_files,
            git_summary: worker.git_summary,
            latest_response: worker.latest_response,
          });

          await appendBoard(swarm, {
            from: worker.name,
            to: "coordinator",
            kind: "done",
            text: `Completed${worker.touched_files.length ? ` (files: ${worker.touched_files.map((f) => f.name).join(", ")})` : ""}`,
          });
        } else if (snap.state === "needs_approval" || snap.state === "waiting_for_input") {
          worker.status = "needs_approval";
          worker.pending_actions = snap.pending_actions || [];
          worker.pending_prompt = snap.pending_prompt || "";
          needsAttention.push({
            name: worker.name,
            conversation_id: worker.conversation_id,
            pending_actions: worker.pending_actions,
            pending_prompt: worker.pending_prompt,
          });
          await appendBoard(swarm, {
            from: worker.name,
            to: "coordinator",
            kind: "needs_approval",
            text: `Paused waiting for input/approval (${worker.pending_actions.map((a) => a.label).join(" / ") || "text reply"})`,
          });
        } else {
          worker.status = "running";
          const refreshedLastProg = worker.last_progress_at ? Date.parse(worker.last_progress_at) : nowMs;
          if ((Date.now() - refreshedLastProg) / 1000 >= swarm.stall_timeout_seconds) {
            if (auto_retry_stalled && worker.retries < 1) {
              worker.retries += 1;
              try {
                await runAx(["stop", "--conversation", worker.conversation_id || worker.conversation_title], { timeoutMs: 20_000 }).catch(() => {});
                await runAx(["respond-action"], {
                  stdinJson: {
                    conversation_id: worker.conversation_id || worker.conversation_title,
                    reply_text: "请继续完成刚才中断的任务，如果遇到阻塞请直接汇报当前进度和原因。",
                  },
                  timeoutMs: 35_000,
                });
                worker.last_progress_at = new Date().toISOString();
                await appendBoard(swarm, {
                  from: "coordinator",
                  to: worker.name,
                  kind: "retry",
                  text: `Detected stall (>${swarm.stall_timeout_seconds}s without progress); sent recovery nudge (attempt ${worker.retries}).`,
                });
              } catch (err) {
                worker.status = "stalled";
                worker.error = `Stall recovery failed: ${err.message}`;
                stalledWorkers.push({ name: worker.name, elapsed_seconds: Math.round(elapsedSinceProgress) });
              }
            } else {
              worker.status = "stalled";
              stalledWorkers.push({ name: worker.name, elapsed_seconds: Math.round(elapsedSinceProgress) });
              await appendBoard(swarm, {
                from: "coordinator",
                to: worker.name,
                kind: "stalled",
                text: `Worker stalled (no progress for ${Math.round(elapsedSinceProgress)}s).`,
              });
            }
          }
        }
      }

      const promoted = auto_dispatch_queued ? await promoteQueuedWorkers(swarm) : [];
      await saveSwarm(swarm);

      const counts = countWorkersByStatus(swarm);
      const allDone =
        counts.queued === 0 &&
        counts.running === 0 &&
        counts.needs_approval === 0;

      return {
        ok: true,
        swarm_id: swarm.id,
        all_workers_finished: allDone,
        worker_counts: counts,
        newly_completed: newlyCompleted,
        promoted_from_queue: promoted,
        auto_approved: autoApprovedSummary,
        needs_attention: needsAttention,
        stalled: stalledWorkers,
        workers: Object.values(swarm.workers).map((w) => ({
          name: w.name,
          role: w.role,
          status: w.status,
          model: w.model,
          conversation_id: w.conversation_id,
          progress_steps: w.last_progress_steps,
          touched_files: w.touched_files,
          error: w.error,
        })),
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },

    /**
     * 4. Send a follow-up prompt / review feedback / handoff payload to an existing worker's conversation.
     */
    async sendToWorker({ swarm_id, worker_name, message, file_paths = [] }) {
      const swarm = await loadSwarm(swarm_id);
      const name = sanitizeName(worker_name);
      const worker = swarm.workers[name];
      if (!worker) {
        throw new Error(`Worker '${name}' not found in swarm '${swarm_id}'.`);
      }
      if (!worker.conversation_id) {
        throw new Error(`Worker '${name}' has not been dispatched to a Gemini conversation yet (status=${worker.status}).`);
      }

      const { finalPrompt } = await buildPromptWithFiles(message, file_paths);
      const res = await runAx(["dispatch-task"], {
        stdinJson: {
          prompt: finalPrompt,
          new_chat: false,
          conversation_id: worker.conversation_id,
          mode: "assign",
        },
        timeoutMs: 60_000,
      });

      worker.status = "running";
      worker.last_progress_at = new Date().toISOString();
      worker.pending_actions = [];
      worker.pending_prompt = null;
      worker.error = null;

      await appendBoard(swarm, {
        from: "coordinator",
        to: name,
        kind: "send",
        text: message.replace(/\s+/g, " ").slice(0, 220),
      });
      await saveSwarm(swarm);

      return {
        ok: true,
        swarm_id: swarm.id,
        worker: name,
        conversation_id: worker.conversation_id,
        state: res.state || "running",
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },

    /**
     * 5. Safely commit any uncommitted edits in a worker's worktree branch, merge into the main repo branch,
     *    abort cleanly on conflict (never force-overwrite), and clean up worktree on success.
     */
    async mergeWorker({ swarm_id, worker_name, cleanup = true, commit_message = undefined }) {
      const swarm = await loadSwarm(swarm_id);
      const name = sanitizeName(worker_name);
      const worker = swarm.workers[name];
      if (!worker) {
        throw new Error(`Worker '${name}' not found in swarm '${swarm_id}'.`);
      }
      if (!swarm.is_git_repo || worker.workspace_mode !== "worktree" || !worker.branch) {
        throw new Error(
          `Worker '${name}' does not have an isolated git worktree branch (workspace_mode=${worker.workspace_mode}).`
        );
      }

      // 1. Refuse to merge into a dirty main working tree (protect user's uncommitted edits)
      const mainHead = await getGitHeadInfo(swarm.repo_dir);
      if (mainHead.dirty) {
        throw new Error(
          `Target repository (${swarm.repo_dir}) has ${mainHead.dirty_files.length} uncommitted change(s): ${mainHead.dirty_files.slice(0, 10).join(", ")}. Commit or stash them before merging worker '${name}'.`
        );
      }

      // 2. Auto-commit any uncommitted edits Gemini made inside the worker's worktree onto its branch
      const wtHead = await getGitHeadInfo(worker.workspace_dir);
      let autoCommitted = false;
      if (wtHead.dirty) {
        await git(worker.workspace_dir, ["add", "-A"]);
        const msg = commit_message || `swarm(${name}): changes produced by Gemini App worker`;
        await git(worker.workspace_dir, ["commit", "-m", msg]);
        autoCommitted = true;
      }

      // 3. Check commits ahead of current target HEAD
      const { stdout: aheadOut } = await git(swarm.repo_dir, ["rev-list", "--count", `HEAD..${worker.branch}`]);
      const commitsAhead = Number.parseInt(aheadOut.trim(), 10) || 0;

      if (commitsAhead === 0) {
        worker.status = "merged";
        worker.merged_at = new Date().toISOString();
        if (cleanup) {
          await cleanupWorkerWorktree(swarm, worker, { deleteBranch: true });
        }
        await appendBoard(swarm, {
          from: "coordinator",
          to: name,
          kind: "merged",
          text: `No file changes to merge; cleaned up worktree.`,
        });
        await saveSwarm(swarm);
        return {
          ok: true,
          swarm_id: swarm.id,
          worker: name,
          merged: true,
          no_changes: true,
          cleaned_up: cleanup,
        };
      }

      // 4. Attempt clean --no-ff merge; immediately abort on conflict so main repo stays clean
      try {
        const mergeMsg = commit_message || `Merge gemini-swarm worker '${name}' (${worker.branch})`;
        await git(swarm.repo_dir, ["merge", "--no-ff", worker.branch, "-m", mergeMsg]);
      } catch (err) {
        let conflictedFiles = [];
        try {
          const { stdout: cfOut } = await git(swarm.repo_dir, ["diff", "--name-only", "--diff-filter=U"]);
          conflictedFiles = cfOut
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
        } catch {
          // ignore
        }
        await git(swarm.repo_dir, ["merge", "--abort"]).catch(() => {});
        await appendBoard(swarm, {
          from: "coordinator",
          to: name,
          kind: "merge_conflict",
          text: `Merge conflict on ${conflictedFiles.join(", ") || "unknown files"}; aborted cleanly, worktree preserved.`,
        });
        await saveSwarm(swarm);
        return {
          ok: false,
          error: "merge_conflict",
          message: `Merge conflict merging '${worker.branch}' into '${mainHead.branch}'. Merge was aborted cleanly; worktree preserved for manual/coordinator resolution.`,
          conflicted_files: conflictedFiles,
          worker_branch: worker.branch,
          workspace_dir: worker.workspace_dir,
          details: err.stderr || err.message,
        };
      }

      const { stdout: newHead } = await git(swarm.repo_dir, ["rev-parse", "HEAD"]);
      const { stdout: diffStat } = await git(swarm.repo_dir, ["diff", "--stat", `${mainHead.commit}..HEAD`]);

      worker.status = "merged";
      worker.merged_at = new Date().toISOString();
      worker.merge_commit = newHead.trim();

      if (cleanup) {
        await cleanupWorkerWorktree(swarm, worker, { deleteBranch: true });
      }

      await appendBoard(swarm, {
        from: "coordinator",
        to: name,
        kind: "merged",
        text: `Merged into ${mainHead.branch} at ${worker.merge_commit.slice(0, 7)} (${commitsAhead} commit(s))`,
      });
      await saveSwarm(swarm);

      return {
        ok: true,
        swarm_id: swarm.id,
        worker: name,
        merged: true,
        target_branch: mainHead.branch,
        merge_commit: worker.merge_commit,
        auto_committed_worktree_edits: autoCommitted,
        commits_merged: commitsAhead,
        diff_stat: diffStat.trim(),
        cleaned_up: cleanup,
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },

    /**
     * 6. Read full persisted Swarm status + board log (or list all swarms if swarm_id omitted).
     */
    async getStatus({ swarm_id, board_since = 0, board_limit = 30 } = {}) {
      if (!swarm_id) {
        const swarms = await listSwarms();
        return { ok: true, swarms };
      }
      const swarm = await loadSwarm(swarm_id);
      const board = await readBoard(swarm_id, { since: board_since, limit: board_limit });
      return {
        ok: true,
        swarm_id: swarm.id,
        title: swarm.title,
        repo_dir: swarm.repo_dir,
        base_branch: swarm.base_branch,
        max_concurrency: swarm.max_concurrency,
        default_model: swarm.default_model,
        auto_approve: swarm.auto_approve,
        worker_counts: countWorkersByStatus(swarm),
        workers: Object.values(swarm.workers),
        board,
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },

    /**
     * 7. Stop and kill a specific worker or all workers, cleaning up unmerged worktrees.
     */
    async killWorkers({ swarm_id, worker_name = "all", cleanup_worktree = true }) {
      const swarm = await loadSwarm(swarm_id);
      const targets =
        worker_name === "all"
          ? Object.values(swarm.workers).filter((w) => w.status !== "merged" && w.status !== "killed")
          : [swarm.workers[sanitizeName(worker_name)]].filter(Boolean);

      if (targets.length === 0) {
        return { ok: true, swarm_id: swarm.id, killed: [], message: "No active/unmerged matching workers to kill." };
      }

      const killed = [];
      for (const w of targets) {
        if ((w.status === "running" || w.status === "needs_approval") && w.conversation_id) {
          await runAx(["stop", "--conversation", w.conversation_id], { timeoutMs: 20_000 }).catch(() => {});
        }
        if (cleanup_worktree && w.status !== "merged") {
          await cleanupWorkerWorktree(swarm, w, { deleteBranch: true });
        }
        w.status = "killed";
        killed.push(w.name);
        await appendBoard(swarm, {
          from: "coordinator",
          to: w.name,
          kind: "killed",
          text: `Worker stopped and cleaned up (cleanup_worktree=${cleanup_worktree}).`,
        });
      }

      await saveSwarm(swarm);
      return {
        ok: true,
        swarm_id: swarm.id,
        killed,
        worker_counts: countWorkersByStatus(swarm),
        dashboard_path: dashboardMdPath(swarm.id),
      };
    },
  };
}
