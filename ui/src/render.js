import { icons } from "./icons.js";
import {
  STATUS_META,
  BOARD_KIND_TONE,
  workerKey,
  sortWorkersSmart,
  computeFilterCounts,
  matchesStatusFilter,
} from "./state.js";
import {
  escapeHtml,
  formatRelativeTime,
  formatDuration,
  pathBasename,
  resolveWorkspaceFilePath,
  renderSafeMarkdown,
  renderUnifiedDiff,
} from "./utils.js";

/**
 * Patch an element's innerHTML only when changed, preserving scroll positions
 * on both the container and any nested [data-scroll-key] descendants.
 */
export function patchRegion(el, nextHtml) {
  if (!el) return false;
  if (el.__lastHtml === nextHtml) return false;

  const savedScrolls = new Map();
  if (el.dataset?.scrollKey) {
    savedScrolls.set(el.dataset.scrollKey, { top: el.scrollTop, left: el.scrollLeft });
  }
  const scrollables = el.querySelectorAll("[data-scroll-key]");
  for (const node of scrollables) {
    savedScrolls.set(node.dataset.scrollKey, { top: node.scrollTop, left: node.scrollLeft });
  }

  el.innerHTML = nextHtml;
  el.__lastHtml = nextHtml;

  if (el.dataset?.scrollKey && savedScrolls.has(el.dataset.scrollKey)) {
    const pos = savedScrolls.get(el.dataset.scrollKey);
    el.scrollTop = pos.top;
    el.scrollLeft = pos.left;
  }
  const nextScrollables = el.querySelectorAll("[data-scroll-key]");
  for (const node of nextScrollables) {
    const pos = savedScrolls.get(node.dataset.scrollKey);
    if (pos) {
      node.scrollTop = pos.top;
      node.scrollLeft = pos.left;
    }
  }
  return true;
}

function renderStatusBadge(status) {
  const meta = STATUS_META[status] || { label: status || "unknown", tone: "neutral", pulse: false };
  return `<span class="status-badge tone-${escapeHtml(meta.tone)}"><span class="status-dot ${meta.pulse ? "pulse" : ""}"></span>${escapeHtml(meta.label)}</span>`;
}

function renderRoleBadge(role) {
  const r = role || "author";
  return `<span class="role-badge role-${escapeHtml(r)}">${escapeHtml(r)}</span>`;
}

function isConfirming(state, key) {
  return Boolean(
    state.pendingConfirm &&
      state.pendingConfirm.key === key &&
      state.pendingConfirm.expiresAt > Date.now()
  );
}

/**
 * Compact session origin badge for worker cards & inspector.
 * Gracefully returns empty string when older swarm data lacks session_origin.
 */
function renderSessionOriginBadge(worker, { detailed = false } = {}) {
  const origin = worker?.session_origin;
  if (!origin) return "";

  const slotLabel = worker.slot || worker.name || "default";
  if (origin === "reused") {
    const turn = worker.session_turn || 2;
    const tip = `Reused warm Gemini conversation on slot '${slotLabel}' (turn #${turn})`;
    return `<span class="wc-tag tag-session-reused" title="${escapeHtml(tip)}">${icons.recycle(
      11
    )}<span>Reused #${escapeHtml(turn)}</span></span>`;
  }
  if (origin === "rotated") {
    const reason = worker.rotation_reason || "policy";
    const tip = `Rotated to fresh chat (${reason}) on slot '${slotLabel}'`;
    const label = detailed ? `Rotated (${reason})` : "Rotated";
    return `<span class="wc-tag tag-session-rotated" title="${escapeHtml(tip)}">${icons.rotate(
      11
    )}<span>${escapeHtml(label)}</span></span>`;
  }
  if (origin === "fresh") {
    const tip = worker.slot
      ? `Started fresh Gemini conversation on slot '${slotLabel}'`
      : "Started fresh Gemini conversation";
    return `<span class="wc-tag tag-session-fresh" title="${escapeHtml(tip)}">${icons.sparkle(
      11
    )}<span>Fresh</span></span>`;
  }
  return "";
}

/**
 * Sync the persistent <select id="swarm-select"> without closing an actively focused menu.
 */
export function renderSwarmSelect(selectEl, state, nowMs) {
  if (!selectEl || document.activeElement === selectEl) return;

  if (!state.initialLoaded && state.swarms.length === 0) {
    const html = `<option value="">Loading swarms…</option>`;
    if (selectEl.__lastOptionsHtml !== html) {
      selectEl.innerHTML = html;
      selectEl.__lastOptionsHtml = html;
    }
    return;
  }

  if (state.swarms.length === 0) {
    const html = `<option value="">No swarm sessions found</option>`;
    if (selectEl.__lastOptionsHtml !== html) {
      selectEl.innerHTML = html;
      selectEl.__lastOptionsHtml = html;
    }
    return;
  }

  const optionsHtml = state.swarms
    .map((s) => {
      const c = s.worker_counts || {};
      const active = (c.running || 0) + (c.needs_approval || 0);
      const total = c.total || 0;
      const rel = formatRelativeTime(s.updated_at, nowMs);
      const label = `${s.title || s.swarm_id} · ${active}/${total} active · ${rel}`;
      const selected = s.swarm_id === state.selectedSwarmId ? " selected" : "";
      return `<option value="${escapeHtml(s.swarm_id)}"${selected}>${escapeHtml(label)}</option>`;
    })
    .join("");

  if (selectEl.__lastOptionsHtml !== optionsHtml) {
    selectEl.innerHTML = optionsHtml;
    selectEl.__lastOptionsHtml = optionsHtml;
  }
  if (state.selectedSwarmId && selectEl.value !== state.selectedSwarmId) {
    selectEl.value = state.selectedSwarmId;
  }
}

export function renderHeaderActions(state) {
  const swarm = state.swarm;
  const hasSwarm = Boolean(swarm);
  const busy = Boolean(state.runningAction);

  const killableCount = hasSwarm
    ? (swarm.workers || []).filter((w) => w.status !== "merged" && w.status !== "killed").length
    : 0;

  const liveBtn = state.autoRefresh
    ? `<button type="button" class="btn btn-live-on" data-action="toggle-autorefresh" title="Auto-refreshing every 2.5s (click to pause)"><span class="live-dot pulsing"></span><span>Live 2.5s</span></button>`
    : `<button type="button" class="btn" data-action="toggle-autorefresh" title="Auto-refresh paused (click to resume 2.5s live sync)">${icons.pause()}<span>Paused</span></button>`;

  const refreshBtn = `<button type="button" class="btn btn-icon" data-action="manual-refresh" title="Refresh state from disk now" aria-label="Refresh state">${
    state.isRefreshingState ? `<span class="spin">${icons.refresh()}</span>` : icons.refresh()
  }</button>`;

  const pollSpin = state.runningAction === "poll";
  const deepSpin = state.runningAction === "deep_check";

  const pollBtn = `<button type="button" class="btn" data-action="poll-swarm" ${
    !hasSwarm || busy ? "disabled" : ""
  } title="Low-flicker sidebar poll & promote queued workers">${
    pollSpin ? `<span class="spin">${icons.refresh()}</span>` : icons.radar()
  }<span>Poll</span></button>`;

  const deepBtn = `<button type="button" class="btn" data-action="deep-check-swarm" ${
    !hasSwarm || busy ? "disabled" : ""
  } title="Deep-inspect every active worker conversation in Gemini App">${
    deepSpin ? `<span class="spin">${icons.refresh()}</span>` : icons.deepScan()
  }<span>Deep Check</span></button>`;

  let killAllControl = "";
  if (isConfirming(state, "kill-all")) {
    killAllControl = `<span class="inline-confirm-group">
      <button type="button" class="btn btn-danger-solid" data-action="confirm-kill-all" ${busy ? "disabled" : ""}>
        ${state.runningAction === "kill_all" ? "Stopping…" : `Confirm Kill All (${killableCount})?`}
      </button>
      <button type="button" class="btn" data-action="cancel-confirm">Cancel</button>
    </span>`;
  } else {
    killAllControl = `<button type="button" class="btn btn-danger" data-action="ask-confirm" data-confirm-key="kill-all" ${
      !hasSwarm || killableCount === 0 || busy ? "disabled" : ""
    } title="Stop all active/unmerged workers and clean up unmerged worktrees">${icons.stopOctagon()}<span>Kill All</span></button>`;
  }

  return `${liveBtn}${refreshBtn}${pollBtn}${deepBtn}${killAllControl}`;
}

