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
import {
  sanitizeSlotName,
  getProjectKey,
  getPersistentSlotWorktreePath,
  loadProjectPool,
  saveProjectPool,
  listProjectPools,
  reclaimStaleSlotLocks,
  evaluateSlotReuse,
  acquireSlot,
  recordSlotDispatch,
  releaseSlot,
  resetSlot,
  pruneProjectPool,
  formatProjectPoolSummary,
  withProjectLock,
} from "./session-pool.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_SWARM_MODEL = "Carbon 高";
export const DEFAULT_MAX_CONCURRENCY = 3;
export const DEFAULT_STALL_TIMEOUT_SECONDS = 600;
export const DEFAULT_SESSION_POLICY = "auto";
export const DEFAULT_MAX_SESSION_TASKS = 6;
export const DEFAULT_SESSION_TTL_HOURS = 24;
export const DEFAULT_PERSISTENT_WORKTREES = true;

const VALID_SESSION_POLICIES = new Set(["auto", "reuse", "fresh"]);
const RECOVERABLE_REUSE_ERROR_RE =
  /\[?(conversation_not_found|gemini_busy|folder_mismatch_on_reuse|folder_button_not_found)\]?/;
const ROTATION_EVAL_REASONS = new Set([
  "task_limit_reached",
  "ttl_expired",
  "role_or_mode_mismatch",
  "worktree_missing",
  "slot_dirty_preserved",
]);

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

function normalizeSessionPolicy(rawPolicy, fallback = DEFAULT_SESSION_POLICY) {
  const val = String(rawPolicy || fallback)
    .trim()
    .toLowerCase();
  if (!VALID_SESSION_POLICIES.has(val)) {
    throw new Error(`Invalid session_policy '${rawPolicy}'. Expected 'auto', 'reuse', or 'fresh'.`);
  }
  return val;
}

