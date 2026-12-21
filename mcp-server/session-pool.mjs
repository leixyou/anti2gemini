import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveUserPath } from "./lib.mjs";

const LEGACY_WORKTREE_BASE = "/tmp/anti2gemini-worktrees";
const ACTIVE_WORKER_STATUSES = new Set(["queued", "running", "needs_approval"]);

function getSwarmHomeDir() {
  if (process.env.ANTI2GEMINI_SWARM_HOME) {
    return resolveUserPath(process.env.ANTI2GEMINI_SWARM_HOME);
  }
  return path.join(os.homedir(), ".gemini", "anti2gemini-swarms");
}

function getWorktreeBase() {
  if (process.env.ANTI2GEMINI_WORKTREE_BASE) {
    return resolveUserPath(process.env.ANTI2GEMINI_WORKTREE_BASE);
  }
  const uidSuffix = typeof process.geteuid === "function" ? process.geteuid() : "user";
  return `${LEGACY_WORKTREE_BASE}-${uidSuffix}`;
}

export function sanitizeSlotName(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 32);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    throw new Error(`Invalid slot name '${raw}'. Use lowercase letters, digits, '-' or '_'.`);
  }
  return cleaned;
}

function sanitizeBasename(rawBase) {
  const cleaned = String(rawBase || "repo")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "repo";
}

async function resolveCanonicalRepoDir(repoDir) {
  const expanded = resolveUserPath(repoDir);
  try {
    return await fs.realpath(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

async function pathExists(targetPath) {
  if (!targetPath || typeof targetPath !== "string") return false;
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

function emptyBusy() {
  return {
    swarm_id: null,
    worker_name: null,
    acquired_at: null,
  };
}

function normalizeBusy(rawBusy) {
  if (!rawBusy || typeof rawBusy !== "object" || !rawBusy.swarm_id) {
    return emptyBusy();
  }
  return {
    swarm_id: String(rawBusy.swarm_id),
    worker_name: rawBusy.worker_name ? String(rawBusy.worker_name) : null,
    acquired_at: rawBusy.acquired_at ? String(rawBusy.acquired_at) : null,
  };
}

function normalizeSlotRecord(slotKey, raw) {
  const now = new Date().toISOString();
  const slot = sanitizeSlotName(raw?.slot || slotKey);
  const workspaceDir = raw?.workspace_dir ?? null;
  return {
    slot,
    role: raw?.role || "author",
    workspace_mode: raw?.workspace_mode || "worktree",
    workspace_dir: workspaceDir,
    conversation_id: raw?.conversation_id ?? null,
    conversation_title: typeof raw?.conversation_title === "string" ? raw.conversation_title : "",
    mounted_folder:
      typeof raw?.mounted_folder === "string" && raw.mounted_folder
        ? raw.mounted_folder
        : workspaceDir
          ? path.basename(workspaceDir)
          : `slot-${slot}`,
    model: typeof raw?.model === "string" ? raw.model : "",
    task_count: Number.isFinite(Number(raw?.task_count)) ? Math.max(0, Math.trunc(Number(raw.task_count))) : 0,
    created_at: raw?.created_at || now,
    last_used_at: raw?.last_used_at ?? null,
    busy: normalizeBusy(raw?.busy),
  };
}

function normalizePool(rawPool, projectKey, repoDir) {
  const slots = {};
  if (rawPool?.slots && typeof rawPool.slots === "object") {
    for (const [k, v] of Object.entries(rawPool.slots)) {
      try {
        const normalized = normalizeSlotRecord(k, v);
        slots[normalized.slot] = normalized;
      } catch {
        // Ignore malformed slot key
      }
    }
  }
  return {
    version: 1,
    project_key: rawPool?.project_key || projectKey,
    repo_dir: rawPool?.repo_dir || repoDir,
    updated_at: rawPool?.updated_at || new Date().toISOString(),
    slots,
  };
}

function poolJsonPath(projectKey) {
  return path.join(getProjectPoolDir(), `${projectKey}.json`);
}

// Per-project in-process async mutex
const projectLocks = new Map();

export async function withProjectLock(projectKey, fn) {
  const prev = projectLocks.get(projectKey) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => gate,
    () => gate
  );
  projectLocks.set(projectKey, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (projectLocks.get(projectKey) === chained) {
      projectLocks.delete(projectKey);
    }
  }
}

export function getProjectPoolDir() {
  return path.join(getSwarmHomeDir(), "projects");
}

export async function getProjectKey(repoDir) {
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const base = sanitizeBasename(path.basename(realPath));
  const hash = crypto.createHash("sha256").update(realPath).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

export async function getPersistentSlotWorktreePath(repoDir, slotName) {
  const projectKey = await getProjectKey(repoDir);
  const cleanSlot = sanitizeSlotName(slotName);
  return path.join(getWorktreeBase(), "slots", projectKey, `slot-${cleanSlot}`);
}

export async function loadProjectPool(repoDir) {
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);
  const filePath = poolJsonPath(projectKey);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return normalizePool(parsed, projectKey, realPath);
  } catch {
    return {
      version: 1,
      project_key: projectKey,
      repo_dir: realPath,
      updated_at: new Date().toISOString(),
      slots: {},
    };
  }
}

export async function saveProjectPool(pool) {
  if (!pool || typeof pool !== "object" || !pool.project_key) {
    throw new Error("saveProjectPool requires a valid pool object with project_key.");
  }
  const dir = getProjectPoolDir();
  await fs.mkdir(dir, { recursive: true });
  pool.version = 1;
  pool.updated_at = new Date().toISOString();
  pool.slots = pool.slots || {};

  const targetPath = poolJsonPath(pool.project_key);
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(pool, null, 2), "utf8");
  await fs.rename(tmpPath, targetPath);
  return pool;
}

export async function listProjectPools() {
  const dir = getProjectPoolDir();
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const pools = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(dir, ent.name);
      try {
        const raw = await fs.readFile(fullPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.project_key) {
          pools.push(normalizePool(parsed, parsed.project_key, parsed.repo_dir || ""));
        }
      } catch {
        // Skip unreadable or corrupted pool file
      }
    }
    pools.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
    return pools;
  } catch {
    return [];
  }
}