export function renderHeaderMeta(state) {
  const swarm = state.swarm;
  if (!swarm) {
    return `<span class="meta-pill">No active swarm selected</span>`;
  }

  const counts = swarm.worker_counts || {};
  const running = counts.running || 0;
  const maxConc = swarm.max_concurrency || 1;
  const repoBase = pathBasename(swarm.repo_dir);

  const dots = [];
  const capDots = Math.min(6, maxConc);
  for (let i = 0; i < capDots; i += 1) {
    dots.push(`<span class="slot-dot ${i < running ? "filled" : ""}"></span>`);
  }

  const branchLabel = swarm.is_git_repo
    ? `${swarm.base_branch || "HEAD"}${swarm.base_commit ? ` @ ${swarm.base_commit.slice(0, 7)}` : ""}`
    : "non-git (shared dir)";

  const autoApprovePill = swarm.auto_approve
    ? `<span class="meta-pill tone-success" title="Safe pending permissions in Gemini App are auto-approved during polling">${icons.shieldCheck()}<span>Auto-Approve: ON</span></span>`
    : `<span class="meta-pill tone-warning" title="Auto-approve disabled; workers wait for manual approval">${icons.alert(12)}<span>Auto-Approve: OFF</span></span>`;

  let sessionsPill = "";
  if (swarm.default_session_policy) {
    const policy = String(swarm.default_session_policy);
    const maxTasks = swarm.max_session_tasks ?? 6;
    const ttlHours = swarm.session_ttl_hours ?? 24;
    const persistOn =
      typeof swarm.persistent_worktrees === "boolean"
        ? swarm.persistent_worktrees
        : policy !== "fresh";
    const policyDesc =
      policy === "auto"
        ? "Auto session reuse enabled"
        : policy === "reuse"
        ? "Warm session reuse preferred"
        : "Fresh session per task";
    const tip = `${policyDesc} · Task rotation cap: ${maxTasks} tasks · Idle TTL: ${ttlHours}h · Persistent worktrees: ${
      persistOn ? "ON" : "OFF"
    } (click to open Sessions pool)`;
    sessionsPill = `<button type="button" class="meta-pill meta-pill-clickable" data-action="switch-primary-tab" data-tab="sessions" title="${escapeHtml(
      tip
    )}">
      ${icons.recycle(12)}<span>Sessions: ${escapeHtml(policy)} (${escapeHtml(`${maxTasks}t / ${ttlHours}h`)})</span>
    </button>`;
  }

  return `
    <button type="button" class="meta-pill meta-pill-clickable" data-action="copy-text" data-copy-value="${escapeHtml(
      swarm.repo_dir
    )}" title="${escapeHtml(swarm.repo_dir)} (click to copy path)">
      ${icons.folder()}<strong>${escapeHtml(repoBase)}</strong>
    </button>
    <span class="meta-pill meta-mono" title="Base branch & commit">
      ${icons.branch()}<span>${escapeHtml(branchLabel)}</span>
    </span>
    <span class="meta-pill" title="Active running workers / max concurrency (${counts.queued || 0} queued, ${
      counts.needs_approval || 0
    } awaiting approval)">
      <span>Slots:</span><strong>${running} / ${maxConc}</strong>
      <span class="slot-dots">${dots.join("")}</span>
    </span>
    <span class="meta-pill" title="Default Gemini worker model">
      ${icons.cpu()}<strong>${escapeHtml(swarm.default_model || "Carbon 高")}</strong>
    </span>
    ${sessionsPill}
    ${autoApprovePill}
  `;
}

export function renderWarningBanner(state) {
  const warnings = [];
  if (state.connectionError) {
    warnings.push(state.connectionError);
  }
  if (state.serverWarning) {
    warnings.push(state.serverWarning);
  }
  if (warnings.length === 0) return "";
  return `<div class="wc-banner banner-warning">${icons.alert()}<span>${escapeHtml(warnings.join(" · "))}</span></div>`;
}

export function renderProgressStrip(state) {
  const swarm = state.swarm;
  if (!swarm) return "";
  const c = swarm.worker_counts || {};
  const total = c.total || (swarm.workers || []).length || 0;
  if (total === 0) {
    return `<div class="progress-track" title="No workers added yet"></div>`;
  }

  const pct = (n) => `${((n / total) * 100).toFixed(2)}%`;
  const merged = c.merged || 0;
  const completed = c.completed || 0;
  const running = c.running || 0;
  const attention = (c.needs_approval || 0) + (c.stalled || 0);
  const failed = (c.failed || 0) + (c.killed || 0);
  const queued = c.queued || 0;

  return `
    <div class="progress-track" title="Merged: ${merged} | Completed: ${completed} | Running: ${running} | Attention: ${attention} | Failed/Killed: ${failed} | Queued: ${queued}">
      ${merged > 0 ? `<div class="progress-seg seg-merged" style="width:${pct(merged)}"></div>` : ""}
      ${completed > 0 ? `<div class="progress-seg seg-completed" style="width:${pct(completed)}"></div>` : ""}
      ${running > 0 ? `<div class="progress-seg seg-running" style="width:${pct(running)}"></div>` : ""}
      ${attention > 0 ? `<div class="progress-seg seg-attention" style="width:${pct(attention)}"></div>` : ""}
      ${failed > 0 ? `<div class="progress-seg seg-failed" style="width:${pct(failed)}"></div>` : ""}
      ${queued > 0 ? `<div class="progress-seg seg-queued" style="width:${pct(queued)}"></div>` : ""}
    </div>
  `;
}

export function renderPrimaryTabs(state) {
  const workersCount = state.swarm?.workers?.length || 0;
  const boardCount = state.swarm?.board?.length || 0;
  const sessionsCount = state.sessionPool?.slots?.length || 0;

  return `
    <button type="button" role="tab" aria-selected="${state.primaryTab === "workers"}" class="view-tab ${
      state.primaryTab === "workers" ? "active" : ""
    }" data-action="switch-primary-tab" data-tab="workers">
      ${icons.users()}<span>Workers</span><span class="tab-count">${workersCount}</span>
    </button>
    <button type="button" role="tab" aria-selected="${state.primaryTab === "board"}" class="view-tab ${
      state.primaryTab === "board" ? "active" : ""
    }" data-action="switch-primary-tab" data-tab="board">
      ${icons.board()}<span>Board</span><span class="tab-count">${boardCount}</span>
    </button>
    <button type="button" role="tab" aria-selected="${state.primaryTab === "sessions"}" class="view-tab ${
      state.primaryTab === "sessions" ? "active" : ""
    }" data-action="switch-primary-tab" data-tab="sessions">
      ${icons.layers()}<span>Sessions</span><span class="tab-count">${sessionsCount}</span>
    </button>
  `;
}

export function renderFilterPills(state) {
  if (!state.swarm) return "";
  const counts = computeFilterCounts(
    state.swarm.workers || [],
    state.swarm.swarm_id,
    state.mergeConflictsByKey
  );

  const pills = [
    { id: "all", label: "All", count: counts.all, extraCls: "" },
    { id: "active", label: "Active", count: counts.active, extraCls: "" },
    {
      id: "attention",
      label: "Needs Attention",
      count: counts.attention,
      extraCls: counts.attention > 0 ? "pill-attention" : "",
    },
    { id: "completed", label: "Completed", count: counts.completed, extraCls: "" },
    { id: "merged", label: "Merged", count: counts.merged, extraCls: "" },
    { id: "queued", label: "Queued", count: counts.queued, extraCls: "" },
    {
      id: "issues",
      label: "Issues",
      count: counts.issues,
      extraCls: counts.issues > 0 ? "pill-issues" : "",
    },
  ];

  return pills
    .map(
      (p) =>
        `<button type="button" class="filter-pill ${p.extraCls} ${
          state.statusFilter === p.id ? "active" : ""
        }" data-action="set-status-filter" data-filter="${p.id}">
          <span>${escapeHtml(p.label)}</span>
          <span class="pill-num">${p.count}</span>
        </button>`
    )
    .join("");
}

export function renderWorkersSection(state, nowMs) {
  if (!state.initialLoaded && !state.swarm) {
    return `<div class="empty-state">
      <h3>Connecting to Gemini Swarm…</h3>
      <p>Reading persisted swarm sessions and live worker status.</p>
    </div>`;
  }

  if (!state.swarm) {
    return `<div class="empty-state">
      <h3>No Active Swarm Sessions Found</h3>
      <p>Create a Gemini Swarm session with <code>gemini_swarm_create</code> and dispatch parallel workers to monitor them live here.</p>
      ${
        state.canSendMessage
          ? `<button type="button" class="btn btn-primary" data-action="ask-coordinator-start">
              ${icons.sparkle()}<span>Ask Coordinator to Start a Swarm</span>
            </button>`
          : ""
      }
    </div>`;
  }

  const allWorkers = sortWorkersSmart(state.swarm.workers || []);
  if (allWorkers.length === 0) {
    return `<div class="empty-state">
      <h3>Swarm "${escapeHtml(state.swarm.title)}" Has No Workers Yet</h3>
      <p>Dispatch parallel author, reader, or reviewer workers via <code>gemini_swarm_add</code>.</p>
    </div>`;
  }

  const filtered = allWorkers.filter((w) =>
    matchesStatusFilter(w, state.statusFilter, state.swarm.swarm_id, state.mergeConflictsByKey)
  );

  if (filtered.length === 0) {
    return `<div class="empty-state">
      <h3>No Workers Match This Filter</h3>
      <p>0 of ${allWorkers.length} workers match the active status filter.</p>
      <button type="button" class="btn" data-action="set-status-filter" data-filter="all">Show All Workers (${allWorkers.length})</button>
    </div>`;
  }

  const cardsHtml = filtered.map((w) => renderWorkerCard(w, state, nowMs)).join("");
  return `<div class="workers-grid">${cardsHtml}</div>`;
}

