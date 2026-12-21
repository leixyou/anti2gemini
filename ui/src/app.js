import { createSwarmBridge } from "./mcp-bridge.js";
import { createInitialState, workerKey } from "./state.js";
import {
  patchRegion,
  renderSwarmSelect,
  renderHeaderActions,
  renderHeaderMeta,
  renderWarningBanner,
  renderProgressStrip,
  renderPrimaryTabs,
  renderFilterPills,
  renderWorkersSection,
  renderBoardSection,
  renderSessionsSection,
  renderInspector,
} from "./render.js";
import { escapeHtml, tryCopyText } from "./utils.js";

const AUTO_REFRESH_INTERVAL_MS = 2500;
const CONFIRM_TIMEOUT_MS = 7000;

const state = createInitialState();

function ensureSessionsSection() {
  let el = document.getElementById("sessions-section");
  if (!el) {
    const masterPane = document.getElementById("master-pane");
    el = document.createElement("section");
    el.id = "sessions-section";
    el.className = "pane-section hidden";
    masterPane?.appendChild(el);
  }
  return el;
}

const els = {
  appRoot: document.getElementById("swarm-app"),
  swarmSelect: document.getElementById("swarm-select"),
  headerActions: document.getElementById("header-actions"),
  headerMeta: document.getElementById("header-meta"),
  warningSlot: document.getElementById("warning-banner-slot"),
  progressStrip: document.getElementById("progress-strip"),
  primaryTabs: document.getElementById("primary-tabs"),
  filterPills: document.getElementById("filter-pills"),
  workersSection: document.getElementById("workers-section"),
  boardSection: document.getElementById("board-section"),
  sessionsSection: ensureSessionsSection(),
  inspectorPane: document.getElementById("inspector-pane"),
  inspectorHeader: document.getElementById("inspector-header"),
  inspectorSubtabs: document.getElementById("inspector-subtabs"),
  inspectorBody: document.getElementById("inspector-body"),
  followupForm: document.getElementById("followup-form"),
  followupTextarea: document.getElementById("followup-textarea"),
  followupSendBtn: document.getElementById("followup-send-btn"),
  followupHint: document.getElementById("followup-hint"),
  inspectorFooterActions: document.getElementById("inspector-footer-actions"),
  toastStack: document.getElementById("toast-stack"),
};

let autoRefreshTimer = null;
let confirmExpiryTimer = null;
let initialFallbackTimer = null;
let requestedInitialSwarmId = null;

/* ==========================================================================
   Non-blocking Toast Notification Stack
   ========================================================================== */
function showToast(message, tone = "info", durationMs = 4200) {
  if (!els.toastStack || !message) return;
  const item = document.createElement("div");
  item.className = `toast toast-${tone}`;
  item.innerHTML = `<span>${escapeHtml(message)}</span><button type="button" class="toast-close" aria-label="Dismiss">&times;</button>`;

  const remove = () => {
    if (item.parentNode) item.parentNode.removeChild(item);
  };
  item.querySelector(".toast-close")?.addEventListener("click", remove);
  els.toastStack.appendChild(item);

  while (els.toastStack.children.length > 4) {
    els.toastStack.removeChild(els.toastStack.firstChild);
  }
  if (durationMs > 0) {
    setTimeout(remove, durationMs);
  }
}

/* ==========================================================================
   Render Orchestrator
   ========================================================================== */
function render() {
  const nowMs = Date.now();

  // Auto-expire stale inline confirm
  if (state.pendingConfirm && state.pendingConfirm.expiresAt <= nowMs) {
    state.pendingConfirm = null;
  }

  renderSwarmSelect(els.swarmSelect, state, nowMs);
  patchRegion(els.headerActions, renderHeaderActions(state));
  patchRegion(els.headerMeta, renderHeaderMeta(state));
  patchRegion(els.warningSlot, renderWarningBanner(state));
  patchRegion(els.progressStrip, renderProgressStrip(state));
  patchRegion(els.primaryTabs, renderPrimaryTabs(state));

  // Show status filter pills on Workers tab; hide cleanly on Board and Sessions tabs
  if (state.primaryTab === "workers") {
    els.filterPills.classList.remove("hidden");
    patchRegion(els.filterPills, renderFilterPills(state));
    els.workersSection.classList.remove("hidden");
    els.boardSection.classList.add("hidden");
    els.sessionsSection.classList.add("hidden");
    patchRegion(els.workersSection, renderWorkersSection(state, nowMs));
  } else if (state.primaryTab === "sessions") {
    els.filterPills.classList.add("hidden");
    els.workersSection.classList.add("hidden");
    els.boardSection.classList.add("hidden");
    els.sessionsSection.classList.remove("hidden");
    patchRegion(els.sessionsSection, renderSessionsSection(state, nowMs));
  } else {
    els.filterPills.classList.add("hidden");
    els.workersSection.classList.add("hidden");
    els.sessionsSection.classList.add("hidden");
    els.boardSection.classList.remove("hidden");
    renderBoardSection(els.boardSection, state, nowMs);
  }

  renderInspector(els, state, nowMs);
}