function generateSwarmId() {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(2, 12);
  const rand = crypto.randomBytes(2).toString("hex");
  return `sw-${ts}-${rand}`;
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
      if (!ent.isDirectory() || ent.name === "projects") continue;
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

function formatWorkerSessionCell(w) {
  if (w.session_origin === "reused") {
    return `reused #${w.session_turn || 1}`;
  }
  if (w.session_origin === "rotated") {
    return "rotated";
  }
  if (w.session_origin === "fresh") {
    return "fresh";
  }
  return "—";
}

export function renderDashboardMarkdown(swarm, boardEntries = []) {
  const counts = countWorkersByStatus(swarm);
  const lines = [
    `# Gemini Swarm: ${swarm.title}`,
    "",
    `- **Swarm ID:** \`${swarm.id}\``,
    `- **Repo:** \`${swarm.repo_dir}\`${swarm.is_git_repo ? ` (branch: \`${swarm.base_branch}\`)` : " (non-git)"}`,
    `- **Max Concurrency:** ${swarm.max_concurrency} | **Default Model:** \`${swarm.default_model}\` | **Auto-Approve:** ${swarm.auto_approve}`,
    `- **Session Policy:** \`${swarm.default_session_policy || DEFAULT_SESSION_POLICY}\` | **Persistent Worktrees:** ${swarm.persistent_worktrees ?? DEFAULT_PERSISTENT_WORKTREES} | **Max Tasks/Session:** ${swarm.max_session_tasks ?? DEFAULT_MAX_SESSION_TASKS}`,
    `- **Summary:** total=${counts.total} | running=${counts.running} | queued=${counts.queued} | needs_approval=${counts.needs_approval} | completed=${counts.completed} | merged=${counts.merged} | stalled=${counts.stalled} | failed=${counts.failed}`,
    `- **Updated:** ${swarm.updated_at}`,
    "",
    "## Workers",
    "",
    "| Worker | Role | Status | Model | Workspace | Session | Conversation | Summary |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
  ];

  for (const w of Object.values(swarm.workers || {})) {
    const wsLabel =
      w.workspace_mode === "worktree"
        ? w.branch
          ? `worktree (\`${w.branch}\`)`
          : "worktree (pending)"
        : "inherit";
    const sessionLabel = formatWorkerSessionCell(w);
    const conv = w.conversation_id ? `\`${w.conversation_id}\`` : "—";
    const note =
      w.error ||
      (w.last_progress_steps?.length ? w.last_progress_steps.slice(-1)[0] : "") ||
      (w.latest_response ? w.latest_response.replace(/\s+/g, " ").slice(0, 80) : "—");
    lines.push(
      `| \`${w.name}\` | ${w.role} | **${w.status}** | ${w.model} | ${wsLabel} | ${sessionLabel} | ${conv} | ${note.replace(/\|/g, "\\|")} |`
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

async function prepareEphemeralWorktree(swarm, worker) {
  const branchName = `gemini-swarm/${swarm.id}/${worker.name}`;
  const wtDir = path.join(getWorktreeBaseDir(), swarm.id, worker.name);
  await fs.mkdir(path.dirname(wtDir), { recursive: true });

  worker.slot_persistent = false;

  try {
    await fs.stat(wtDir);
    worker.workspace_dir = wtDir;
    worker.branch = branchName;
    return;
  } catch {
    // does not exist yet
  }

  try {
    await git(swarm.repo_dir, ["worktree", "add", "-b", branchName, wtDir, "HEAD"]);
  } catch {
    await git(swarm.repo_dir, ["worktree", "add", wtDir, branchName]);
  }
  worker.workspace_dir = wtDir;
  worker.branch = branchName;
}

/**
 * Prepare a worker's workspace (persistent slot worktree, ephemeral worktree fallback, or inherit)
 * while atomically inspecting/acquiring the project's Session Pool slot lock.
 */
async function ensureWorkerWorktree(swarm, worker) {
  const workerSlot = sanitizeSlotName(worker.slot || worker.name);
  worker.slot = workerSlot;

  const persistentEnabled = Boolean(swarm.persistent_worktrees ?? DEFAULT_PERSISTENT_WORKTREES);
  const emptyBusy = { swarm_id: null, worker_name: null, acquired_at: null };
  const liveLoadSwarm = async (id) => (id === swarm.id ? swarm : loadSwarm(id));

  if (worker.workspace_mode !== "worktree") {
    worker.workspace_dir = swarm.repo_dir;
    worker.branch = null;
    worker.slot_persistent = false;

    const repoExists = await directoryExists(swarm.repo_dir);
    const acq = await acquireSlot(swarm.repo_dir, workerSlot, {
      swarmId: swarm.id,
      workerName: worker.name,
      role: worker.role,
      workspaceMode: worker.workspace_mode,
      workspaceDir: swarm.repo_dir,
      loadSwarmFn: liveLoadSwarm,
    });

    if (!acq.acquired) {
      return {
        ownsSlot: false,
        priorSlotRecord: acq.slotRecord,
        workspaceExists: repoExists,
        forcedReason: "slot_busy",
        dirtyBoardLogged: false,
      };
    }

    return {
      ownsSlot: true,
      priorSlotRecord: { ...acq.slotRecord, busy: emptyBusy },
      workspaceExists: repoExists,
      forcedReason: null,
      dirtyBoardLogged: false,
    };
  }

  // workspace_mode === "worktree"
  if (!persistentEnabled) {
    await prepareEphemeralWorktree(swarm, worker);
    return {
      ownsSlot: false,
      priorSlotRecord: null,
      workspaceExists: false,
      forcedReason: "ephemeral_worktree",
      dirtyBoardLogged: false,
    };
  }

  const slotDir = await getPersistentSlotWorktreePath(swarm.repo_dir, workerSlot);
  const slotDirExistedBefore = await directoryExists(slotDir);

  const acq = await acquireSlot(swarm.repo_dir, workerSlot, {
    swarmId: swarm.id,
    workerName: worker.name,
    role: worker.role,
    workspaceMode: worker.workspace_mode,
    workspaceDir: slotDir,
    loadSwarmFn: liveLoadSwarm,
  });

  if (!acq.acquired) {
    await prepareEphemeralWorktree(swarm, worker);
    return {
      ownsSlot: false,
      priorSlotRecord: acq.slotRecord,
      workspaceExists: slotDirExistedBefore,
      forcedReason: "slot_busy",
      dirtyBoardLogged: false,
    };
  }

  const priorSlotRecord = { ...acq.slotRecord, busy: emptyBusy };
  const branchName = `gemini-swarm/${swarm.id}/${worker.name}`;

  try {
    if (slotDirExistedBefore) {
      const validWt = await isGitRepo(slotDir);
      if (!validWt) {
        const entries = await fs.readdir(slotDir).catch(() => ["non-empty"]);
        if (entries.length > 0) {
          await releaseSlot(swarm.repo_dir, workerSlot, { swarmId: swarm.id, workerName: worker.name });
          worker.slot_persistent = false;
          worker.rotation_reason = "slot_dirty_preserved";
          await appendBoard(swarm, {
            from: "coordinator",
            to: worker.name,
            kind: "session_rotated",
            text: `Slot '${workerSlot}' directory (${slotDir}) contains non-git files; preserved directory and fell back to ephemeral worktree.`,
          });
          await prepareEphemeralWorktree(swarm, worker);
          return {
            ownsSlot: false,
            priorSlotRecord,
            workspaceExists: false,
            forcedReason: "slot_dirty_preserved",
            dirtyBoardLogged: true,
          };
        }
        await fs.rm(slotDir, { recursive: true, force: true }).catch(() => {});
      } else {
        const { stdout: statusOut } = await git(slotDir, ["status", "--porcelain"]);
        if (statusOut.trim().length > 0) {
          // DIRTY SAFETY GUARD: Never clobber uncommitted changes left in a persistent slot worktree!
          await releaseSlot(swarm.repo_dir, workerSlot, { swarmId: swarm.id, workerName: worker.name });
          worker.slot_persistent = false;
          worker.rotation_reason = "slot_dirty_preserved";
          await appendBoard(swarm, {
            from: "coordinator",
            to: worker.name,
            kind: "session_rotated",
            text: `Slot '${workerSlot}' worktree (${slotDir}) has uncommitted edits; preserved dirty slot and fell back to ephemeral worktree.`,
          });
          await prepareEphemeralWorktree(swarm, worker);
          return {
            ownsSlot: false,
            priorSlotRecord,
            workspaceExists: true,
            forcedReason: "slot_dirty_preserved",
            dirtyBoardLogged: true,
          };
        }

        const { stdout: headOut } = await git(swarm.repo_dir, ["rev-parse", "HEAD"]);
        const headCommit = headOut.trim();
        await git(slotDir, ["checkout", "-B", branchName, headCommit]);
        // STRICTLY -fd, NEVER -fdx so .gitignored caches (e.g. node_modules/) remain intact!
        await git(slotDir, ["clean", "-fd"]);
        worker.workspace_dir = slotDir;
        worker.branch = branchName;
        worker.slot_persistent = true;
        return {
          ownsSlot: true,
          priorSlotRecord,
          workspaceExists: true,
          forcedReason: null,
          dirtyBoardLogged: false,
        };
      }
    }

    // slotDir does not exist yet (or was an empty dir cleaned up above)
    await fs.mkdir(path.dirname(slotDir), { recursive: true });
    await git(swarm.repo_dir, ["worktree", "prune"]).catch(() => {});
    try {
      await git(swarm.repo_dir, ["worktree", "add", "-b", branchName, slotDir, "HEAD"]);
    } catch {
      await git(swarm.repo_dir, ["worktree", "add", "-B", branchName, slotDir, "HEAD"]);
    }
    worker.workspace_dir = slotDir;
    worker.branch = branchName;
    worker.slot_persistent = true;
    return {
      ownsSlot: true,
      priorSlotRecord,
      workspaceExists: slotDirExistedBefore,
      forcedReason: null,
      dirtyBoardLogged: false,
    };
  } catch (err) {
    await releaseSlot(swarm.repo_dir, workerSlot, { swarmId: swarm.id, workerName: worker.name }).catch(() => {});
    throw err;
  }
}

async function removeManagedWorktreeDir(repoDir, wtDir) {
  if (!wtDir || !isManagedWorktreePath(wtDir)) return;
  if (repoDir && (await directoryExists(repoDir))) {
    try {
      await git(repoDir, ["worktree", "remove", "--force", wtDir]);
      return;
    } catch {
      // fall through to fs.rm + prune
    }
  }
  await fs.rm(wtDir, { recursive: true, force: true }).catch(() => {});
  if (repoDir && (await directoryExists(repoDir))) {
    await git(repoDir, ["worktree", "prune"]).catch(() => {});
  }
}

async function cleanupWorkerWorktree(swarm, worker, { deleteBranch = false, resetDirty = false } = {}) {
  const slotName = worker.slot || worker.name;

  if (worker.workspace_mode !== "worktree") {
    await releaseSlot(swarm.repo_dir, slotName, { swarmId: swarm.id, workerName: worker.name }).catch(() => {});
    return;
  }

  if (worker.slot_persistent === true) {
    if (worker.workspace_dir && (await directoryExists(worker.workspace_dir))) {
      if (resetDirty) {
        await git(worker.workspace_dir, ["reset", "--hard", "HEAD"]).catch(() => {});
        // STRICTLY -fd, NEVER -fdx so .gitignored caches remain intact!
        await git(worker.workspace_dir, ["clean", "-fd"]).catch(() => {});
      }
      await git(worker.workspace_dir, ["checkout", "--detach", "HEAD"]).catch(() => {});
    }
    if (deleteBranch && worker.branch) {
      await git(swarm.repo_dir, ["branch", "-D", worker.branch]).catch(() => {});
    }
    await releaseSlot(swarm.repo_dir, slotName, { swarmId: swarm.id, workerName: worker.name }).catch(() => {});
    return;
  }

  // Ephemeral worktree removal
  await removeManagedWorktreeDir(swarm.repo_dir, worker.workspace_dir);
  if (deleteBranch && worker.branch) {
    try {
      await git(swarm.repo_dir, ["branch", "-D", worker.branch]);
    } catch {
      // ignore if already deleted
    }
  }
  await releaseSlot(swarm.repo_dir, slotName, { swarmId: swarm.id, workerName: worker.name }).catch(() => {});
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

function buildFreshPromptHeader(worker) {
  const slotPart = worker.slot_persistent && worker.slot ? ` | Slot: ${worker.slot}` : "";
  if (worker.workspace_mode === "worktree") {
    return (
      `[Swarm Worker: ${worker.name}${slotPart} | Role: ${worker.role} | Isolated Worktree: ${worker.workspace_dir}]\n` +
      `注意：如果需要在 Shell 中运行 Homebrew 工具（node/npm/python3/uv 等），请先执行 export PATH="/opt/homebrew/bin:$PATH"。\n\n`
    );
  }
  return `[Swarm Worker: ${worker.name}${slotPart} | Role: ${worker.role} | Workspace: ${worker.workspace_dir}]\n\n`;
}

async function buildReusedPromptHeader(swarm, worker, slotRecord, turnNumber) {
  let baseBranch = swarm.base_branch || "HEAD";
  let shortHead = swarm.base_commit ? swarm.base_commit.slice(0, 7) : "HEAD";
  if (swarm.is_git_repo) {
    try {
      const { stdout: bOut } = await git(swarm.repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const { stdout: cOut } = await git(swarm.repo_dir, ["rev-parse", "--short", "HEAD"]);
      if (bOut.trim()) baseBranch = bOut.trim();
      if (cOut.trim()) shortHead = cOut.trim();
    } catch {
      // fall back to cached swarm base_branch / base_commit
    }
  }

  const gitDetails = swarm.is_git_repo
    ? `base_branch=${baseBranch} @ ${shortHead}${
        worker.workspace_mode === "worktree" && worker.branch ? `, worktree_branch=${worker.branch}` : ""
      }`
    : "non-git workspace";

  return (
    `[Swarm Worker: ${worker.name} | Slot: ${worker.slot} | Role: ${worker.role} | Reused Session Turn #${turnNumber}]\n` +
    `### Workspace Sync Notice\n` +
    `- Slot: \`${worker.slot}\` | Reused Turn: #${turnNumber} (continuing conversation \`${slotRecord.conversation_id}\`)\n` +
    `- Workspace Directory: \`${worker.workspace_dir}\` (${worker.workspace_mode})\n` +
    `- Repository State: ${gitDetails}\n` +
    `- Source of Truth: Prior tasks in this conversation were already merged or closed and the workspace has been synced to current HEAD. Treat the current files on disk in \`${worker.workspace_dir}\` as the SOLE source of truth.\n` +
    `注意：如果需要在 Shell 中运行 Homebrew 工具（node/npm/python3/uv 等），请先执行 export PATH="/opt/homebrew/bin:$PATH"。\n\n`
  );
}

/**
 * Create a Swarm orchestration controller backed by a `runAx` executor.
 */
export function createSwarmManager(runAx) {
  async function dispatchSingleWorker(swarm, worker) {
    let ownsSlot = false;
    const workerSlot = sanitizeSlotName(worker.slot || worker.name);
    worker.slot = workerSlot;
    const effectivePolicy = normalizeSessionPolicy(
      worker.session_policy || swarm.default_session_policy || DEFAULT_SESSION_POLICY
    );
    worker.session_policy = effectivePolicy;

    try {
      const prep = await ensureWorkerWorktree(swarm, worker);
      ownsSlot = prep.ownsSlot;
      const priorSlotRecord = prep.priorSlotRecord;

      const maxSessionTasks = swarm.max_session_tasks ?? DEFAULT_MAX_SESSION_TASKS;
      const sessionTtlHours = swarm.session_ttl_hours ?? DEFAULT_SESSION_TTL_HOURS;

      let evalResult;
      if (prep.forcedReason === "slot_dirty_preserved") {
        evalResult = { reuse: false, reason: "slot_dirty_preserved" };
      } else if (prep.forcedReason === "slot_busy") {
        evalResult =
          effectivePolicy === "fresh"
            ? { reuse: false, reason: "policy_fresh" }
            : { reuse: false, reason: "slot_busy" };
      } else if (prep.forcedReason === "ephemeral_worktree") {
        evalResult = { reuse: false, reason: "no_existing_session" };
      } else {
        evalResult = evaluateSlotReuse(priorSlotRecord, {
          role: worker.role,
          workspaceMode: worker.workspace_mode,
          policy: effectivePolicy,
          maxSessionTasks,
          sessionTtlHours,
          workspaceExists: prep.workspaceExists,
          nowMs: Date.now(),
        });
      }

      let reusing = Boolean(evalResult.reuse) && ownsSlot;
      if (worker.workspace_mode === "worktree" && !worker.slot_persistent) {
        reusing = false;
      }

      if (!reusing) {
        if (evalResult.reason === "slot_dirty_preserved") {
          worker.session_origin = "rotated";
          worker.rotation_reason = "slot_dirty_preserved";
          worker.session_turn = 1;
          if (!prep.dirtyBoardLogged) {
            await appendBoard(swarm, {
              from: "coordinator",
              to: worker.name,
              kind: "session_rotated",
              text: `Slot '${workerSlot}' has uncommitted changes; preserved dirty slot and rotated to fresh session.`,
            });
          }
        } else if (priorSlotRecord?.conversation_id && ROTATION_EVAL_REASONS.has(evalResult.reason)) {
          worker.session_origin = "rotated";
          worker.rotation_reason = evalResult.reason;
          worker.session_turn = 1;
          await appendBoard(swarm, {
            from: "coordinator",
            to: worker.name,
            kind: "session_rotated",
            text: `Slot '${workerSlot}' rotated from conv ${priorSlotRecord.conversation_id} (${evalResult.reason}).`,
          });
        } else {
          worker.session_origin = "fresh";
          worker.rotation_reason = evalResult.reason === "slot_busy" ? "slot_busy" : null;
          worker.session_turn = 1;
        }
      }

      let dispatchRes;
      if (reusing) {
        const nextTurn = Number(priorSlotRecord?.task_count || 0) + 1;
        const reusedHeader = await buildReusedPromptHeader(swarm, worker, priorSlotRecord, nextTurn);
        const { finalPrompt: reusedPrompt } = await buildPromptWithFiles(
          reusedHeader + worker.brief,
          worker.file_paths || []
        );

        try {
          dispatchRes = await runAx(["dispatch-task"], {
            stdinJson: {
              prompt: reusedPrompt,
              new_chat: false,
              conversation_id: priorSlotRecord.conversation_id,
              mode: "assign",
              model: worker.model,
              workspace_dir: worker.workspace_dir,
              reuse_bound_workspace: true,
            },
            timeoutMs: 90_000,
          });
          worker.session_origin = "reused";
          worker.rotation_reason = null;
          worker.session_turn = nextTurn;
        } catch (reuseErr) {
          const msg = reuseErr instanceof Error ? reuseErr.message : String(reuseErr);
          const match = msg.match(RECOVERABLE_REUSE_ERROR_RE);
          if (!match) {
            throw reuseErr;
          }
          const rotReason = match[1];
          await appendBoard(swarm, {
            from: "coordinator",
            to: worker.name,
            kind: "session_rotated",
            text: `Reuse of conv ${priorSlotRecord.conversation_id} failed (${rotReason}); rotated to fresh Gemini conversation.`,
          });

          reusing = false;
          const freshHeader = buildFreshPromptHeader(worker);
          const { finalPrompt: freshPrompt } = await buildPromptWithFiles(
            freshHeader + worker.brief,
            worker.file_paths || []
          );
          dispatchRes = await runAx(["dispatch-task"], {
            stdinJson: {
              prompt: freshPrompt,
              new_chat: true,
              mode: "assign",
              model: worker.model,
              workspace_dir: worker.workspace_dir,
              reuse_bound_workspace: false,
            },
            timeoutMs: 90_000,
          });
          worker.session_origin = "rotated";
          worker.rotation_reason = rotReason;
          worker.session_turn = 1;
        }
      } else {
        const freshHeader = buildFreshPromptHeader(worker);
        const { finalPrompt: freshPrompt } = await buildPromptWithFiles(
          freshHeader + worker.brief,
          worker.file_paths || []
        );
        dispatchRes = await runAx(["dispatch-task"], {
          stdinJson: {
            prompt: freshPrompt,
            new_chat: true,
            mode: "assign",
            model: worker.model,
            workspace_dir: worker.workspace_dir,
            reuse_bound_workspace: false,
          },
          timeoutMs: 90_000,
        });
      }

      const now = new Date().toISOString();
      worker.status = dispatchRes.state === "completed" ? "completed" : "running";
      worker.conversation_id =
        dispatchRes.conversation_id ||
        (reusing ? priorSlotRecord?.conversation_id : null) ||
        worker.conversation_id ||
        null;
      worker.conversation_title =
        dispatchRes.conversation_title ||
        (reusing ? priorSlotRecord?.conversation_title : "") ||
        "";
      worker.mounted_folder = dispatchRes.mounted_folder || path.basename(worker.workspace_dir);
      worker.started_at = worker.started_at || now;
      worker.last_progress_at = now;
      worker.last_progress_steps = dispatchRes.progress_steps || [];
      worker.error = null;

      if (ownsSlot) {
        await recordSlotDispatch(swarm.repo_dir, workerSlot, {
          swarmId: swarm.id,
          workerName: worker.name,
          conversationId: worker.conversation_id,
          conversationTitle: worker.conversation_title,
          mountedFolder: worker.mounted_folder,
          model: worker.model,
          workspaceDir: worker.workspace_dir,
          role: worker.role,
          workspaceMode: worker.workspace_mode,
          reused: reusing,
        });
        if (worker.workspace_mode === "inherit" && worker.status === "completed") {
          await releaseSlot(swarm.repo_dir, workerSlot, {
            swarmId: swarm.id,
            workerName: worker.name,
          });
        }
      }

      await appendBoard(swarm, {
        from: "coordinator",
        to: worker.name,
        kind: "dispatched",
        text: `Dispatched to Gemini App (model=${worker.model}, workspace=${worker.workspace_mode}, slot=${worker.slot}, session=${worker.session_origin}#${worker.session_turn}, conv=${worker.conversation_id || "pending"})`,
      });

      return { dispatched: true, worker };
    } catch (err) {
      if (ownsSlot) {
        await releaseSlot(swarm.repo_dir, workerSlot, {
          swarmId: swarm.id,
          workerName: worker.name,
        }).catch(() => {});
      }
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
      default_session_policy = DEFAULT_SESSION_POLICY,
      max_session_tasks = DEFAULT_MAX_SESSION_TASKS,
      session_ttl_hours = DEFAULT_SESSION_TTL_HOURS,
      persistent_worktrees = DEFAULT_PERSISTENT_WORKTREES,
    }) {
      const resolvedRepo = await verifyDirectoryExists(repo_dir);
      const validPolicy = normalizeSessionPolicy(default_session_policy, DEFAULT_SESSION_POLICY);
      const clampedMaxTasks = Math.max(1, Math.min(30, Math.trunc(Number(max_session_tasks) || DEFAULT_MAX_SESSION_TASKS)));
      const clampedTtlHours = Math.max(
        1,
        Math.min(720, Math.trunc(Number(session_ttl_hours) || DEFAULT_SESSION_TTL_HOURS))
      );
      const usePersistentWorktrees = Boolean(persistent_worktrees);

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
        default_session_policy: validPolicy,
        max_session_tasks: clampedMaxTasks,
        session_ttl_hours: clampedTtlHours,
        persistent_worktrees: usePersistentWorktrees,
        board_seq: 0,
        created_at: now,
        updated_at: now,
        workers: {},
      };

      await appendBoard(swarm, {
        from: "coordinator",
        to: "all",
        kind: "created",
        text: `Swarm '${swarm.title}' created on ${resolvedRepo} (max_concurrency=${clampedConc}, default_model=${swarm.default_model}, session_policy=${validPolicy}, persistent_worktrees=${usePersistentWorktrees})`,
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
        default_session_policy: swarm.default_session_policy,
        max_session_tasks: swarm.max_session_tasks,
        session_ttl_hours: swarm.session_ttl_hours,
        persistent_worktrees: swarm.persistent_worktrees,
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
        if (spec.conversation_id) {
          throw new Error(
            "External conversation_id is not accepted on addWorkers; Swarm only reuses Swarm-managed sessions from the project Session Pool."
          );
        }
        const name = sanitizeName(spec.name);
        if (swarm.workers[name]) {
          throw new Error(`Worker '${name}' already exists in swarm '${swarm_id}'.`);
        }
        const slot = sanitizeName(spec.slot || name);
        const effectivePolicy = normalizeSessionPolicy(
          spec.session_policy || swarm.default_session_policy || DEFAULT_SESSION_POLICY
        );
        const role = spec.role || "author";
        let workspaceMode = spec.workspace || (role === "author" ? "worktree" : "inherit");
        if (workspaceMode === "worktree" && !swarm.is_git_repo) {
          workspaceMode = "inherit";
        }
        const now = new Date().toISOString();
        const record = {
          name,
          slot,
          session_policy: effectivePolicy,
          slot_persistent: false,
          session_origin: null,
          session_turn: 0,
          rotation_reason: null,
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
          text: `[${role}/${workspaceMode}/${record.model}/slot=${slot}/policy=${effectivePolicy}] ${spec.brief.replace(/\s+/g, " ").slice(0, 220)}`,
        });
      }

      await saveSwarm(swarm);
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
          slot: w.slot,
          session_policy: w.session_policy,
          slot_persistent: Boolean(w.slot_persistent),
          session_origin: w.session_origin ?? null,
          session_turn: Number(w.session_turn || 0),
          rotation_reason: w.rotation_reason ?? null,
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

          if (worker.workspace_mode === "inherit") {
            await releaseSlot(swarm.repo_dir, worker.slot || worker.name, {
              swarmId: swarm.id,
              workerName: worker.name,
            }).catch(() => {});
          }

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
          slot: w.slot || w.name,
          session_policy: w.session_policy || swarm.default_session_policy || DEFAULT_SESSION_POLICY,
          slot_persistent: Boolean(w.slot_persistent),
          session_origin: w.session_origin ?? null,
          session_turn: Number(w.session_turn || 0),
          rotation_reason: w.rotation_reason ?? null,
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
        } else {
          await releaseSlot(swarm.repo_dir, worker.slot || worker.name, {
            swarmId: swarm.id,
            workerName: worker.name,
          }).catch(() => {});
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
      } else {
        await releaseSlot(swarm.repo_dir, worker.slot || worker.name, {
          swarmId: swarm.id,
          workerName: worker.name,
        }).catch(() => {});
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
        default_session_policy: swarm.default_session_policy || DEFAULT_SESSION_POLICY,
        max_session_tasks: swarm.max_session_tasks ?? DEFAULT_MAX_SESSION_TASKS,
        session_ttl_hours: swarm.session_ttl_hours ?? DEFAULT_SESSION_TTL_HOURS,
        persistent_worktrees: swarm.persistent_worktrees ?? DEFAULT_PERSISTENT_WORKTREES,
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
          await cleanupWorkerWorktree(swarm, w, { deleteBranch: true, resetDirty: true });
        } else {
          await releaseSlot(swarm.repo_dir, w.slot || w.name, {
            swarmId: swarm.id,
            workerName: w.name,
          }).catch(() => {});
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

    /**
     * 8. Inspect, reset, or prune Project Session Pools and Persistent Slot Worktrees.
     */
    async manageSessions({
      action = "list",
      repo_dir = undefined,
      slot = undefined,
      delete_worktree = false,
      expired_only = true,
      session_ttl_hours = DEFAULT_SESSION_TTL_HOURS,
    } = {}) {
      const effectiveTtl =
        Number.isFinite(Number(session_ttl_hours)) && Number(session_ttl_hours) >= 0
          ? Number(session_ttl_hours)
          : DEFAULT_SESSION_TTL_HOURS;

      const makeRemover = (targetRepoDir) => async (wtDir) => {
        await removeManagedWorktreeDir(targetRepoDir, wtDir);
      };

      if (action === "list") {
        if (repo_dir && String(repo_dir).trim()) {
          const resolved = resolveUserPath(repo_dir);
          const projectKey = await getProjectKey(resolved);
          const pool = await withProjectLock(projectKey, async () => {
            const p = await loadProjectPool(resolved);
            const { changed } = await reclaimStaleSlotLocks(p, loadSwarm);
            if (changed) {
              await saveProjectPool(p);
            }
            return p;
          });
          const summary = await formatProjectPoolSummary(pool, { sessionTtlHours: effectiveTtl });
          return {
            ok: true,
            action: "list",
            repo_dir: pool.repo_dir,
            pool: summary,
          };
        }

        const rawPools = await listProjectPools();
        const summaries = [];
        for (const rawPool of rawPools) {
          const refreshed = await withProjectLock(rawPool.project_key, async () => {
            const p = rawPool.repo_dir ? await loadProjectPool(rawPool.repo_dir) : rawPool;
            const { changed } = await reclaimStaleSlotLocks(p, loadSwarm);
            if (changed) {
              await saveProjectPool(p);
            }
            return p;
          });
          summaries.push(await formatProjectPoolSummary(refreshed, { sessionTtlHours: effectiveTtl }));
        }
        return {
          ok: true,
          action: "list",
          pools: summaries,
        };
      }

      if (action === "reset_slot") {
        if (!repo_dir || !String(repo_dir).trim()) {
          throw new Error("manageSessions(action='reset_slot') requires 'repo_dir'.");
        }
        if (!slot || !String(slot).trim()) {
          throw new Error("manageSessions(action='reset_slot') requires 'slot'.");
        }
        const resolved = resolveUserPath(repo_dir);
        const resetRes = await resetSlot(resolved, slot, {
          deleteWorktree: Boolean(delete_worktree),
          removeWorktreeFn: makeRemover(resolved),
        });
        const updatedPool = await loadProjectPool(resolved);
        const summary = await formatProjectPoolSummary(updatedPool, { sessionTtlHours: effectiveTtl });
        return {
          ok: true,
          action: "reset_slot",
          repo_dir: updatedPool.repo_dir,
          slot: resetRes.slot,
          reset: true,
          deleted_worktree: resetRes.deleted_worktree,
          pool: summary,
        };
      }

      if (action === "prune") {
        if (repo_dir && String(repo_dir).trim()) {
          const resolved = resolveUserPath(repo_dir);
          const pruneRes = await pruneProjectPool(resolved, {
            expiredOnly: expired_only !== false,
            sessionTtlHours: effectiveTtl,
            deleteWorktree: Boolean(delete_worktree),
            removeWorktreeFn: makeRemover(resolved),
            loadSwarmFn: loadSwarm,
          });
          const summary = await formatProjectPoolSummary(pruneRes.pool, { sessionTtlHours: effectiveTtl });
          return {
            ok: true,
            action: "prune",
            repo_dir: pruneRes.pool.repo_dir,
            pruned_slots: pruneRes.pruned_slots,
            deleted_worktrees: pruneRes.deleted_worktrees,
            pool: summary,
          };
        }

        const rawPools = await listProjectPools();
        const allPrunedSlots = [];
        const allDeletedWorktrees = [];
        const summaries = [];
        for (const p of rawPools) {
          if (!p.repo_dir) continue;
          const pruneRes = await pruneProjectPool(p.repo_dir, {
            expiredOnly: expired_only !== false,
            sessionTtlHours: effectiveTtl,
            deleteWorktree: Boolean(delete_worktree),
            removeWorktreeFn: makeRemover(p.repo_dir),
            loadSwarmFn: loadSwarm,
          });
          allPrunedSlots.push(...pruneRes.pruned_slots);
          allDeletedWorktrees.push(...pruneRes.deleted_worktrees);
          summaries.push(await formatProjectPoolSummary(pruneRes.pool, { sessionTtlHours: effectiveTtl }));
        }
        return {
          ok: true,
          action: "prune",
          repo_dir: null,
          pruned_slots: allPrunedSlots,
          deleted_worktrees: allDeletedWorktrees,
          pools: summaries,
        };
      }

      throw new Error(`Unsupported session management action '${action}'. Expected 'list', 'reset_slot', or 'prune'.`);
    },
  };
}