function countUniqueWorkerFiles(worker) {
  const names = new Set();
  for (const tf of worker.touched_files || []) {
    const key = tf?.path || tf?.name;
    if (key) names.add(key);
  }
  for (const cf of worker.git_summary_brief?.changed_files || []) {
    if (cf) names.add(cf);
  }
  const gitCount = worker.git_summary_brief?.changed_files_count || 0;
  return Math.max(names.size, gitCount);
}

function renderWorkerCard(worker, state, nowMs) {
  const swarmId = state.swarm.swarm_id;
  const wKey = workerKey(swarmId, worker.name);
  const isSelected = state.inspectedWorkerName === worker.name;
  const conflict = state.mergeConflictsByKey[wKey];
  const busy = Boolean(state.runningAction);

  const cardToneCls =
    conflict || worker.status === "failed"
      ? "card-danger"
      : worker.status === "needs_approval" || worker.status === "stalled"
      ? "card-attention"
      : "";

  const shortBranch = worker.branch ? pathBasename(worker.branch) : "worktree";
  const persistentSlotName = worker.slot || shortBranch;
  const persistentTip = `Persistent worktree slot '${persistentSlotName}' (disk & node_modules caches preserved)${
    worker.branch ? ` · branch: ${worker.branch}` : ""
  }`;

  // Workspace / branch / persistent slot pill
  let wsTag = "";
  if (worker.status === "merged" && worker.merge_commit) {
    const mergedTag = `<span class="wc-tag meta-mono" title="Merged commit ${escapeHtml(
      worker.merge_commit
    )}">${icons.merge(12)}<span>merged @ ${escapeHtml(worker.merge_commit.slice(0, 7))}</span></span>`;
    const slotTag =
      worker.slot_persistent === true
        ? `<span class="wc-tag tag-persistent meta-mono" title="${escapeHtml(persistentTip)}">${icons.layers(
            11
          )}<span>slot:${escapeHtml(persistentSlotName)}</span></span>`
        : "";
    wsTag = `${mergedTag}${slotTag}`;
  } else if (worker.workspace_mode === "worktree") {
    const ahead = worker.git_summary_brief?.commits_ahead;
    const dirty = worker.git_summary_brief?.dirty;
    const extra = ahead ? ` +${ahead}` : dirty ? " *" : "";
    if (worker.slot_persistent === true) {
      wsTag = `<span class="wc-tag tag-persistent meta-mono" title="${escapeHtml(
        persistentTip
      )}">${icons.layers(12)}<span>slot:${escapeHtml(persistentSlotName + extra)}</span></span>`;
    } else {
      wsTag = `<span class="wc-tag meta-mono" title="${escapeHtml(
        worker.branch || "isolated git worktree"
      )}">${icons.branch(12)}<span>worktree:${escapeHtml(shortBranch + extra)}</span></span>`;
    }
  } else {
    const inheritSlot =
      worker.slot_persistent === true && worker.slot
        ? `<span class="wc-tag tag-persistent meta-mono" title="${escapeHtml(persistentTip)}">${icons.layers(
            11
          )}<span>slot:${escapeHtml(worker.slot)}</span></span>`
        : "";
    wsTag = `<span class="wc-tag" title="Shared repository directory (inherit mode)">${icons.folder(
      12
    )}<span>inherit</span></span>${inheritSlot}`;
  }

  const sessionBadge = renderSessionOriginBadge(worker);

  const fileCount = countUniqueWorkerFiles(worker);
  const filesTag =
    fileCount > 0
      ? `<span class="wc-tag" title="${fileCount} touched or modified file(s)">${icons.fileCode(
          12
        )}<span>${fileCount} file${fileCount === 1 ? "" : "s"}</span></span>`
      : "";

  const approvedCount = (worker.auto_approved_actions || []).length;
  const approvedTag =
    approvedCount > 0
      ? `<span class="wc-tag tag-approved" title="${approvedCount} permission prompt(s) auto-approved">${icons.check(
          11
        )}<span>${approvedCount} auto-approved</span></span>`
      : "";

  // Highlight banners (merge conflict / pending prompt / error)
  let bannerHtml = "";
  if (conflict) {
    const cCount = (conflict.conflicted_files || []).length;
    bannerHtml = `<div class="wc-banner banner-danger">${icons.alert(
      13
    )}<span><strong>Merge conflict</strong>${
      cCount ? ` in ${cCount} file${cCount === 1 ? "" : "s"}` : ""
    } — worktree preserved. Click Inspect to resolve.</span></div>`;
  } else if (worker.pending_prompt || (worker.pending_actions && worker.pending_actions.length > 0)) {
    const actionLabels = (worker.pending_actions || [])
      .map((a) => a.label)
      .filter(Boolean)
      .join(", ");
    const promptMsg =
      worker.pending_prompt || (actionLabels ? `Awaiting confirmation: ${actionLabels}` : "Awaiting user approval in Gemini App");
    bannerHtml = `<div class="wc-banner banner-warning">${icons.alert(13)}<span>${escapeHtml(promptMsg)}</span></div>`;
  } else if (worker.error) {
    bannerHtml = `<div class="wc-banner banner-danger">${icons.alert(13)}<span>${escapeHtml(worker.error)}</span></div>`;
  }

  // Latest progress step(s) or output preview
  const steps = worker.last_progress_steps || [];
  let activityHtml = "";
  if (steps.length > 0) {
    const latestStep = steps[steps.length - 1];
    const prevStep = steps.length > 1 ? steps[steps.length - 2] : null;
    activityHtml = `<div class="wc-activity">
      ${prevStep ? `<div class="wc-step-muted">↳ ${escapeHtml(prevStep)}</div>` : ""}
      <div class="wc-step-line">${icons.terminal(12)}<span>${escapeHtml(latestStep)}</span></div>
    </div>`;
  } else if (worker.latest_response_preview) {
    activityHtml = `<div class="wc-activity">
      <div class="wc-step-line">${escapeHtml(worker.latest_response_preview)}</div>
    </div>`;
  } else if (worker.brief_preview) {
    activityHtml = `<div class="wc-activity">
      <div class="wc-step-muted">Brief: ${escapeHtml(worker.brief_preview)}</div>
    </div>`;
  }

  // Duration & updated relative timestamp
  const endTime = worker.merged_at || worker.completed_at || null;
  const duration = worker.started_at
    ? formatDuration(worker.started_at, endTime, nowMs)
    : worker.queued_at
    ? `queued ${formatDuration(worker.queued_at, null, nowMs)}`
    : "—";
  const lastTouch = worker.last_progress_at || worker.completed_at || worker.started_at || worker.queued_at;
  const relUpdated = lastTouch ? formatRelativeTime(lastTouch, nowMs) : "—";

  // Quick card buttons
  const canMerge =
    worker.status === "completed" && worker.workspace_mode === "worktree" && Boolean(worker.branch);
  const canStop = ["running", "needs_approval", "queued", "stalled"].includes(worker.status);

  const mergeConfirmKey = `card-merge:${worker.name}`;
  const stopConfirmKey = `card-stop:${worker.name}`;

  let mergeBtnHtml = "";
  if (canMerge) {
    if (isConfirming(state, mergeConfirmKey)) {
      mergeBtnHtml = `<span class="inline-confirm-group">
        <button type="button" class="btn btn-sm btn-success" data-action="confirm-merge-worker" data-worker="${escapeHtml(
          worker.name
        )}" ${busy ? "disabled" : ""}>
          ${state.runningAction === `merge:${worker.name}` ? "Merging…" : "Confirm?"}
        </button>
        <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
      </span>`;
    } else {
      mergeBtnHtml = `<button type="button" class="btn btn-sm btn-success" data-action="ask-confirm" data-confirm-key="${escapeHtml(
        mergeConfirmKey
      )}" ${busy ? "disabled" : ""} title="Auto-commit & merge worktree branch into base branch">${icons.merge(
        12
      )}<span>Merge</span></button>`;
    }
  }

  let stopBtnHtml = "";
  if (canStop) {
    if (isConfirming(state, stopConfirmKey)) {
      stopBtnHtml = `<span class="inline-confirm-group">
        <button type="button" class="btn btn-sm btn-danger-solid" data-action="confirm-kill-worker" data-worker="${escapeHtml(
          worker.name
        )}" ${busy ? "disabled" : ""}>
          ${state.runningAction === `kill:${worker.name}` ? "Stopping…" : "Confirm?"}
        </button>
        <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
      </span>`;
    } else {
      stopBtnHtml = `<button type="button" class="btn btn-sm btn-danger" data-action="ask-confirm" data-confirm-key="${escapeHtml(
        stopConfirmKey
      )}" ${busy ? "disabled" : ""} title="Stop worker & clean up worktree">${icons.stopOctagon(
        12
      )}<span>Stop</span></button>`;
    }
  }

  const openGeminiBtn = worker.conversation_id
    ? `<button type="button" class="btn btn-sm" data-action="open-gemini" data-conversation-id="${escapeHtml(
        worker.conversation_id
      )}" data-worker="${escapeHtml(worker.name)}" title="Open worker conversation in macOS Gemini App">${icons.external(
        12
      )}<span>Gemini</span></button>`
    : "";

  return `
    <article class="worker-card ${isSelected ? "selected" : ""} ${cardToneCls}" data-card-worker="${escapeHtml(
      worker.name
    )}">
      <div class="wc-top">
        <div class="wc-title-group">
          <span class="wc-name" title="${escapeHtml(worker.name)}">${escapeHtml(worker.name)}</span>
          ${renderRoleBadge(worker.role)}
        </div>
        ${renderStatusBadge(worker.status)}
      </div>

      <div class="wc-tags">
        <span class="wc-tag" title="Model">${icons.cpu(11)}<span>${escapeHtml(worker.model || "Carbon 高")}</span></span>
        ${sessionBadge}
        ${wsTag}
        ${filesTag}
        ${approvedTag}
      </div>

      ${bannerHtml}
      ${activityHtml}

      <div class="wc-footer">
        <span class="wc-time" title="Elapsed: ${escapeHtml(duration)} · Last activity: ${escapeHtml(
          lastTouch || "—"
        )}">
          ${icons.clock(12)}<span>${escapeHtml(duration)} · ${escapeHtml(relUpdated)}</span>
        </span>
        <div class="wc-actions">
          <button type="button" class="btn btn-sm ${isSelected ? "btn-primary" : ""}" data-action="inspect-worker" data-worker="${escapeHtml(
            worker.name
          )}">${icons.inspect(12)}<span>Inspect</span></button>
          ${openGeminiBtn}
          ${mergeBtnHtml}
          ${stopBtnHtml}
        </div>
      </div>
    </article>
  `;
}