/* ==========================================================================
   State Ingestion & Live Polling
   ========================================================================== */
function ingestAppStatePayload(payload, { fromUserSwitch = false } = {}) {
  if (!payload || typeof payload !== "object") return;

  const prevSwarmId = state.selectedSwarmId;
  const prevInspectedName = state.inspectedWorkerName;
  const prevSummaryWorker =
    state.swarm && prevInspectedName
      ? (state.swarm.workers || []).find((w) => w.name === prevInspectedName)
      : null;

  if (Array.isArray(payload.swarms)) {
    state.swarms = payload.swarms;
  }
  if ("swarm" in payload) {
    state.swarm = payload.swarm || null;
  }
  if ("session_pool" in payload) {
    state.sessionPool = payload.session_pool || null;
  } else if (fromUserSwitch) {
    state.sessionPool = null;
  }
  if ("selected_swarm_id" in payload) {
    state.selectedSwarmId = payload.selected_swarm_id || state.swarm?.swarm_id || null;
  } else if (state.swarm?.swarm_id) {
    state.selectedSwarmId = state.swarm.swarm_id;
  }

  state.serverWarning = payload.warning || null;
  state.lastSyncedAt = payload.generated_at || new Date().toISOString();
  state.initialLoaded = true;

  // If switched swarms, close inspector unless the worker exists in the new swarm
  if (fromUserSwitch || (prevSwarmId && state.selectedSwarmId !== prevSwarmId)) {
    const existsInNew =
      state.swarm &&
      state.inspectedWorkerName &&
      (state.swarm.workers || []).some((w) => w.name === state.inspectedWorkerName);
    if (!existsInNew) {
      state.inspectedWorkerName = null;
    }
  } else if (state.inspectedWorkerName && state.swarm) {
    const nextSummaryWorker = (state.swarm.workers || []).find(
      (w) => w.name === state.inspectedWorkerName
    );
    if (!nextSummaryWorker) {
      state.inspectedWorkerName = null;
    } else if (hasWorkerChangedOnDisk(prevSummaryWorker, nextSummaryWorker)) {
      // Quietly refresh open inspector detail when worker progressed on disk
      void fetchWorkerDetail(state.swarm.swarm_id, nextSummaryWorker.name, { quiet: true });
    }
  }

  // Clear any stored merge conflict once worker reaches merged or killed
  if (state.swarm) {
    for (const w of state.swarm.workers || []) {
      if (w.status === "merged" || w.status === "killed") {
        delete state.mergeConflictsByKey[workerKey(state.swarm.swarm_id, w.name)];
      }
    }
  }

  render();
}

function hasWorkerChangedOnDisk(prevW, nextW) {
  if (!prevW || !nextW) return true;
  return (
    prevW.status !== nextW.status ||
    prevW.last_progress_at !== nextW.last_progress_at ||
    prevW.latest_response_length !== nextW.latest_response_length ||
    prevW.completed_at !== nextW.completed_at ||
    prevW.merged_at !== nextW.merged_at ||
    prevW.slot !== nextW.slot ||
    prevW.session_origin !== nextW.session_origin ||
    prevW.session_turn !== nextW.session_turn ||
    (prevW.git_summary_brief?.changed_files_count || 0) !==
      (nextW.git_summary_brief?.changed_files_count || 0) ||
    (prevW.git_summary_brief?.commits_ahead || 0) !==
      (nextW.git_summary_brief?.commits_ahead || 0)
  );
}