export async function reclaimStaleSlotLocks(pool, loadSwarmFn) {
  const reclaimed = [];
  if (!pool || !pool.slots || typeof loadSwarmFn !== "function") {
    return { changed: false, reclaimed };
  }

  for (const [slotKey, slot] of Object.entries(pool.slots)) {
    const busySwarmId = slot?.busy?.swarm_id;
    if (!busySwarmId) continue;

    let keepLock = false;
    try {
      const swarm = await loadSwarmFn(busySwarmId);
      if (swarm && swarm.workers && typeof swarm.workers === "object") {
        const workerName = slot.busy.worker_name;
        const worker = workerName ? swarm.workers[workerName] : null;
        if (worker && ACTIVE_WORKER_STATUSES.has(worker.status)) {
          keepLock = true;
        }
      }
    } catch {
      keepLock = false;
    }

    if (!keepLock) {
      slot.busy = emptyBusy();
      reclaimed.push(slot.slot || slotKey);
    }
  }

  return {
    changed: reclaimed.length > 0,
    reclaimed,
  };
}

export function evaluateSlotReuse(
  slotRecord,
  {
    role,
    workspaceMode,
    policy,
    maxSessionTasks,
    sessionTtlHours,
    workspaceExists,
    nowMs = Date.now(),
  } = {}
) {
  if (policy === "fresh") {
    return { reuse: false, reason: "policy_fresh" };
  }
  if (!slotRecord || !slotRecord.conversation_id) {
    return { reuse: false, reason: "no_existing_session" };
  }
  if (slotRecord.busy?.swarm_id) {
    return { reuse: false, reason: "slot_busy" };
  }
  if (slotRecord.role !== role || slotRecord.workspace_mode !== workspaceMode) {
    return { reuse: false, reason: "role_or_mode_mismatch" };
  }
  if (workspaceMode === "worktree" && workspaceExists === false) {
    return { reuse: false, reason: "worktree_missing" };
  }
  if (Number(slotRecord.task_count || 0) >= maxSessionTasks) {
    return { reuse: false, reason: "task_limit_reached" };
  }
  if (slotRecord.last_used_at && nowMs - Date.parse(slotRecord.last_used_at) > sessionTtlHours * 3600_000) {
    return { reuse: false, reason: "ttl_expired" };
  }
  return { reuse: true, reason: "eligible" };
}