export function renderSessionsSection(state, nowMs) {
  if (!state.initialLoaded && !state.swarm && !state.sessionPool) {
    return `<div class="empty-state">
      <h3>Connecting to Gemini Swarm…</h3>
      <p>Reading project session pool and persistent worktree slots.</p>
    </div>`;
  }

  const pool = state.sessionPool;
  const repoDir = pool?.repo_dir || state.swarm?.repo_dir || "";

  if (!repoDir) {
    return `<div class="empty-state">
      <h3>No Project Repository Selected</h3>
      <p>Select or create a Swarm session above to inspect and manage its persistent Gemini conversation &amp; worktree slot pool.</p>
    </div>`;
  }

  const slots = Array.isArray(pool?.slots) ? pool.slots : [];
  const busyCount = slots.filter((s) => s.status === "busy").length;
  const idleCount = Math.max(0, slots.length - busyCount);
  const repoBase = pathBasename(repoDir);
  const maxTasks = state.swarm?.max_session_tasks ?? 6;
  const ttlHours = state.swarm?.session_ttl_hours ?? 24;
  const busy = Boolean(state.runningAction);

  const pruneConfirmKey = "sessions-prune-expired";
  let pruneControl = "";
  if (isConfirming(state, pruneConfirmKey)) {
    pruneControl = `<span class="inline-confirm-group">
      <button type="button" class="btn btn-sm btn-danger-solid" data-action="confirm-prune-sessions" ${
        busy ? "disabled" : ""
      }>
        ${state.runningAction === "sessions:prune" ? "Pruning…" : `Confirm Prune (>${ttlHours}h)?`}
      </button>
      <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
    </span>`;
  } else {
    pruneControl = `<button type="button" class="btn btn-sm" data-action="ask-confirm" data-confirm-key="${pruneConfirmKey}" ${
      busy || slots.length === 0 ? "disabled" : ""
    } title="Prune idle session slots older than ${ttlHours}h and delete their expired worktree directories">
      ${state.runningAction === "sessions:prune" ? `<span class="spin">${icons.refresh(12)}</span>` : icons.trash(12)}
      <span>Prune Expired</span>
    </button>`;
  }

  const syncBtn = `<button type="button" class="btn btn-sm" data-action="refresh-sessions-pool" ${
    busy ? "disabled" : ""
  } title="Sync project session pool from disk">
    ${state.runningAction === "sessions:list" ? `<span class="spin">${icons.refresh(12)}</span>` : icons.refresh(12)}
    <span>Sync Pool</span>
  </button>`;

  const toolbarHtml = `<div class="sessions-toolbar">
    <div class="sessions-toolbar-meta">
      <button type="button" class="meta-pill meta-pill-clickable" data-action="copy-text" data-copy-value="${escapeHtml(
        repoDir
      )}" title="${escapeHtml(repoDir)} (click to copy repo path)">
        ${icons.folder(12)}<strong>${escapeHtml(repoBase)}</strong>
      </button>
      <span class="meta-pill" title="Total persistent session pool slots for this repository">
        ${icons.layers(12)}<strong>${slots.length}</strong><span>slot${slots.length === 1 ? "" : "s"}</span>
        <span>·</span>
        <span class="slot-count-idle">${idleCount} idle</span>
        <span>·</span>
        <span class="slot-count-busy">${busyCount} busy</span>
      </span>
      <span class="meta-pill" title="Chats rotate automatically after ${maxTasks} tasks or ${ttlHours}h of inactivity">
        ${icons.clock(12)}<span>Cap: ${escapeHtml(`${maxTasks} tasks / ${ttlHours}h TTL`)}</span>
      </span>
      ${
        pool?.updated_at
          ? `<span class="sessions-updated-ts" title="Pool updated at ${escapeHtml(pool.updated_at)}">Updated ${escapeHtml(
              formatRelativeTime(pool.updated_at, nowMs)
            )}</span>`
          : ""
      }
    </div>
    <div class="sessions-toolbar-actions">
      ${syncBtn}
      ${pruneControl}
    </div>
  </div>`;

  if (slots.length === 0) {
    return `<div class="sessions-container">
      ${toolbarHtml}
      <div class="empty-state">
        <h3>No Persistent Session Slots Yet</h3>
        <p>Session pool slots for <strong>${escapeHtml(
          repoBase
        )}</strong> populate automatically as Swarm workers run with <code>session_policy: "auto"</code>, preserving warm Gemini chats and <code>node_modules</code> worktree caches across waves.</p>
      </div>
    </div>`;
  }

  const cardsHtml = slots
    .map((slot) => renderSessionSlotCard(slot, { state, repoDir, maxTasks, nowMs }))
    .join("");

  return `<div class="sessions-container" data-scroll-key="sessions-list">
    ${toolbarHtml}
    <div class="sessions-grid">${cardsHtml}</div>
  </div>`;
}