async function refreshAppState({ swarmId = state.selectedSwarmId, force = false, fromUserSwitch = false } = {}) {
  if (!bridge.isConnected()) return;
  if (state.isRefreshingState && !force) return;

  // Pause background auto-refresh while an inline confirm or interactive action is running
  if (!force) {
    const hasActiveConfirm =
      state.pendingConfirm && state.pendingConfirm.expiresAt > Date.now();
    const selectFocused = document.activeElement?.tagName === "SELECT";
    if (hasActiveConfirm || state.runningAction || selectFocused) {
      return;
    }
  }

  state.isRefreshingState = true;
  render();

  try {
    const args = {
      board_since: 0,
      board_limit: 100,
    };
    const targetSwarmId = swarmId || requestedInitialSwarmId || undefined;
    if (targetSwarmId) {
      args.swarm_id = targetSwarmId;
    }

    const { isError, data } = await bridge.callTool("gemini_swarm_app_state", args);
    if (isError) {
      if (force) {
        showToast(data?.error || data?.message || "Failed to refresh swarm state.", "danger");
      }
    } else {
      ingestAppStatePayload(data, { fromUserSwitch });
    }
  } catch (err) {
    if (force) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    }
  } finally {
    state.isRefreshingState = false;
    render();
  }
}

async function fetchWorkerDetail(swarmId, workerName, { quiet = false } = {}) {
  if (!bridge.isConnected() || !swarmId || !workerName) return;
  const wKey = workerKey(swarmId, workerName);
  if (state.loadingDetailKey === wKey && quiet) return;

  state.loadingDetailKey = wKey;
  if (!quiet) {
    delete state.detailErrorByKey[wKey];
  }
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_app_worker_detail", {
      swarm_id: swarmId,
      worker_name: workerName,
      include_diff: true,
      max_diff_chars: 60000,
    });
    if (isError || !data?.worker) {
      state.detailErrorByKey[wKey] =
        data?.error || data?.message || "Could not load full worker detail.";
    } else {
      state.workerDetailsByKey[wKey] = data.worker;
      delete state.detailErrorByKey[wKey];
    }
  } catch (err) {
    state.detailErrorByKey[wKey] = err instanceof Error ? err.message : String(err);
  } finally {
    if (state.loadingDetailKey === wKey) {
      state.loadingDetailKey = null;
    }
    render();
  }
}

/* ==========================================================================
   Interactive Control Actions
   ========================================================================== */
function setPendingConfirm(key) {
  if (confirmExpiryTimer) clearTimeout(confirmExpiryTimer);
  state.pendingConfirm = {
    key,
    expiresAt: Date.now() + CONFIRM_TIMEOUT_MS,
  };
  confirmExpiryTimer = setTimeout(() => {
    if (state.pendingConfirm?.key === key) {
      state.pendingConfirm = null;
      render();
    }
  }, CONFIRM_TIMEOUT_MS + 50);
  render();
}

function clearPendingConfirm() {
  if (confirmExpiryTimer) clearTimeout(confirmExpiryTimer);
  state.pendingConfirm = null;
  render();
}

async function handlePollSwarm(deepCheck = false) {
  const swarmId = state.swarm?.swarm_id;
  if (!swarmId || state.runningAction) return;

  state.runningAction = deepCheck ? "deep_check" : "poll";
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_poll", {
      swarm_id: swarmId,
      deep_check: Boolean(deepCheck),
      auto_dispatch_queued: true,
      auto_retry_stalled: false,
      include_diff: true,
    });

    if (isError) {
      showToast(data?.error || data?.message || "Poll failed.", "danger");
    } else {
      const doneCount = (data?.newly_completed || []).length;
      const promotedCount = (data?.promoted_from_queue || []).length;
      const approvedCount = (data?.auto_approved || []).length;
      const parts = [];
      if (doneCount > 0) parts.push(`${doneCount} newly completed`);
      if (promotedCount > 0) parts.push(`${promotedCount} dispatched from queue`);
      if (approvedCount > 0) parts.push(`${approvedCount} auto-approved`);
      const summary = parts.length
        ? `${deepCheck ? "Deep check" : "Poll"}: ${parts.join(", ")}.`
        : `${deepCheck ? "Deep check" : "Poll"} complete — worker statuses up to date.`;
      showToast(summary, doneCount > 0 ? "success" : "info");
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId, force: true });
    if (state.inspectedWorkerName) {
      void fetchWorkerDetail(swarmId, state.inspectedWorkerName, { quiet: true });
    }
  }
}

async function handleOpenInGemini(conversationId, label) {
  if (!conversationId) {
    showToast("This item does not have a Gemini conversation ID yet.", "warning");
    return;
  }
  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_app_open_gemini", {
      conversation_id: conversationId,
    });
    if (isError) {
      showToast(data?.error || data?.message || "Could not switch Gemini App window.", "danger");
    } else {
      showToast(`Opened ${label || "conversation"} in macOS Gemini App.`, "info", 2800);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  }
}