export async function acquireSlot(
  repoDir,
  slotName,
  { swarmId, workerName, role = "author", workspaceMode = "worktree", workspaceDir = null, loadSwarmFn } = {}
) {
  const slot = sanitizeSlotName(slotName);
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);

  return withProjectLock(projectKey, async () => {
    const pool = await loadProjectPool(realPath);
    const prevRawBusy = pool.slots[slot]?.busy?.swarm_id ? structuredClone(pool.slots[slot].busy) : null;
    const { changed } = await reclaimStaleSlotLocks(pool, loadSwarmFn);

    const existing = pool.slots[slot];
    if (
      existing?.busy?.swarm_id &&
      !(existing.busy.swarm_id === swarmId && existing.busy.worker_name === workerName)
    ) {
      if (changed) {
        await saveProjectPool(pool);
      }
      return {
        acquired: false,
        slotRecord: structuredClone(existing),
        previousBusy: structuredClone(existing.busy),
      };
    }

    const now = new Date().toISOString();
    if (!existing) {
      const resolvedWsDir =
        workspaceDir ||
        (workspaceMode === "worktree"
          ? path.join(getWorktreeBase(), "slots", projectKey, `slot-${slot}`)
          : realPath);
      pool.slots[slot] = {
        slot,
        role,
        workspace_mode: workspaceMode,
        workspace_dir: resolvedWsDir,
        conversation_id: null,
        conversation_title: "",
        mounted_folder: resolvedWsDir ? path.basename(resolvedWsDir) : `slot-${slot}`,
        model: "",
        task_count: 0,
        created_at: now,
        last_used_at: null,
        busy: {
          swarm_id: swarmId,
          worker_name: workerName || null,
          acquired_at: now,
        },
      };
    } else {
      if (!existing.workspace_dir && workspaceDir) {
        existing.workspace_dir = workspaceDir;
      }
      existing.busy = {
        swarm_id: swarmId,
        worker_name: workerName || null,
        acquired_at: now,
      };
    }

    await saveProjectPool(pool);
    return {
      acquired: true,
      slotRecord: structuredClone(pool.slots[slot]),
      previousBusy: prevRawBusy,
    };
  });
}

export async function recordSlotDispatch(
  repoDir,
  slotName,
  {
    swarmId,
    workerName,
    conversationId,
    conversationTitle = "",
    mountedFolder = null,
    model = "",
    workspaceDir = null,
    role = "author",
    workspaceMode = "worktree",
    reused = false,
  } = {}
) {
  const slot = sanitizeSlotName(slotName);
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);

  return withProjectLock(projectKey, async () => {
    const pool = await loadProjectPool(realPath);
    const now = new Date().toISOString();
    const prev = pool.slots[slot];
    const prevCount = Number(prev?.task_count || 0);
    const acquiredAt =
      prev?.busy?.swarm_id === swarmId && prev?.busy?.worker_name === workerName && prev?.busy?.acquired_at
        ? prev.busy.acquired_at
        : now;

    const effectiveWsDir = workspaceDir || prev?.workspace_dir || null;
    const record = {
      slot,
      role: role || prev?.role || "author",
      workspace_mode: workspaceMode || prev?.workspace_mode || "worktree",
      workspace_dir: effectiveWsDir,
      conversation_id: conversationId ?? prev?.conversation_id ?? null,
      conversation_title: conversationTitle || (reused ? prev?.conversation_title || "" : ""),
      mounted_folder:
        mountedFolder ||
        (effectiveWsDir ? path.basename(effectiveWsDir) : prev?.mounted_folder || `slot-${slot}`),
      model: model || prev?.model || "",
      task_count: reused ? prevCount + 1 : 1,
      created_at: prev?.created_at || now,
      last_used_at: now,
      busy: {
        swarm_id: swarmId || null,
        worker_name: workerName || null,
        acquired_at: swarmId ? acquiredAt : null,
      },
    };

    pool.slots[slot] = record;
    await saveProjectPool(pool);
    return structuredClone(record);
  });
}

export async function releaseSlot(repoDir, slotName, { swarmId, workerName, force = false } = {}) {
  const slot = sanitizeSlotName(slotName);
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);

  return withProjectLock(projectKey, async () => {
    const pool = await loadProjectPool(realPath);
    const existing = pool.slots[slot];
    if (!existing || !existing.busy?.swarm_id) {
      return { released: false, slotRecord: existing ? structuredClone(existing) : null };
    }

    const matchesOwner =
      existing.busy.swarm_id === swarmId &&
      (!workerName || !existing.busy.worker_name || existing.busy.worker_name === workerName);

    if (!force && !matchesOwner) {
      return { released: false, slotRecord: structuredClone(existing) };
    }

    existing.busy = emptyBusy();
    await saveProjectPool(pool);
    return { released: true, slotRecord: structuredClone(existing) };
  });
}