function renderSessionSlotCard(slot, { state, repoDir, maxTasks, nowMs }) {
  const slotId = String(slot.slot || "slot");
  const isBusy = slot.status === "busy";
  const runningAny = Boolean(state.runningAction);
  const disableMutations = isBusy || runningAny || !repoDir;

  // Status badge: Idle vs Busy (swarm/worker)
  let statusBadgeHtml = "";
  if (isBusy) {
    const busyRef = [slot.busy_swarm_id, slot.busy_worker_name].filter(Boolean).join("/");
    const busyLabel = busyRef ? `Busy (${busyRef})` : "Busy";
    statusBadgeHtml = `<span class="status-badge tone-running" title="${escapeHtml(
      busyRef ? `Actively bound to ${busyRef}` : "Slot is currently in use by an active worker"
    )}"><span class="status-dot pulse"></span>${escapeHtml(busyLabel)}</span>`;
  } else {
    const idleTone = slot.conversation_id ? "tone-success" : "tone-neutral";
    statusBadgeHtml = `<span class="status-badge ${idleTone}" title="${
      slot.conversation_id ? "Warm idle slot ready for immediate reuse" : "Idle slot (no bound conversation)"
    }"><span class="status-dot"></span>Idle</span>`;
  }

  // Bound Gemini conversation row
  let convHtml = "";
  if (slot.conversation_id) {
    const title = slot.conversation_title || "Bound Gemini Conversation";
    convHtml = `<div class="slot-conv-row">
      <div class="slot-conv-info" title="${escapeHtml(`${title} (${slot.conversation_id})`)}">
        <span class="slot-conv-title">${icons.board(12)}<span>${escapeHtml(title)}</span></span>
        <button type="button" class="slot-id-pill meta-mono" data-action="copy-text" data-copy-value="${escapeHtml(
          slot.conversation_id
        )}" title="Copy conversation ID: ${escapeHtml(slot.conversation_id)}">${escapeHtml(
          slot.conversation_id
        )}</button>
      </div>
      <button type="button" class="btn btn-sm" data-action="open-gemini" data-conversation-id="${escapeHtml(
        slot.conversation_id
      )}" data-worker="${escapeHtml(slot.conversation_title || `slot '${slotId}'`)}" title="Open bound conversation in macOS Gemini App">
        ${icons.external(12)}<span>Open in Gemini</span>
      </button>
    </div>`;
  } else {
    convHtml = `<div class="slot-conv-row slot-conv-unbound">
      <span class="slot-unbound-label">${icons.sparkle(12)}<span>Unbound — next run opens fresh chat</span></span>
    </div>`;
  }

  // Persistent worktree path chip + disk cache indicator
  let pathChipHtml = "";
  if (slot.workspace_dir) {
    pathChipHtml = `<button type="button" class="slot-path-chip meta-mono" data-action="copy-text" data-copy-value="${escapeHtml(
      slot.workspace_dir
    )}" title="Click to copy persistent worktree path: ${escapeHtml(slot.workspace_dir)}">
      ${icons.folder(12)}
      <span class="slot-path-text">${escapeHtml(slot.workspace_dir)}</span>
      ${icons.copy(11)}
    </button>`;
  } else {
    const fallbackLabel =
      slot.workspace_mode === "inherit" ? "Shared repo directory (inherit)" : "Worktree path pending first run";
    pathChipHtml = `<span class="slot-path-muted meta-mono">${icons.folder(12)}<span>${escapeHtml(
      fallbackLabel
    )}</span></span>`;
  }

  const diskBadgeHtml = slot.worktree_exists
    ? `<span class="wc-tag tag-approved" title="Persistent worktree directory exists on disk (build & node_modules caches preserved)">${icons.hardDrive(
        11
      )}<span>Cached on disk</span></span>`
    : `<span class="wc-tag" title="Persistent worktree directory is not currently present on disk">${icons.hardDrive(
        11
      )}<span>Not created</span></span>`;

  // Task usage mini-bar + last used + model pill
  const taskCount = Math.max(0, Number(slot.task_count) || 0);
  const cap = Math.max(1, Number(maxTasks) || 6);
  const usagePct = Math.min(100, Math.round((taskCount / cap) * 100));
  const barToneCls = taskCount >= cap ? "usage-fill-warn" : taskCount > 0 ? "usage-fill-info" : "";
  const lastUsedRel = slot.last_used_at ? formatRelativeTime(slot.last_used_at, nowMs) : "never";

  // 2-click inline-confirmed actions: Reset Chat & Delete Slot
  const resetConfirmKey = `slot-reset-chat:${slotId}`;
  const deleteConfirmKey = `slot-delete:${slotId}`;

  let resetBtnHtml = "";
  if (isConfirming(state, resetConfirmKey)) {
    resetBtnHtml = `<span class="inline-confirm-group">
      <button type="button" class="btn btn-sm btn-primary" data-action="confirm-reset-slot" data-slot="${escapeHtml(
        slotId
      )}" data-delete-worktree="false" ${disableMutations ? "disabled" : ""}>
        ${state.runningAction === `reset_slot:${slotId}` ? "Resetting…" : "Confirm Reset?"}
      </button>
      <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
    </span>`;
  } else {
    resetBtnHtml = `<button type="button" class="btn btn-sm" data-action="ask-confirm" data-confirm-key="${escapeHtml(
      resetConfirmKey
    )}" ${disableMutations ? "disabled" : ""} title="${
      isBusy
        ? "Slot is currently busy"
        : "Clear bound Gemini conversation so next task opens a fresh chat (preserves persistent worktree & node_modules cache)"
    }">
      ${icons.rotate(12)}<span>Reset Chat</span>
    </button>`;
  }

  let deleteBtnHtml = "";
  if (isConfirming(state, deleteConfirmKey)) {
    deleteBtnHtml = `<span class="inline-confirm-group">
      <button type="button" class="btn btn-sm btn-danger-solid" data-action="confirm-reset-slot" data-slot="${escapeHtml(
        slotId
      )}" data-delete-worktree="true" ${disableMutations ? "disabled" : ""}>
        ${state.runningAction === `delete_slot:${slotId}` ? "Deleting…" : "Confirm Delete?"}
      </button>
      <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
    </span>`;
  } else {
    deleteBtnHtml = `<button type="button" class="btn btn-sm btn-danger" data-action="ask-confirm" data-confirm-key="${escapeHtml(
      deleteConfirmKey
    )}" ${disableMutations ? "disabled" : ""} title="${
      isBusy
        ? "Slot is currently busy"
        : "Clear bound conversation AND delete persistent worktree directory from disk"
    }">
      ${icons.trash(12)}<span>Delete Slot</span>
    </button>`;
  }

  const canInspectBusyWorker =
    isBusy &&
    slot.busy_worker_name &&
    state.swarm &&
    (!slot.busy_swarm_id || slot.busy_swarm_id === state.swarm.swarm_id) &&
    (state.swarm.workers || []).some((w) => w.name === slot.busy_worker_name);

  const inspectBusyBtn = canInspectBusyWorker
    ? `<button type="button" class="btn btn-sm" data-action="inspect-worker" data-worker="${escapeHtml(
        slot.busy_worker_name
      )}" title="Inspect active worker '${escapeHtml(slot.busy_worker_name)}'">
        ${icons.inspect(12)}<span>Inspect Worker</span>
      </button>`
    : "";

  return `<article class="session-slot-card ${isBusy ? "slot-card-busy" : ""}">
    <div class="slot-card-top">
      <div class="wc-title-group">
        <span class="wc-name" title="Slot '${escapeHtml(slotId)}'">${escapeHtml(slotId)}</span>
        ${renderRoleBadge(slot.role)}
      </div>
      ${statusBadgeHtml}
    </div>

    ${convHtml}

    <div class="slot-worktree-row">
      ${pathChipHtml}
      ${diskBadgeHtml}
    </div>

    <div class="slot-usage-row">
      <div class="slot-usage-meter" title="Warm session turns used (${taskCount} of ${cap} before automatic chat rotation)">
        <div class="slot-usage-track">
          <div class="slot-usage-fill ${barToneCls}" style="width:${usagePct}%"></div>
        </div>
        <span class="slot-usage-label meta-mono">${taskCount} / ${cap} tasks</span>
      </div>
      <div class="slot-meta-pills">
        <span class="wc-tag" title="Bound Gemini model">${icons.cpu(11)}<span>${escapeHtml(
          slot.model || state.swarm?.default_model || "Carbon 高"
        )}</span></span>
        <span class="slot-last-used" title="Last used: ${escapeHtml(slot.last_used_at || "never")}">
          ${icons.clock(11)}<span>${escapeHtml(lastUsedRel)}</span>
        </span>
      </div>
    </div>

    <div class="slot-card-footer">
      <div class="slot-card-actions">
        ${inspectBusyBtn}
        ${resetBtnHtml}
        ${deleteBtnHtml}
      </div>
    </div>
  </article>`;
}