async function handleRefreshSessionsPool({ quiet = false } = {}) {
  const repoDir = state.sessionPool?.repo_dir || state.swarm?.repo_dir;
  if (!bridge.isConnected() || !repoDir || state.runningAction) return;

  if (!quiet) {
    state.runningAction = "sessions:list";
    render();
  }

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_sessions", {
      action: "list",
      repo_dir: repoDir,
    });
    if (isError) {
      if (!quiet) {
        showToast(data?.error || data?.message || "Could not sync session pool.", "warning");
      }
    } else {
      if (data && ("pool" in data || "session_pool" in data)) {
        state.sessionPool = data.pool ?? data.session_pool ?? null;
      }
      if (!quiet) {
        const count = state.sessionPool?.slots?.length || 0;
        showToast(`Synced session pool (${count} slot${count === 1 ? "" : "s"}).`, "info", 2600);
      }
    }
  } catch (err) {
    if (!quiet) {
      showToast(err instanceof Error ? err.message : String(err), "warning");
    }
  } finally {
    if (!quiet) {
      state.runningAction = null;
    }
    render();
  }
}

async function handleResetSessionSlot(slot, deleteWorktree = false, explicitRepoDir = "") {
  const repoDir = explicitRepoDir || state.sessionPool?.repo_dir || state.swarm?.repo_dir;
  if (!repoDir || !slot || state.runningAction) return;

  state.pendingConfirm = null;
  state.runningAction = deleteWorktree ? `delete_slot:${slot}` : `reset_slot:${slot}`;
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_sessions", {
      action: "reset_slot",
      repo_dir: repoDir,
      slot,
      delete_worktree: Boolean(deleteWorktree),
    });

    if (isError) {
      showToast(
        data?.error ||
          data?.message ||
          `Failed to ${deleteWorktree ? "delete" : "reset"} session slot '${slot}'.`,
        "danger"
      );
    } else {
      if (data && ("pool" in data || "session_pool" in data)) {
        state.sessionPool = data.pool ?? data.session_pool ?? null;
      }
      if (deleteWorktree) {
        showToast(
          `Deleted slot '${slot}'${
            data?.deleted_worktree !== false ? " and removed persistent worktree." : "."
          }`,
          "warning"
        );
      } else {
        showToast(
          `Reset chat on slot '${slot}' — next run opens a fresh chat (worktree cache preserved).`,
          "success"
        );
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId: state.selectedSwarmId, force: true });
  }
}

async function handlePruneExpiredSessions() {
  const repoDir = state.sessionPool?.repo_dir || state.swarm?.repo_dir;
  if (!repoDir || state.runningAction) return;

  const ttlHours = state.swarm?.session_ttl_hours ?? 24;
  state.pendingConfirm = null;
  state.runningAction = "sessions:prune";
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_sessions", {
      action: "prune",
      repo_dir: repoDir,
      expired_only: true,
      delete_worktree: true,
      session_ttl_hours: ttlHours,
    });

    if (isError) {
      showToast(data?.error || data?.message || "Failed to prune expired session slots.", "danger");
    } else {
      if (data && ("pool" in data || "session_pool" in data)) {
        state.sessionPool = data.pool ?? data.session_pool ?? null;
      }
      const pruned = Array.isArray(data?.pruned_slots) ? data.pruned_slots : [];
      const deletedWts = Array.isArray(data?.deleted_worktrees) ? data.deleted_worktrees : [];
      const msg =
        pruned.length > 0
          ? `Pruned ${pruned.length} expired slot${pruned.length === 1 ? "" : "s"} (${pruned.join(
              ", "
            )})${deletedWts.length > 0 ? ` and removed ${deletedWts.length} worktree(s)` : ""}.`
          : `No expired session slots older than ${ttlHours}h to prune.`;
      showToast(msg, pruned.length > 0 ? "success" : "info");
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId: state.selectedSwarmId, force: true });
  }
}

