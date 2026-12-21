export const STATUS_ORDER = {
  needs_approval: 0,
  stalled: 1,
  running: 2,
  completed: 3,
  queued: 4,
  merged: 5,
  failed: 6,
  killed: 7,
};

export const STATUS_META = {
  needs_approval: { label: "Needs Approval", tone: "warning", pulse: true },
  stalled: { label: "Stalled", tone: "warning", pulse: false },
  running: { label: "Running", tone: "running", pulse: true },
  completed: { label: "Completed", tone: "info", pulse: false },
  queued: { label: "Queued", tone: "neutral", pulse: false },
  merged: { label: "Merged", tone: "success", pulse: false },
  failed: { label: "Failed", tone: "danger", pulse: false },
  killed: { label: "Killed", tone: "danger", pulse: false },
};

export const BOARD_KIND_TONE = {
  created: "info",
  brief: "neutral",
  dispatched: "info",
  auto_approved: "success",
  needs_approval: "warning",
  done: "success",
  send: "info",
  merged: "success",
  merge_conflict: "danger",
  session_rotated: "warning",
  retry: "warning",
  stalled: "warning",
  error: "danger",
  killed: "danger",
};

export function createInitialState() {
  return {
    connected: false,
    connectionError: null,
    initialLoaded: false,
    canSendMessage: false,

    // Server payload
    swarms: [],
    selectedSwarmId: null,
    swarm: null,
    sessionPool: null,
    serverWarning: null,
    lastSyncedAt: null,

    // Auto-refresh & busy states
    autoRefresh: true,
    isRefreshingState: false,
    runningAction: null, // e.g. "poll" | "deep_check" | "kill_all" | "merge:foo" | "kill:foo" | "send:foo" | "open:foo" | "reset_slot:foo" | "delete_slot:foo" | "sessions:prune"

    // Navigation & filters
    primaryTab: "workers", // "workers" | "board" | "sessions"
    statusFilter: "all", // "all" | "active" | "attention" | "completed" | "merged" | "queued" | "issues"
    boardWorkerFilter: "all",
    boardKindFilter: "all",
    boardSort: "newest", // "newest" | "oldest"

    // Worker Detail Inspector
    inspectedWorkerName: null,
    inspectorTab: "output", // "output" | "diff"
    workerDetailsByKey: {}, // `${swarmId}:${workerName}` -> detail response worker object
    loadingDetailKey: null,
    detailErrorByKey: {},
    diffWrap: false,
    briefExpandedByKey: {}, // `${swarmId}:${workerName}` -> boolean

    // Preserved user drafts & inline confirmations
    draftMessagesByKey: {}, // `${swarmId}:${workerName}` -> string
    pendingConfirm: null, // { key: string, expiresAt: number }
    mergeConflictsByKey: {}, // `${swarmId}:${workerName}` -> conflict info object
  };
}

export function workerKey(swarmId, workerName) {
  return `${swarmId || "_"}:${workerName || "_"}`;
}

export function sortWorkersSmart(workers = []) {
  return [...workers].sort((a, b) => {
    const pa = STATUS_ORDER[a.status] ?? 99;
    const pb = STATUS_ORDER[b.status] ?? 99;
    if (pa !== pb) return pa - pb;
    const ta = a.last_progress_at || a.started_at || a.queued_at || "";
    const tb = b.last_progress_at || b.started_at || b.queued_at || "";
    if (ta !== tb) return tb.localeCompare(ta);
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
}

export function computeFilterCounts(workers = [], swarmId = null, mergeConflictsByKey = {}) {
  const counts = {
    all: workers.length,
    active: 0,
    attention: 0,
    completed: 0,
    merged: 0,
    queued: 0,
    issues: 0,
  };

  for (const w of workers) {
    const hasConflict = Boolean(mergeConflictsByKey[workerKey(swarmId, w.name)]);
    if (w.status === "running") counts.active += 1;
    if (w.status === "needs_approval" || w.status === "stalled") counts.attention += 1;
    if (w.status === "completed") counts.completed += 1;
    if (w.status === "merged") counts.merged += 1;
    if (w.status === "queued") counts.queued += 1;
    if (w.status === "failed" || w.status === "killed" || hasConflict) counts.issues += 1;
  }

  return counts;
}

export function matchesStatusFilter(worker, filter, swarmId = null, mergeConflictsByKey = {}) {
  const hasConflict = Boolean(mergeConflictsByKey[workerKey(swarmId, worker.name)]);
  switch (filter) {
    case "active":
      return worker.status === "running";
    case "attention":
      return worker.status === "needs_approval" || worker.status === "stalled";
    case "completed":
      return worker.status === "completed";
    case "merged":
      return worker.status === "merged";
    case "queued":
      return worker.status === "queued";
    case "issues":
      return worker.status === "failed" || worker.status === "killed" || hasConflict;
    case "all":
    default:
      return true;
  }
}