export function renderBoardSection(boardEl, state, nowMs) {
  if (!boardEl) return;
  if (!state.swarm) {
    patchRegion(
      boardEl,
      `<div class="empty-state"><h3>No Swarm Selected</h3><p>Select a swarm session above to view its shared board timeline.</p></div>`
    );
    return;
  }

  // Ensure persistent sub-containers inside board-section so focused <select> menus never snap shut
  let toolbarEl = boardEl.querySelector("#board-toolbar-slot");
  let listEl = boardEl.querySelector("#board-list-slot");
  if (!toolbarEl || !listEl) {
    boardEl.innerHTML = `<div id="board-toolbar-slot"></div><div id="board-list-slot" data-scroll-key="board-list"></div>`;
    boardEl.__lastHtml = undefined;
    toolbarEl = boardEl.querySelector("#board-toolbar-slot");
    listEl = boardEl.querySelector("#board-list-slot");
  }

  const entries = state.swarm.board || [];
  const workersSet = new Set(["coordinator"]);
  for (const w of state.swarm.workers || []) {
    if (w.name) workersSet.add(w.name);
  }
  const kindsSet = new Set([
    "created",
    "brief",
    "dispatched",
    "auto_approved",
    "needs_approval",
    "done",
    "send",
    "merged",
    "merge_conflict",
    "session_rotated",
    "retry",
    "stalled",
    "error",
    "killed",
  ]);
  for (const e of entries) {
    if (e.from && e.from !== "all") workersSet.add(e.from);
    if (e.to && e.to !== "all") workersSet.add(e.to);
    if (e.kind) kindsSet.add(e.kind);
  }

  const activeInsideToolbar = toolbarEl.contains(document.activeElement);
  if (!activeInsideToolbar) {
    const workerOptions = [
      `<option value="all"${state.boardWorkerFilter === "all" ? " selected" : ""}>All participants</option>`,
      ...[...workersSet].map(
        (name) =>
          `<option value="${escapeHtml(name)}"${
            state.boardWorkerFilter === name ? " selected" : ""
          }>${escapeHtml(name)}</option>`
      ),
    ].join("");

    const kindOptions = [
      `<option value="all"${state.boardKindFilter === "all" ? " selected" : ""}>All event kinds</option>`,
      ...[...kindsSet].map(
        (k) =>
          `<option value="${escapeHtml(k)}"${
            state.boardKindFilter === k ? " selected" : ""
          }>${escapeHtml(k)}</option>`
      ),
    ].join("");

    patchRegion(
      toolbarEl,
      `<div class="board-toolbar">
        <div class="board-filters">
          <select class="compact-select" data-action="board-worker-filter" aria-label="Filter board by worker">
            ${workerOptions}
          </select>
          <select class="compact-select" data-action="board-kind-filter" aria-label="Filter board by kind">
            ${kindOptions}
          </select>
          ${
            state.boardWorkerFilter !== "all" || state.boardKindFilter !== "all"
              ? `<button type="button" class="btn btn-sm" data-action="reset-board-filters">Clear Filters</button>`
              : ""
          }
        </div>
        <button type="button" class="btn btn-sm" data-action="toggle-board-sort" title="Toggle chronological order">
          ${icons.clock(12)}<span>${state.boardSort === "newest" ? "Newest First" : "Oldest First"}</span>
        </button>
      </div>`
    );
  }

  const filtered = entries.filter((e) => {
    if (
      state.boardWorkerFilter !== "all" &&
      e.from !== state.boardWorkerFilter &&
      e.to !== state.boardWorkerFilter
    ) {
      return false;
    }
    if (state.boardKindFilter !== "all" && e.kind !== state.boardKindFilter) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    patchRegion(
      listEl,
      `<div class="empty-state">
        <h3>No Matching Board Events</h3>
        <p>${entries.length === 0 ? "No events recorded in board.jsonl yet." : "Try clearing the participant or event kind filter."}</p>
      </div>`
    );
    return;
  }

  const ordered = [...filtered].sort((a, b) =>
    state.boardSort === "newest" ? (b.seq || 0) - (a.seq || 0) : (a.seq || 0) - (b.seq || 0)
  );

  const swarmWorkerNames = new Set((state.swarm.workers || []).map((w) => w.name));

  const renderParticipant = (name) => {
    if (swarmWorkerNames.has(name)) {
      return `<button type="button" class="board-participant-btn" data-action="inspect-worker" data-worker="${escapeHtml(
        name
      )}" title="Inspect worker ${escapeHtml(name)}">${escapeHtml(name)}</button>`;
    }
    return `<span>${escapeHtml(name || "—")}</span>`;
  };

  const rowsHtml = ordered
    .map((e) => {
      const tone = BOARD_KIND_TONE[e.kind] || "neutral";
      const rel = formatRelativeTime(e.timestamp, nowMs);
      return `<div class="board-item">
        <div class="board-item-hdr">
          <span class="board-seq">#${escapeHtml(e.seq)}</span>
          <span class="board-kind-badge tone-${escapeHtml(tone)}">${escapeHtml(e.kind || "note")}</span>
          <span class="board-route">${renderParticipant(e.from)} <span>→</span> ${renderParticipant(e.to)}</span>
          <span class="board-ts" title="${escapeHtml(e.timestamp || "")}">${escapeHtml(rel)}</span>
        </div>
        <div class="board-text">${escapeHtml(e.text || "")}</div>
      </div>`;
    })
    .join("");

  patchRegion(listEl, `<div class="board-timeline">${rowsHtml}</div>`);
}

export function renderInspector(els, state, nowMs) {
  const swarm = state.swarm;
  const workerName = state.inspectedWorkerName;
  const summaryWorker =
    swarm && workerName ? (swarm.workers || []).find((w) => w.name === workerName) : null;

  const isOpen = Boolean(swarm && summaryWorker);
  els.appRoot.setAttribute("data-inspector-open", isOpen ? "true" : "false");
  els.inspectorPane.setAttribute("aria-hidden", isOpen ? "false" : "true");

  if (!isOpen) return;

  const wKey = workerKey(swarm.swarm_id, summaryWorker.name);
  const detailWorker = state.workerDetailsByKey[wKey] || null;
  const worker = detailWorker ? { ...summaryWorker, ...detailWorker } : summaryWorker;
  const isLoadingDetail = state.loadingDetailKey === wKey;
  const detailErr = state.detailErrorByKey[wKey] || null;
  const conflict = state.mergeConflictsByKey[wKey] || null;

  // 1. Inspector Header
  const branchText =
    worker.workspace_mode === "worktree"
      ? worker.branch || "worktree (pending)"
      : "inherit (repo root)";

  const sessionMetaParts = [];
  if (worker.slot) {
    sessionMetaParts.push(
      `<span class="wc-tag tag-persistent meta-mono" title="Assigned session pool slot '${escapeHtml(
        worker.slot
      )}'${worker.session_policy ? ` (policy: ${escapeHtml(worker.session_policy)})` : ""}">${icons.layers(
        11
      )}<span>Slot: ${escapeHtml(worker.slot)}</span></span>`
    );
  }
  const detailedOriginBadge = renderSessionOriginBadge(worker, { detailed: true });
  if (detailedOriginBadge) {
    sessionMetaParts.push(detailedOriginBadge);
  }
  if (worker.slot_persistent === true) {
    sessionMetaParts.push(
      `<span class="wc-tag tag-approved" title="Persistent worktree directory & disk caches are preserved across waves">${icons.hardDrive(
        11
      )}<span>Persistent worktree</span></span>`
    );
  } else if (worker.slot_persistent === false && worker.slot) {
    sessionMetaParts.push(
      `<span class="wc-tag" title="Ephemeral worktree (cleaned up after merge/kill)"><span>Ephemeral worktree</span></span>`
    );
  }

  patchRegion(
    els.inspectorHeader,
    `<div class="insp-hdr-top">
      <div class="insp-title-wrap">
        <span class="insp-name" title="${escapeHtml(worker.name)}">${escapeHtml(worker.name)}</span>
        ${renderRoleBadge(worker.role)}
        ${renderStatusBadge(worker.status)}
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <button type="button" class="btn btn-sm btn-icon" data-action="refresh-worker-detail" title="Refresh worker detail & live git diff">
          ${isLoadingDetail ? `<span class="spin">${icons.refresh()}</span>` : icons.refresh()}
        </button>
        <button type="button" class="btn btn-sm btn-icon" data-action="close-inspector" title="Close Inspector (Esc)" aria-label="Close Inspector">
          ${icons.close()}
        </button>
      </div>
    </div>
    <div class="insp-meta-strip">
      <span>${icons.cpu(11)} ${escapeHtml(worker.model || "Carbon 高")}</span>
      <span>·</span>
      <span class="meta-mono" title="${escapeHtml(worker.workspace_dir || swarm.repo_dir)}">${icons.branch(
        11
      )} ${escapeHtml(branchText)}</span>
      ${
        worker.retries > 0
          ? `<span>·</span><span>Retries: ${worker.retries}</span>`
          : ""
      }
    </div>
    ${
      sessionMetaParts.length > 0
        ? `<div class="insp-session-strip">${sessionMetaParts.join("")}</div>`
        : ""
    }`
  );

  // Compute combined file count for tab badge
  const liveGit = worker.live_git || null;
  const changedFiles = liveGit?.changed_files || worker.git_summary_brief?.changed_files || [];
  const touchedFiles = worker.touched_files || [];
  const allFileRefs = collectUniqueFiles(changedFiles, touchedFiles, worker.workspace_dir, swarm.repo_dir);

  // 2. Inspector Sub-tabs
  patchRegion(
    els.inspectorSubtabs,
    `<button type="button" role="tab" aria-selected="${state.inspectorTab === "output"}" class="subtab-btn ${
      state.inspectorTab === "output" ? "active" : ""
    }" data-action="set-inspector-tab" data-tab="output">
      ${icons.terminal(13)}<span>Output &amp; Brief</span>
    </button>
    <button type="button" role="tab" aria-selected="${state.inspectorTab === "diff"}" class="subtab-btn ${
      state.inspectorTab === "diff" ? "active" : ""
    }" data-action="set-inspector-tab" data-tab="diff">
      ${icons.fileCode(13)}<span>Files &amp; Diff</span>
      <span class="tab-count">${allFileRefs.length}</span>
    </button>`
  );

  // 3. Inspector Body
  if (state.inspectorTab === "output") {
    patchRegion(
      els.inspectorBody,
      renderInspectorOutputTab({
        swarm,
        worker,
        wKey,
        state,
        conflict,
        detailErr,
        isLoadingDetail,
        hasFullDetail: Boolean(detailWorker),
        nowMs,
      })
    );
  } else {
    patchRegion(
      els.inspectorBody,
      renderInspectorDiffTab({
        swarm,
        worker,
        state,
        conflict,
        allFileRefs,
        liveGit,
        detailErr,
        isLoadingDetail,
      })
    );
  }

  // 4. Persistent Follow-up Form sync (NEVER wipe active draft!)
  syncFollowupForm(els, state, swarm, worker, wKey);

  // 5. Inspector Footer Action Buttons + Coordinator Quick Actions
  patchRegion(els.inspectorFooterActions, renderInspectorFooterActions(state, swarm, worker, conflict));
}

function collectUniqueFiles(changedFiles, touchedFiles, workerWorkspaceDir, swarmRepoDir) {
  const map = new Map();
  for (const rel of changedFiles || []) {
    if (!rel) continue;
    const absPath = resolveWorkspaceFilePath(rel, workerWorkspaceDir, swarmRepoDir);
    const key = absPath || rel;
    map.set(key, { label: rel, absPath, source: "git" });
  }
  for (const tf of touchedFiles || []) {
    if (!tf) continue;
    const label = tf.path || tf.name;
    if (!label) continue;
    const absPath = resolveWorkspaceFilePath(tf, workerWorkspaceDir, swarmRepoDir);
    const key = absPath || label;
    if (!map.has(key)) {
      map.set(key, { label, absPath, source: "touched" });
    }
  }
  return [...map.values()];
}

function renderConflictPanel(conflict, worker, swarm, canSendMessage) {
  if (!conflict) return "";
  const files = conflict.conflicted_files || [];
  const chips = files
    .map((f) => {
      const abs = resolveWorkspaceFilePath(
        f,
        conflict.workspace_dir || worker.workspace_dir,
        swarm.repo_dir
      );
      return `<button type="button" class="file-chip chip-conflict" data-action="open-file" data-file-path="${escapeHtml(
        abs || ""
      )}" data-file-label="${escapeHtml(f)}" title="Open ${escapeHtml(abs || f)} in side pane">
        ${icons.alert(12)}<span class="file-chip-path">${escapeHtml(f)}</span>
      </button>`;
    })
    .join("");

  return `<div class="conflict-panel">
    <div class="conflict-title">
      <span>${icons.alert(14)} Merge Conflict Aborted Safely</span>
      <button type="button" class="btn btn-sm" data-action="dismiss-conflict" data-worker="${escapeHtml(
        worker.name
      )}">Dismiss</button>
    </div>
    <div style="font-size:12px;">${escapeHtml(
      conflict.message || "Merge conflict detected; main branch was left clean and worker worktree was preserved."
    )}</div>
    ${
      files.length > 0
        ? `<div style="font-size:11.5px;font-weight:600;">Conflicted files (${files.length}):</div>
           <div class="file-chips-wrap">${chips}</div>`
        : ""
    }
    ${
      conflict.details
        ? `<pre class="diff-stat-box" style="max-height:110px;overflow-y:auto;">${escapeHtml(conflict.details)}</pre>`
        : ""
    }
    ${
      canSendMessage
        ? `<div>
            <button type="button" class="btn btn-sm btn-primary" data-action="coordinator-resolve-conflict" data-worker="${escapeHtml(
              worker.name
            )}">
              ${icons.sparkle(12)}<span>Ask Coordinator to Resolve &amp; Merge</span>
            </button>
          </div>`
        : ""
    }
  </div>`;
}