async function handleMergeWorker(workerName) {
  const swarmId = state.swarm?.swarm_id;
  if (!swarmId || !workerName || state.runningAction) return;

  state.pendingConfirm = null;
  state.runningAction = `merge:${workerName}`;
  render();

  const wKey = workerKey(swarmId, workerName);

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_merge", {
      swarm_id: swarmId,
      worker_name: workerName,
      cleanup: true,
    });

    if (data?.error === "merge_conflict") {
      state.mergeConflictsByKey[wKey] = {
        message: data.message,
        conflicted_files: Array.isArray(data.conflicted_files) ? data.conflicted_files : [],
        worker_branch: data.worker_branch,
        workspace_dir: data.workspace_dir,
        details: data.details,
      };
      // Open inspector automatically so user immediately sees the conflicted files
      state.inspectedWorkerName = workerName;
      showToast(
        `Merge conflict on '${workerName}' (${(data.conflicted_files || []).length || "?"} file(s)). Aborted safely; worktree preserved.`,
        "danger",
        6500
      );
    } else if (isError) {
      showToast(data?.error || data?.message || `Merge failed for '${workerName}'.`, "danger", 6000);
    } else {
      delete state.mergeConflictsByKey[wKey];
      const msg = data?.no_changes
        ? `Worker '${workerName}' had no file changes; worktree cleaned up.`
        : `Merged '${workerName}' into ${data?.target_branch || "base branch"}${
            data?.merge_commit ? ` @ ${data.merge_commit.slice(0, 7)}` : ""
          }.`;
      showToast(msg, "success");
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger", 6000);
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId, force: true });
    if (state.inspectedWorkerName === workerName) {
      void fetchWorkerDetail(swarmId, workerName, { quiet: true });
    }
  }
}

async function handleKillWorker(workerName) {
  const swarmId = state.swarm?.swarm_id;
  if (!swarmId || !workerName || state.runningAction) return;

  const isAll = workerName === "all";
  state.pendingConfirm = null;
  state.runningAction = isAll ? "kill_all" : `kill:${workerName}`;
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_kill", {
      swarm_id: swarmId,
      worker_name: workerName,
      cleanup_worktree: true,
    });

    if (isError) {
      showToast(data?.error || data?.message || "Failed to stop worker(s).", "danger");
    } else {
      const killedList = data?.killed || [];
      const msg = isAll
        ? killedList.length > 0
          ? `Stopped ${killedList.length} worker(s): ${killedList.join(", ")}.`
          : data?.message || "No active workers to stop."
        : `Stopped worker '${workerName}' and cleaned up worktree.`;
      showToast(msg, "warning");
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId, force: true });
    if (state.inspectedWorkerName) {
      void fetchWorkerDetail(swarmId, state.inspectedWorkerName, { quiet: true });
    }
  }
}

async function handleSendFollowup() {
  const swarm = state.swarm;
  const workerName = state.inspectedWorkerName;
  if (!swarm || !workerName || state.runningAction) return;

  const wKey = workerKey(swarm.swarm_id, workerName);
  const draft = (state.draftMessagesByKey[wKey] || "").trim();
  if (!draft) return;

  state.runningAction = `send:${workerName}`;
  render();

  try {
    const { isError, data } = await bridge.callTool("gemini_swarm_send", {
      swarm_id: swarm.swarm_id,
      worker_name: workerName,
      message: draft,
    });

    if (isError) {
      showToast(data?.error || data?.message || `Failed to send message to '${workerName}'.`, "danger");
    } else {
      // Clear draft ONLY on successful send!
      state.draftMessagesByKey[wKey] = "";
      if (els.followupTextarea && els.followupTextarea.dataset.boundWorkerKey === wKey) {
        els.followupTextarea.value = "";
      }
      showToast(`Sent follow-up instructions to '${workerName}'.`, "success");
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.runningAction = null;
    await refreshAppState({ swarmId: swarm.swarm_id, force: true });
    void fetchWorkerDetail(swarm.swarm_id, workerName, { quiet: true });
  }
}

async function handleOpenWorkspaceFile(absPath, label) {
  if (!absPath) {
    showToast(`Cannot resolve full path for '${label || "file"}'.`, "warning");
    return;
  }
  const res = await bridge.openFileInAuxPane(absPath);
  if (res.ok) return;

  const copied = await tryCopyText(absPath);
  if (res.unsupported) {
    showToast(
      copied
        ? `File preview is only available in side-pane mode — copied path: ${absPath}`
        : `File preview is only available in side-pane mode (${absPath})`,
      "info",
      5000
    );
  } else {
    showToast(
      copied
        ? `Could not open file preview (worktree may be cleaned up) — copied path: ${absPath}`
        : `${res.error || "Could not open file preview"} (${absPath})`,
      "warning",
      5000
    );
  }
}

async function handleCoordinatorPrompt(kind, workerName) {
  if (!state.canSendMessage) return;
  const swarm = state.swarm;
  let text = "";

  if (kind === "start") {
    text = "Please create a new Gemini Swarm session for our current repository and outline parallel worker tasks.";
  } else if (swarm && workerName) {
    const wKey = workerKey(swarm.swarm_id, workerName);
    const conflict = state.mergeConflictsByKey[wKey];
    if (kind === "review-merge") {
      text = `Please review worker \`${workerName}\` in swarm \`${swarm.swarm_id}\` (check its output and git diff) and merge its worktree cleanly if everything passes.`;
    } else if (kind === "resolve-conflict" && conflict) {
      const files = (conflict.conflicted_files || []).join(", ") || "conflicted files";
      text = `Merging worker \`${workerName}\` in swarm \`${swarm.swarm_id}\` hit a merge conflict on: ${files} (branch \`${conflict.worker_branch || ""}\`, worktree \`${conflict.workspace_dir || ""}\`). Please inspect and resolve the conflict cleanly.`;
    } else {
      const w = (swarm.workers || []).find((x) => x.name === workerName);
      const errNote = w?.error ? ` (current error: ${w.error})` : "";
      text = `Please inspect worker \`${workerName}\` in swarm \`${swarm.swarm_id}\`${errNote}, diagnose any issues or blockers, and either send follow-up instructions or fix them.`;
    }
  }

  if (!text) return;
  try {
    await bridge.sendCoordinatorMessage(text);
    showToast("Sent request to Coordinator conversation.", "success", 3000);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "danger");
  }
}