export async function resetSlot(repoDir, slotName, { deleteWorktree = false, removeWorktreeFn } = {}) {
  const slot = sanitizeSlotName(slotName);
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);

  return withProjectLock(projectKey, async () => {
    const pool = await loadProjectPool(realPath);
    const existing = pool.slots[slot];
    let deletedWorktree = false;

    if (deleteWorktree) {
      const candidateWtDir = existing
        ? existing.workspace_mode === "worktree"
          ? existing.workspace_dir
          : null
        : path.join(getWorktreeBase(), "slots", projectKey, `slot-${slot}`);

      if (candidateWtDir && typeof removeWorktreeFn === "function" && (await pathExists(candidateWtDir))) {
        await removeWorktreeFn(candidateWtDir);
        deletedWorktree = true;
      }
      delete pool.slots[slot];
    } else if (existing) {
      existing.conversation_id = null;
      existing.conversation_title = "";
      existing.task_count = 0;
      existing.busy = emptyBusy();
    }

    await saveProjectPool(pool);
    return {
      ok: true,
      slot,
      reset: true,
      deleted_worktree: deletedWorktree,
    };
  });
}

export async function pruneProjectPool(
  repoDir,
  { expiredOnly = true, sessionTtlHours = 24, deleteWorktree = false, removeWorktreeFn, loadSwarmFn } = {}
) {
  const realPath = await resolveCanonicalRepoDir(repoDir);
  const projectKey = await getProjectKey(realPath);

  return withProjectLock(projectKey, async () => {
    const pool = await loadProjectPool(realPath);
    await reclaimStaleSlotLocks(pool, loadSwarmFn);

    const nowMs = Date.now();
    const ttlMs = sessionTtlHours * 3600_000;
    const prunedSlots = [];
    const deletedWorktrees = [];

    for (const [slotKey, slot] of Object.entries(pool.slots)) {
      if (slot.busy?.swarm_id) {
        continue;
      }

      const wtExists = slot.workspace_dir ? await pathExists(slot.workspace_dir) : false;
      const refIso = slot.last_used_at || slot.created_at;
      const refMs = refIso ? Date.parse(refIso) : NaN;
      const isExpired = Number.isFinite(refMs) ? nowMs - refMs > ttlMs : false;
      const isNullSessionMissingWt = !slot.conversation_id && !wtExists;

      if (!expiredOnly || isExpired || isNullSessionMissingWt) {
        if (
          deleteWorktree &&
          slot.workspace_mode === "worktree" &&
          slot.workspace_dir &&
          wtExists &&
          typeof removeWorktreeFn === "function"
        ) {
          await removeWorktreeFn(slot.workspace_dir);
          deletedWorktrees.push(slot.workspace_dir);
        }
        prunedSlots.push(slot.slot || slotKey);
        delete pool.slots[slotKey];
      }
    }

    await saveProjectPool(pool);
    return {
      pruned_slots: prunedSlots,
      deleted_worktrees: deletedWorktrees,
      pool: structuredClone(pool),
    };
  });
}

export async function formatProjectPoolSummary(pool, { maxSessionTasks = 6, sessionTtlHours = 24 } = {}) {
  void maxSessionTasks;
  void sessionTtlHours;

  const entries = Object.values(pool?.slots || {}).sort((a, b) => (a.slot || "").localeCompare(b.slot || ""));
  const formattedSlots = [];

  for (const s of entries) {
    let worktreeExists = false;
    if (s.workspace_dir) {
      try {
        const st = await fs.stat(s.workspace_dir);
        worktreeExists = st.isDirectory();
      } catch {
        worktreeExists = false;
      }
    }

    const isBusy = Boolean(s.busy?.swarm_id);
    formattedSlots.push({
      slot: s.slot,
      role: s.role,
      workspace_mode: s.workspace_mode,
      workspace_dir: s.workspace_dir,
      worktree_exists: worktreeExists,
      conversation_id: s.conversation_id ?? null,
      conversation_title: s.conversation_title || "",
      mounted_folder: s.mounted_folder || "",
      model: s.model || "",
      task_count: Number(s.task_count || 0),
      last_used_at: s.last_used_at ?? null,
      status: isBusy ? "busy" : "idle",
      busy_swarm_id: isBusy ? s.busy.swarm_id : null,
      busy_worker_name: isBusy ? s.busy.worker_name ?? null : null,
    });
  }

  return {
    project_key: pool?.project_key || "",
    repo_dir: pool?.repo_dir || "",
    updated_at: pool?.updated_at || new Date().toISOString(),
    slots: formattedSlots,
  };
}