function renderInspectorOutputTab({
  swarm,
  worker,
  wKey,
  state,
  conflict,
  detailErr,
  isLoadingDetail,
  hasFullDetail,
  nowMs,
}) {
  const parts = [];

  if (conflict) {
    parts.push(renderConflictPanel(conflict, worker, swarm, state.canSendMessage));
  }

  if (detailErr) {
    parts.push(
      `<div class="wc-banner banner-warning">${icons.alert()}<span>Detail fetch note: ${escapeHtml(
        detailErr
      )}</span></div>`
    );
  }

  if (worker.pending_prompt || (worker.pending_actions && worker.pending_actions.length > 0)) {
    const actionsList = (worker.pending_actions || [])
      .map((a) => (a?.label ? `<code>${escapeHtml(a.label)}</code>` : ""))
      .filter(Boolean)
      .join(" ");
    parts.push(
      `<div class="wc-banner banner-warning">
        ${icons.alert()}
        <div>
          <strong>Pending Approval in Gemini App</strong><br />
          ${escapeHtml(worker.pending_prompt || "Worker is waiting on an action confirmation card.")}
          ${actionsList ? `<div style="margin-top:4px;">Actions: ${actionsList}</div>` : ""}
        </div>
      </div>`
    );
  }

  if (worker.error) {
    parts.push(
      `<div class="wc-banner banner-danger">${icons.alert()}<span><strong>Error:</strong> ${escapeHtml(
        worker.error
      )}</span></div>`
    );
  }

  // Progress steps
  const steps = worker.last_progress_steps || [];
  if (steps.length > 0) {
    const items = steps
      .map(
        (s, idx) =>
          `<li class="step-item ${idx === steps.length - 1 ? "latest" : ""}">
            <span class="step-idx">${idx + 1}.</span>
            <span>${escapeHtml(s)}</span>
          </li>`
      )
      .join("");
    parts.push(`
      <div class="insp-section">
        <div class="insp-sec-hdr">
          <span>Progress Steps (${steps.length})</span>
          ${
            worker.last_progress_at
              ? `<span style="font-weight:400;color:var(--color-text-tertiary);">${escapeHtml(
                  formatRelativeTime(worker.last_progress_at, nowMs)
                )}</span>`
              : ""
          }
        </div>
        <div class="insp-sec-body"><ol class="steps-list">${items}</ol></div>
      </div>
    `);
  }

  // Auto-approved actions audit log
  const approved = worker.auto_approved_actions || [];
  if (approved.length > 0) {
    const rows = approved
      .map(
        (a) =>
          `<li class="step-item">
            <span style="color:var(--color-text-success);">${icons.check(12)}</span>
            <span><strong>${escapeHtml(a.label || "Approved")}</strong>${
              a.timestamp ? ` <span style="color:var(--color-text-tertiary);">(${escapeHtml(formatRelativeTime(a.timestamp, nowMs))})</span>` : ""
            }</span>
          </li>`
      )
      .join("");
    parts.push(`
      <div class="insp-section">
        <div class="insp-sec-hdr">
          <span>Auto-Approved Actions Audit (${approved.length})</span>
        </div>
        <div class="insp-sec-body"><ul class="steps-list">${rows}</ul></div>
      </div>
    `);
  }

  // Collapsible Task Brief
  const fullBrief = worker.brief ?? worker.brief_preview ?? "";
  const hasResponse = Boolean((worker.latest_response || worker.latest_response_preview || "").trim());
  const briefExpanded =
    state.briefExpandedByKey[wKey] !== undefined ? state.briefExpandedByKey[wKey] : !hasResponse;
  const briefChars = worker.brief ? worker.brief.length : worker.brief_length || fullBrief.length;

  parts.push(`
    <div class="insp-section">
      <div class="insp-sec-hdr insp-sec-hdr-clickable" data-action="toggle-brief" data-worker="${escapeHtml(
        worker.name
      )}">
        <span style="display:inline-flex;align-items:center;gap:5px;">
          ${briefExpanded ? icons.chevronDown() : icons.chevronRight()}
          <span>Task Brief</span>
          <span style="font-weight:400;color:var(--color-text-tertiary);">(${briefChars.toLocaleString()} chars)</span>
        </span>
        <button type="button" class="btn btn-sm" data-action="copy-worker-brief" data-worker="${escapeHtml(
          worker.name
        )}" title="Copy brief text">
          ${icons.copy(11)}<span>Copy</span>
        </button>
      </div>
      ${
        briefExpanded
          ? `<div class="insp-sec-body"><pre class="brief-pre" data-scroll-key="brief-${escapeHtml(
              worker.name
            )}">${escapeHtml(fullBrief || "No brief available.")}</pre></div>`
          : ""
      }
    </div>
  `);

  // Latest Response (Safe Markdown)
  const responseText = worker.latest_response ?? worker.latest_response_preview ?? "";
  const responseLen = worker.latest_response
    ? worker.latest_response.length
    : worker.latest_response_length || responseText.length;

  parts.push(`
    <div class="insp-section">
      <div class="insp-sec-hdr">
        <span>
          Latest Response
          ${
            responseLen > 0
              ? `<span style="font-weight:400;color:var(--color-text-tertiary);">(${responseLen.toLocaleString()} chars${
                  !hasFullDetail && isLoadingDetail ? " · loading full…" : ""
                })</span>`
              : ""
          }
        </span>
        ${
          responseText
            ? `<button type="button" class="btn btn-sm" data-action="copy-worker-response" data-worker="${escapeHtml(
                worker.name
              )}" title="Copy Markdown response">${icons.copy(11)}<span>Copy</span></button>`
            : ""
        }
      </div>
      <div class="insp-sec-body">
        ${renderSafeMarkdown(responseText)}
      </div>
    </div>
  `);

  return parts.join("");
}

function renderInspectorDiffTab({
  swarm,
  worker,
  state,
  conflict,
  allFileRefs,
  liveGit,
  detailErr,
  isLoadingDetail,
}) {
  const parts = [];

  if (conflict) {
    parts.push(renderConflictPanel(conflict, worker, swarm, state.canSendMessage));
  }

  if (detailErr) {
    parts.push(
      `<div class="wc-banner banner-warning">${icons.alert()}<span>${escapeHtml(detailErr)}</span></div>`
    );
  }

  // Git metadata summary bar
  const gitSource = liveGit?.source || (worker.status === "merged" ? "merge_commit" : "worktree");
  const commitsAhead = liveGit?.commits_ahead ?? worker.git_summary_brief?.commits_ahead ?? 0;
  const diffStat = liveGit?.diff_stat || worker.git_summary_brief?.diff_stat || "";

  parts.push(`
    <div class="insp-section">
      <div class="insp-sec-hdr">
        <span>Workspace &amp; Touched Files (${allFileRefs.length})</span>
        <span style="font-weight:400;color:var(--color-text-tertiary);" class="meta-mono">
          source:${escapeHtml(gitSource)}${commitsAhead ? ` · +${commitsAhead} commit${commitsAhead === 1 ? "" : "s"}` : ""}
        </span>
      </div>
      <div class="insp-sec-body" style="display:flex;flex-direction:column;gap:8px;">
        ${
          allFileRefs.length > 0
            ? `<div class="file-chips-wrap">
                ${allFileRefs
                  .map(
                    (f) =>
                      `<button type="button" class="file-chip" data-action="open-file" data-file-path="${escapeHtml(
                        f.absPath || ""
                      )}" data-file-label="${escapeHtml(f.label)}" title="Open ${escapeHtml(
                        f.absPath || f.label
                      )} in Antigravity side pane">
                        ${f.source === "git" ? icons.fileCode(12) : icons.file(12)}
                        <span class="file-chip-path">${escapeHtml(f.label)}</span>
                      </button>`
                  )
                  .join("")}
              </div>`
            : `<div class="empty-inline">No touched or modified files detected yet.</div>`
        }
        ${diffStat ? `<pre class="diff-stat-box">${escapeHtml(diffStat)}</pre>` : ""}
      </div>
    </div>
  `);

  // Unified Git Diff Viewer
  const diffText = liveGit?.diff || "";
  parts.push(`
    <div class="insp-section">
      <div class="insp-sec-hdr">
        <span>Unified Git Diff ${isLoadingDetail && !liveGit ? "(loading…)" : ""}</span>
        <div style="display:flex;align-items:center;gap:5px;">
          <button type="button" class="btn btn-sm ${
            state.diffWrap ? "btn-primary" : ""
          }" data-action="toggle-diff-wrap" title="Toggle line wrapping">
            ${icons.wrap(12)}<span>Wrap</span>
          </button>
          ${
            diffText
              ? `<button type="button" class="btn btn-sm" data-action="copy-worker-diff" data-worker="${escapeHtml(
                  worker.name
                )}" title="Copy unified diff">${icons.copy(11)}<span>Copy</span></button>`
              : ""
          }
        </div>
      </div>
      ${
        liveGit?.diff_truncated
          ? `<div class="wc-banner banner-warning" style="border-radius:0;border-left:none;border-right:none;border-top:none;">
              ${icons.alert(13)}<span>Diff truncated at 60,000 chars for fast rendering. Click any file chip above to inspect the full file in Antigravity.</span>
            </div>`
          : ""
      }
      <div class="diff-scroll-container" data-scroll-key="diff-scroll-${escapeHtml(worker.name)}">
        ${
          isLoadingDetail && !liveGit
            ? `<div class="diff-empty">Loading live git diff from workspace…</div>`
            : renderUnifiedDiff(diffText, { wrap: state.diffWrap })
        }
      </div>
    </div>
  `);

  return parts.join("");
}

function syncFollowupForm(els, state, swarm, worker, wKey) {
  const textarea = els.followupTextarea;
  const sendBtn = els.followupSendBtn;
  const hintEl = els.followupHint;
  if (!textarea || !sendBtn) return;

  const hasConv = Boolean(worker.conversation_id);
  const isSending = state.runningAction === `send:${worker.name}`;
  const busy = Boolean(state.runningAction);

  // Only swap textarea.value when switching to a DIFFERENT worker key so active typing is never disturbed!
  if (textarea.dataset.boundWorkerKey !== wKey) {
    textarea.dataset.boundWorkerKey = wKey;
    textarea.value = state.draftMessagesByKey[wKey] || "";
  }

  textarea.disabled = !hasConv || isSending;
  textarea.placeholder = hasConv
    ? `Send follow-up instructions to ${worker.name}… (⌘/Ctrl+Enter)`
    : `Worker '${worker.name}' does not have an active Gemini conversation yet (${worker.status}).`;

  const draftTrimmed = (state.draftMessagesByKey[wKey] || "").trim();
  sendBtn.disabled = !hasConv || busy || !draftTrimmed;
  sendBtn.innerHTML = isSending
    ? `<span class="spin">${icons.refresh(13)}</span><span>Sending…</span>`
    : `${icons.send(13)}<span>Send</span>`;

  const hintMsg = !hasConv
    ? "Dispatch / poll until a Gemini conversation ID is assigned before sending follow-ups."
    : worker.status === "merged" || worker.status === "killed"
    ? "Note: worker was already finalized; sending a message will resume its Gemini conversation."
    : "";
  patchRegion(hintEl, escapeHtml(hintMsg));
}

function renderInspectorFooterActions(state, swarm, worker, conflict) {
  const busy = Boolean(state.runningAction);
  const canOpenGemini = Boolean(worker.conversation_id);
  const canMerge =
    worker.workspace_mode === "worktree" &&
    Boolean(worker.branch) &&
    (worker.status === "completed" || Boolean(conflict));
  const canKill = worker.status !== "merged" && worker.status !== "killed";
  const isWorkerActivelyRunning =
    worker.status === "running" || worker.status === "needs_approval";
  const canShowResetSlot = Boolean(worker.slot && swarm?.repo_dir && !isWorkerActivelyRunning);
  const poolSlotEntry =
    worker.slot && Array.isArray(state.sessionPool?.slots)
      ? state.sessionPool.slots.find((s) => s.slot === worker.slot)
      : null;
  const isPoolSlotBusy = poolSlotEntry?.status === "busy";

  const mergeConfirmKey = `insp-merge:${worker.name}`;
  const killConfirmKey = `insp-kill:${worker.name}`;
  const resetSlotConfirmKey = `insp-reset-slot:${worker.name}:${worker.slot || ""}`;

  const openBtn = `<button type="button" class="btn btn-sm" data-action="open-gemini" data-conversation-id="${escapeHtml(
    worker.conversation_id || ""
  )}" data-worker="${escapeHtml(worker.name)}" ${
    !canOpenGemini ? "disabled" : ""
  } title="Switch macOS Gemini App window to this worker's conversation">
    ${icons.external(12)}<span>Open in Gemini App</span>
  </button>`;

  let mergeControl = "";
  if (canMerge) {
    if (isConfirming(state, mergeConfirmKey)) {
      mergeControl = `<span class="inline-confirm-group">
        <button type="button" class="btn btn-sm btn-success" data-action="confirm-merge-worker" data-worker="${escapeHtml(
          worker.name
        )}" ${busy ? "disabled" : ""}>
          ${state.runningAction === `merge:${worker.name}` ? "Merging…" : "Confirm Merge?"}
        </button>
        <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
      </span>`;
    } else {
      mergeControl = `<button type="button" class="btn btn-sm btn-success" data-action="ask-confirm" data-confirm-key="${escapeHtml(
        mergeConfirmKey
      )}" ${busy ? "disabled" : ""}>
        ${icons.merge(12)}<span>Merge Worktree</span>
      </button>`;
    }
  }

  let resetSlotControl = "";
  if (canShowResetSlot) {
    const resetDisabled = busy || isPoolSlotBusy;
    if (isConfirming(state, resetSlotConfirmKey)) {
      resetSlotControl = `<span class="inline-confirm-group">
        <button type="button" class="btn btn-sm btn-primary" data-action="confirm-reset-slot" data-slot="${escapeHtml(
          worker.slot
        )}" data-repo-dir="${escapeHtml(swarm.repo_dir)}" data-delete-worktree="false" ${
          resetDisabled ? "disabled" : ""
        }>
          ${state.runningAction === `reset_slot:${worker.slot}` ? "Resetting…" : "Confirm Reset Chat?"}
        </button>
        <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
      </span>`;
    } else {
      resetSlotControl = `<button type="button" class="btn btn-sm" data-action="ask-confirm" data-confirm-key="${escapeHtml(
        resetSlotConfirmKey
      )}" ${resetDisabled ? "disabled" : ""} title="${
        isPoolSlotBusy
          ? `Slot '${escapeHtml(worker.slot)}' is currently busy`
          : `Clear bound conversation on slot '${escapeHtml(
              worker.slot
            )}' so next run opens a fresh chat (preserves persistent worktree cache)`
      }">
        ${icons.rotate(12)}<span>Reset Slot Chat</span>
      </button>`;
    }
  }

  let killControl = "";
  if (canKill) {
    if (isConfirming(state, killConfirmKey)) {
      killControl = `<span class="inline-confirm-group">
        <button type="button" class="btn btn-sm btn-danger-solid" data-action="confirm-kill-worker" data-worker="${escapeHtml(
          worker.name
        )}" ${busy ? "disabled" : ""}>
          ${state.runningAction === `kill:${worker.name}` ? "Stopping…" : "Confirm Kill?"}
        </button>
        <button type="button" class="btn btn-sm" data-action="cancel-confirm">Cancel</button>
      </span>`;
    } else {
      killControl = `<button type="button" class="btn btn-sm btn-danger" data-action="ask-confirm" data-confirm-key="${escapeHtml(
        killConfirmKey
      )}" ${busy ? "disabled" : ""}>
        ${icons.stopOctagon(12)}<span>Kill Worker</span>
      </button>`;
    }
  }

  // Gate Coordinator Quick Actions strictly on Boolean(app.getHostCapabilities()?.message)
  let coordinatorRow = "";
  if (state.canSendMessage) {
    coordinatorRow = `
      <div class="coordinator-row">
        <span class="coordinator-label">${icons.sparkle(12)}<span>Coordinator:</span></span>
        <button type="button" class="btn btn-sm" data-action="coordinator-review-merge" data-worker="${escapeHtml(
          worker.name
        )}" title="Send a message in Antigravity chat asking the Coordinator to review and merge this worker">
          Ask Coordinator to Review &amp; Merge
        </button>
        <button type="button" class="btn btn-sm" data-action="coordinator-fix" data-worker="${escapeHtml(
          worker.name
        )}" title="Send a message in Antigravity chat asking the Coordinator to diagnose or fix issues on this worker">
          Ask Coordinator to Fix
        </button>
      </div>
    `;
  }

  return `
    <div class="footer-btn-row">
      ${openBtn}
      ${mergeControl}
      ${resetSlotControl}
      ${killControl}
    </div>
    ${coordinatorRow}
  `;
}