function openWorkerInspector(workerName) {
  if (!state.swarm || !workerName) return;
  state.inspectedWorkerName = workerName;
  render();
  void fetchWorkerDetail(state.swarm.swarm_id, workerName);
}

function closeWorkerInspector() {
  if (!state.inspectedWorkerName) return;
  state.inspectedWorkerName = null;
  render();
}

/* ==========================================================================
   DOM Event Delegation
   ========================================================================== */
els.swarmSelect?.addEventListener("change", (e) => {
  const nextId = e.target.value;
  if (!nextId || nextId === state.selectedSwarmId) return;
  state.selectedSwarmId = nextId;
  state.pendingConfirm = null;
  void bridge.saveViewStateSafe({ version: 1, selectedSwarmId: nextId, primaryTab: state.primaryTab });
  void refreshAppState({ swarmId: nextId, force: true, fromUserSwitch: true });
});

els.followupTextarea?.addEventListener("input", (e) => {
  const swarmId = state.swarm?.swarm_id;
  const workerName = state.inspectedWorkerName;
  if (!swarmId || !workerName) return;
  const wKey = workerKey(swarmId, workerName);
  state.draftMessagesByKey[wKey] = e.target.value;
  if (els.followupSendBtn) {
    const hasConv = Boolean(
      (state.swarm.workers || []).find((w) => w.name === workerName)?.conversation_id
    );
    els.followupSendBtn.disabled =
      !hasConv || Boolean(state.runningAction) || !e.target.value.trim();
  }
});

els.followupTextarea?.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    void handleSendFollowup();
  }
});

els.followupForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  void handleSendFollowup();
});

els.appRoot?.addEventListener("change", (e) => {
  const target = e.target;
  if (!(target instanceof HTMLElement)) return;
  const action = target.dataset.action;
  if (action === "board-worker-filter") {
    state.boardWorkerFilter = target.value || "all";
    render();
  } else if (action === "board-kind-filter") {
    state.boardKindFilter = target.value || "all";
    render();
  }
});

els.appRoot?.addEventListener("click", async (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;

  const actionEl = target.closest("[data-action]");
  if (actionEl) {
    const action = actionEl.dataset.action;
    switch (action) {
      case "toggle-autorefresh":
        state.autoRefresh = !state.autoRefresh;
        render();
        if (state.autoRefresh) {
          void refreshAppState({ force: true });
        }
        return;

      case "manual-refresh":
        void refreshAppState({ force: true });
        if (state.swarm && state.inspectedWorkerName) {
          void fetchWorkerDetail(state.swarm.swarm_id, state.inspectedWorkerName);
        }
        return;

      case "poll-swarm":
        void handlePollSwarm(false);
        return;

      case "deep-check-swarm":
        void handlePollSwarm(true);
        return;

      case "ask-confirm":
        e.stopPropagation();
        setPendingConfirm(actionEl.dataset.confirmKey || "");
        return;

      case "cancel-confirm":
        e.stopPropagation();
        clearPendingConfirm();
        return;

      case "confirm-kill-all":
        e.stopPropagation();
        void handleKillWorker("all");
        return;

      case "confirm-kill-worker":
        e.stopPropagation();
        void handleKillWorker(actionEl.dataset.worker);
        return;

      case "confirm-merge-worker":
        e.stopPropagation();
        void handleMergeWorker(actionEl.dataset.worker);
        return;

      case "confirm-reset-slot":
        e.stopPropagation();
        void handleResetSessionSlot(
          actionEl.dataset.slot,
          actionEl.dataset.deleteWorktree === "true",
          actionEl.dataset.repoDir || ""
        );
        return;

      case "confirm-prune-sessions":
        e.stopPropagation();
        void handlePruneExpiredSessions();
        return;

      case "refresh-sessions-pool":
        void handleRefreshSessionsPool({ quiet: false });
        return;

      case "switch-primary-tab": {
        const nextTab = actionEl.dataset.tab;
        state.primaryTab =
          nextTab === "board" || nextTab === "sessions" ? nextTab : "workers";
        void bridge.saveViewStateSafe({
          version: 1,
          selectedSwarmId: state.selectedSwarmId,
          primaryTab: state.primaryTab,
        });
        render();
        if (state.primaryTab === "sessions" && !state.sessionPool && state.swarm?.repo_dir) {
          void handleRefreshSessionsPool({ quiet: true });
        }
        return;
      }

      case "set-status-filter":
        state.statusFilter = actionEl.dataset.filter || "all";
        state.primaryTab = "workers";
        render();
        return;

      case "inspect-worker":
        e.stopPropagation();
        openWorkerInspector(actionEl.dataset.worker);
        return;

      case "close-inspector":
        closeWorkerInspector();
        return;

      case "refresh-worker-detail":
        if (state.swarm && state.inspectedWorkerName) {
          void fetchWorkerDetail(state.swarm.swarm_id, state.inspectedWorkerName);
        }
        return;

      case "set-inspector-tab":
        state.inspectorTab = actionEl.dataset.tab === "diff" ? "diff" : "output";
        render();
        return;

      case "toggle-brief": {
        const wName = actionEl.dataset.worker;
        if (state.swarm && wName) {
          const wKey = workerKey(state.swarm.swarm_id, wName);
          const summary = (state.swarm.workers || []).find((w) => w.name === wName);
          const detail = state.workerDetailsByKey[wKey];
          const hasResp = Boolean(
            (detail?.latest_response || summary?.latest_response_preview || "").trim()
          );
          const current =
            state.briefExpandedByKey[wKey] !== undefined
              ? state.briefExpandedByKey[wKey]
              : !hasResp;
          state.briefExpandedByKey[wKey] = !current;
          render();
        }
        return;
      }

      case "copy-worker-brief": {
        e.stopPropagation();
        const wName = actionEl.dataset.worker;
        if (state.swarm && wName) {
          const wKey = workerKey(state.swarm.swarm_id, wName);
          const summary = (state.swarm.workers || []).find((w) => w.name === wName);
          const detail = state.workerDetailsByKey[wKey];
          const text = detail?.brief || summary?.brief_preview || "";
          const ok = await tryCopyText(text);
          showToast(ok ? "Copied task brief." : "Clipboard unavailable in sandbox.", ok ? "success" : "warning", 2200);
        }
        return;
      }

      case "copy-worker-response": {
        const wName = actionEl.dataset.worker;
        if (state.swarm && wName) {
          const wKey = workerKey(state.swarm.swarm_id, wName);
          const summary = (state.swarm.workers || []).find((w) => w.name === wName);
          const detail = state.workerDetailsByKey[wKey];
          const text = detail?.latest_response || summary?.latest_response_preview || "";
          const ok = await tryCopyText(text);
          showToast(ok ? "Copied worker response." : "Clipboard unavailable in sandbox.", ok ? "success" : "warning", 2200);
        }
        return;
      }

      case "copy-worker-diff": {
        const wName = actionEl.dataset.worker;
        if (state.swarm && wName) {
          const wKey = workerKey(state.swarm.swarm_id, wName);
          const diff = state.workerDetailsByKey[wKey]?.live_git?.diff || "";
          const ok = await tryCopyText(diff);
          showToast(ok ? "Copied unified git diff." : "Clipboard unavailable in sandbox.", ok ? "success" : "warning", 2200);
        }
        return;
      }

      case "copy-text": {
        e.stopPropagation();
        const val = actionEl.dataset.copyValue || "";
        const ok = await tryCopyText(val);
        showToast(ok ? `Copied: ${val}` : val, "info", 2500);
        return;
      }

      case "toggle-diff-wrap":
        state.diffWrap = !state.diffWrap;
        render();
        return;

      case "open-file":
        void handleOpenWorkspaceFile(actionEl.dataset.filePath, actionEl.dataset.fileLabel);
        return;

      case "open-gemini":
        e.stopPropagation();
        void handleOpenInGemini(actionEl.dataset.conversationId, actionEl.dataset.worker);
        return;

      case "dismiss-conflict":
        if (state.swarm && actionEl.dataset.worker) {
          delete state.mergeConflictsByKey[workerKey(state.swarm.swarm_id, actionEl.dataset.worker)];
          render();
        }
        return;

      case "toggle-board-sort":
        state.boardSort = state.boardSort === "newest" ? "oldest" : "newest";
        render();
        return;

      case "reset-board-filters":
        state.boardWorkerFilter = "all";
        state.boardKindFilter = "all";
        render();
        return;

      case "ask-coordinator-start":
        void handleCoordinatorPrompt("start");
        return;

      case "coordinator-review-merge":
        void handleCoordinatorPrompt("review-merge", actionEl.dataset.worker);
        return;

      case "coordinator-fix":
        void handleCoordinatorPrompt("fix", actionEl.dataset.worker);
        return;

      case "coordinator-resolve-conflict":
        void handleCoordinatorPrompt("resolve-conflict", actionEl.dataset.worker);
        return;

      default:
        break;
    }
  }

  // Clicking a worker card body opens the inspector for that worker
  const cardEl = target.closest("[data-card-worker]");
  if (cardEl && !target.closest("button, a, select, textarea, input")) {
    openWorkerInspector(cardEl.dataset.cardWorker);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.pendingConfirm) {
      clearPendingConfirm();
    } else if (state.inspectedWorkerName && document.activeElement !== els.followupTextarea) {
      closeWorkerInspector();
    }
  }
});

/* ==========================================================================
   Initialize SEP-1865 MCP App Bridge & Lifecycle
   ========================================================================== */
const bridge = createSwarmBridge({
  onInitialToolInput(args) {
    if (args?.swarm_id && typeof args.swarm_id === "string") {
      requestedInitialSwarmId = args.swarm_id;
    }
  },
  onInitialToolResult(payload, isError) {
    if (initialFallbackTimer) {
      clearTimeout(initialFallbackTimer);
      initialFallbackTimer = null;
    }
    if (isError) {
      showToast(payload?.error || "Initial panel tool call reported an error.", "danger");
      void refreshAppState({ force: true });
      return;
    }
    ingestAppStatePayload(payload);
  },
  onToolCancelled(reason) {
    showToast(`Tool cancelled: ${reason}`, "warning");
  },
  onHostContextChanged() {
    state.canSendMessage = bridge.canSendMessage();
    render();
  },
  onTeardown() {
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    if (confirmExpiryTimer) clearTimeout(confirmExpiryTimer);
    if (initialFallbackTimer) clearTimeout(initialFallbackTimer);
  },
});

async function boot() {
  render();

  try {
    const { hostContext } = await bridge.connect();
    state.connected = true;
    state.connectionError = null;
    state.canSendMessage = bridge.canSendMessage();

    // Restore lightweight saved view state if provided by host
    const saved = hostContext?.viewState;
    if (saved && typeof saved === "object" && saved.version === 1) {
      if (
        saved.primaryTab === "board" ||
        saved.primaryTab === "sessions" ||
        saved.primaryTab === "workers"
      ) {
        state.primaryTab = saved.primaryTab;
      }
      if (typeof saved.selectedSwarmId === "string" && !requestedInitialSwarmId) {
        requestedInitialSwarmId = saved.selectedSwarmId;
      }
    }

    render();

    // Fallback initial load if opened in global full-page view without an initial toolresult notification
    if (!state.initialLoaded) {
      initialFallbackTimer = setTimeout(() => {
        if (!state.initialLoaded) {
          void refreshAppState({ force: true });
        }
      }, 180);
    }

    // Start 2500ms live disk auto-refresh loop
    autoRefreshTimer = setInterval(() => {
      if (state.autoRefresh) {
        void refreshAppState({ force: false });
      }
    }, AUTO_REFRESH_INTERVAL_MS);
  } catch (err) {
    state.connected = false;
    state.connectionError =
      "Waiting for Antigravity MCP Host handshake (" +
      (err instanceof Error ? err.message : String(err)) +
      ")";
    render();
  }
}

void boot();
