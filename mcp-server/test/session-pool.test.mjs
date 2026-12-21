import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  getProjectPoolDir,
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
  sanitizeSlotName,
} from "../session-pool.mjs";
import {
  createSwarmManager,
  DEFAULT_SESSION_POLICY,
  DEFAULT_MAX_SESSION_TASKS,
  DEFAULT_SESSION_TTL_HOURS,
  DEFAULT_PERSISTENT_WORKTREES,
  getWorktreeBaseDir,
} from "../swarm.mjs";

async function makeTempGitRepo(prefix = "anti2gemini-pool-repo-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  await fs.writeFile(path.join(dir, ".gitignore"), "node_modules/\n", "utf8");
  await fs.writeFile(path.join(dir, "README.md"), "# Session Pool Test\n", "utf8");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: dir });
  return dir;
}

async function withIsolatedEnv(fn) {
  const swarmHome = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-pool-home-"));
  const worktreeBase = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-pool-wt-"));
  const prevHome = process.env.ANTI2GEMINI_SWARM_HOME;
  const prevWt = process.env.ANTI2GEMINI_WORKTREE_BASE;
  process.env.ANTI2GEMINI_SWARM_HOME = swarmHome;
  process.env.ANTI2GEMINI_WORKTREE_BASE = worktreeBase;
  try {
    return await fn({ swarmHome, worktreeBase });
  } finally {
    if (prevHome === undefined) delete process.env.ANTI2GEMINI_SWARM_HOME;
    else process.env.ANTI2GEMINI_SWARM_HOME = prevHome;
    if (prevWt === undefined) delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    else process.env.ANTI2GEMINI_WORKTREE_BASE = prevWt;
    await fs.rm(swarmHome, { recursive: true, force: true });
    await fs.rm(worktreeBase, { recursive: true, force: true });
  }
}

test("getProjectKey is deterministic across symlinks and getPersistentSlotWorktreePath lives inside getWorktreeBaseDir", async () => {
  await withIsolatedEnv(async ({ swarmHome, worktreeBase }) => {
    const tmpParent = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-sym-"));
    try {
      const realRepo = path.join(tmpParent, "My_Repo");
      const symlinkRepo = path.join(tmpParent, "alias-link");
      await fs.mkdir(realRepo, { recursive: true });
      await fs.symlink(realRepo, symlinkRepo);

      const key1 = await getProjectKey(realRepo);
      const key2 = await getProjectKey(symlinkRepo);
      assert.equal(key1, key2);
      assert.match(key1, /^my_repo-[0-9a-f]{8}$/);

      assert.equal(getProjectPoolDir(), path.join(swarmHome, "projects"));
      assert.equal(sanitizeSlotName("  Pool Worker #1 "), "pool-worker-1");
      assert.throws(() => sanitizeSlotName("---"), /Invalid slot name/);

      const slotPath = await getPersistentSlotWorktreePath(symlinkRepo, "Alpha_1");
      assert.equal(slotPath, path.join(worktreeBase, "slots", key1, "slot-alpha_1"));
      assert.ok(slotPath.startsWith(getWorktreeBaseDir() + path.sep));
    } finally {
      await fs.rm(tmpParent, { recursive: true, force: true });
    }
  });
});

test("evaluateSlotReuse covers all 8 decision branches accurately", () => {
  const nowMs = Date.parse("2026-12-21T12:00:00.000Z");
  const baseSlot = {
    slot: "alpha",
    role: "author",
    workspace_mode: "worktree",
    workspace_dir: "/tmp/wt/slots/proj/slot-alpha",
    conversation_id: "c_existing_123",
    task_count: 2,
    last_used_at: "2026-12-21T10:00:00.000Z",
    busy: { swarm_id: null, worker_name: null, acquired_at: null },
  };
  const baseOpts = {
    role: "author",
    workspaceMode: "worktree",
    policy: "auto",
    maxSessionTasks: 6,
    sessionTtlHours: 24,
    workspaceExists: true,
    nowMs,
  };

  // 1. policy === "fresh"
  assert.deepEqual(evaluateSlotReuse(baseSlot, { ...baseOpts, policy: "fresh" }), {
    reuse: false,
    reason: "policy_fresh",
  });

  // 2. !slotRecord || !slotRecord.conversation_id
  assert.deepEqual(evaluateSlotReuse(null, baseOpts), {
    reuse: false,
    reason: "no_existing_session",
  });
  assert.deepEqual(evaluateSlotReuse({ ...baseSlot, conversation_id: null }, baseOpts), {
    reuse: false,
    reason: "no_existing_session",
  });

  // 3. slotRecord.busy?.swarm_id
  assert.deepEqual(
    evaluateSlotReuse(
      { ...baseSlot, busy: { swarm_id: "sw-active", worker_name: "alpha", acquired_at: "2026-12-21T11:59:00Z" } },
      baseOpts
    ),
    { reuse: false, reason: "slot_busy" }
  );

  // 4. role or workspace_mode mismatch
  assert.deepEqual(evaluateSlotReuse(baseSlot, { ...baseOpts, role: "reader" }), {
    reuse: false,
    reason: "role_or_mode_mismatch",
  });
  assert.deepEqual(evaluateSlotReuse(baseSlot, { ...baseOpts, workspaceMode: "inherit" }), {
    reuse: false,
    reason: "role_or_mode_mismatch",
  });

  // 5. worktree_missing (worktree mode & workspaceExists === false)
  assert.deepEqual(evaluateSlotReuse(baseSlot, { ...baseOpts, workspaceExists: false }), {
    reuse: false,
    reason: "worktree_missing",
  });

  // 6. task_limit_reached
  assert.deepEqual(evaluateSlotReuse({ ...baseSlot, task_count: 6 }, baseOpts), {
    reuse: false,
    reason: "task_limit_reached",
  });

  // 7. ttl_expired
  assert.deepEqual(
    evaluateSlotReuse({ ...baseSlot, last_used_at: "2026-12-20T11:59:59.000Z" }, baseOpts),
    { reuse: false, reason: "ttl_expired" }
  );

  // 8. eligible (both 'auto' and 'reuse')
  assert.deepEqual(evaluateSlotReuse(baseSlot, baseOpts), {
    reuse: true,
    reason: "eligible",
  });
  assert.deepEqual(evaluateSlotReuse(baseSlot, { ...baseOpts, policy: "reuse" }), {
    reuse: true,
    reason: "eligible",
  });
});

test("reclaimStaleSlotLocks and concurrent mutex locks reclaim dead workers while protecting active ones", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      const pool = await loadProjectPool(repoDir);
      const mkSlot = (slot, swarmId, workerName) => ({
        slot,
        role: "author",
        workspace_mode: "worktree",
        workspace_dir: `/tmp/${slot}`,
        conversation_id: `c_${slot}`,
        conversation_title: slot,
        mounted_folder: `slot-${slot}`,
        model: "Carbon 高",
        task_count: 1,
        created_at: new Date().toISOString(),
        last_used_at: new Date().toISOString(),
        busy: { swarm_id: swarmId, worker_name: workerName, acquired_at: new Date().toISOString() },
      });

      pool.slots = {
        missing_swarm: mkSlot("missing_swarm", "sw-missing", "w1"),
        missing_worker: mkSlot("missing_worker", "sw-live", "ghost"),
        done_worker: mkSlot("done_worker", "sw-live", "done_w"),
        merged_worker: mkSlot("merged_worker", "sw-live", "merged_w"),
        stalled_worker: mkSlot("stalled_worker", "sw-live", "stalled_w"),
        running_worker: mkSlot("running_worker", "sw-live", "run_w"),
        approval_worker: mkSlot("approval_worker", "sw-live", "app_w"),
        queued_worker: mkSlot("queued_worker", "sw-live", "q_w"),
      };
      await saveProjectPool(pool);

      const mockLoadSwarm = async (id) => {
        if (id !== "sw-live") throw new Error("not found");
        return {
          id: "sw-live",
          workers: {
            done_w: { status: "completed" },
            merged_w: { status: "merged" },
            stalled_w: { status: "stalled" },
            run_w: { status: "running" },
            app_w: { status: "needs_approval" },
            q_w: { status: "queued" },
          },
        };
      };

      const res = await reclaimStaleSlotLocks(pool, mockLoadSwarm);
      assert.equal(res.changed, true);
      assert.deepEqual(res.reclaimed.sort(), [
        "done_worker",
        "merged_worker",
        "missing_swarm",
        "missing_worker",
        "stalled_worker",
      ]);
      assert.equal(pool.slots.running_worker.busy.swarm_id, "sw-live");
      assert.equal(pool.slots.approval_worker.busy.swarm_id, "sw-live");
      assert.equal(pool.slots.queued_worker.busy.swarm_id, "sw-live");
      assert.equal(pool.slots.done_worker.busy.swarm_id, null);

      // Parallel acquireSlot + recordSlotDispatch calls under mutex must never corrupt JSON
      await saveProjectPool(pool);
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          acquireSlot(repoDir, `parallel_${idx}`, {
            swarmId: "sw-live",
            workerName: "run_w",
            role: "author",
            workspaceMode: "worktree",
            loadSwarmFn: mockLoadSwarm,
          }).then(() =>
            recordSlotDispatch(repoDir, `parallel_${idx}`, {
              swarmId: "sw-live",
              workerName: "run_w",
              conversationId: `c_par_${idx}`,
              model: "Carbon 高",
              reused: false,
            })
          )
        )
      );

      const reloaded = await loadProjectPool(repoDir);
      for (let idx = 0; idx < 8; idx++) {
        assert.equal(reloaded.slots[`parallel_${idx}`].conversation_id, `c_par_${idx}`);
        assert.equal(reloaded.slots[`parallel_${idx}`].task_count, 1);
      }
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("End-to-end 2-swarm reuse flow: persistent slot worktrees preserve gitignored node_modules, clean untracked junk, sync latest HEAD, and inject Workspace Sync Notice", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      let nextConv = 1;
      const dispatches = [];
      const convStates = new Map();

      const mockRunAx = async (args, { stdinJson } = {}) => {
        const cmd = args[0];
        if (cmd === "dispatch-task") {
          dispatches.push(structuredClone(stdinJson));
          const cid = stdinJson.conversation_id || `c_pool_${nextConv++}`;
          convStates.set(cid, {
            sidebarStatus: "running",
            state: "running",
            response: "Done",
            touchedFiles: [],
          });
          return {
            ok: true,
            state: "running",
            conversation_id: cid,
            conversation_title: `Pool Conv ${cid}`,
            mounted_folder: path.basename(stdinJson.workspace_dir),
            progress_steps: ["Working"],
          };
        }
        if (cmd === "list-conversations") {
          return {
            ok: true,
            conversations: [...convStates.entries()].map(([id, st]) => ({
              id,
              title: `Pool Conv ${id}`,
              status: st.sidebarStatus,
            })),
          };
        }
        if (cmd === "task-status") {
          const cid = args[args.indexOf("--conversation") + 1];
          const st = convStates.get(cid);
          return {
            ok: true,
            state: st.state,
            conversation_id: cid,
            conversation_title: `Pool Conv ${cid}`,
            progress_steps: [],
            latest_response: st.response,
            touched_files: st.touchedFiles,
          };
        }
        if (cmd === "stop") {
          return { ok: true, stopped: true };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      };

      const mgr = createSwarmManager(mockRunAx);

      // Verify defaults on createSwarm
      const sw1 = await mgr.createSwarm({
        title: "Wave 1 Swarm",
        repo_dir: repoDir,
      });
      assert.equal(sw1.default_session_policy, DEFAULT_SESSION_POLICY);
      assert.equal(sw1.max_session_tasks, DEFAULT_MAX_SESSION_TASKS);
      assert.equal(sw1.session_ttl_hours, DEFAULT_SESSION_TTL_HOURS);
      assert.equal(sw1.persistent_worktrees, DEFAULT_PERSISTENT_WORKTREES);

      // Reject external non-Swarm conversation_id on addWorkers
      await assert.rejects(
        () =>
          mgr.addWorkers({
            swarm_id: sw1.swarm_id,
            workers: [{ name: "bad", brief: "nope", conversation_id: "c_external_hack" }],
          }),
        /External conversation_id is not accepted/
      );

      // Dispatch Wave 1 worker on persistent slot 'engine'
      const add1 = await mgr.addWorkers({
        swarm_id: sw1.swarm_id,
        workers: [{ name: "engine", role: "author", brief: "Implement feature1" }],
      });
      const w1 = add1.workers[0];
      assert.equal(w1.slot, "engine");
      assert.equal(w1.slot_persistent, true);
      assert.equal(w1.session_origin, "fresh");
      assert.equal(w1.session_turn, 1);
      assert.equal(dispatches[0].new_chat, true);
      assert.equal(dispatches[0].reuse_bound_workspace, false);

      const expectedSlotDir = await getPersistentSlotWorktreePath(repoDir, "engine");
      assert.equal(w1.workspace_dir, expectedSlotDir);

      // Simulate worker writing gitignored node_modules/cached.txt + tracked feature1.txt
      await fs.mkdir(path.join(expectedSlotDir, "node_modules"), { recursive: true });
      await fs.writeFile(path.join(expectedSlotDir, "node_modules", "cached.txt"), "fast-cache-v1\n", "utf8");
      await fs.writeFile(path.join(expectedSlotDir, "feature1.txt"), "wave 1 content\n", "utf8");

      convStates.get(w1.conversation_id).sidebarStatus = "ready";
      convStates.get(w1.conversation_id).state = "completed";
      await mgr.pollSwarm({ swarm_id: sw1.swarm_id });

      // Merge Wave 1 cleanly -> temp branch deleted, persistent worktree & gitignored cache preserved, slot unlocked!
      const merge1 = await mgr.mergeWorker({ swarm_id: sw1.swarm_id, worker_name: "engine", cleanup: true });
      assert.equal(merge1.ok, true);
      assert.equal(await fs.readFile(path.join(repoDir, "feature1.txt"), "utf8"), "wave 1 content\n");
      assert.equal(
        await fs.readFile(path.join(expectedSlotDir, "node_modules", "cached.txt"), "utf8"),
        "fast-cache-v1\n"
      );

      const branchesAfterMerge = execFileSync("git", ["-C", repoDir, "branch", "--list", w1.branch], {
        encoding: "utf8",
      });
      assert.equal(branchesAfterMerge.trim(), "", "Temporary swarm branch should be deleted on merge");

      const poolAfterSw1 = await loadProjectPool(repoDir);
      assert.equal(poolAfterSw1.slots.engine.busy.swarm_id, null);
      assert.equal(poolAfterSw1.slots.engine.conversation_id, w1.conversation_id);
      assert.equal(poolAfterSw1.slots.engine.task_count, 1);

      // Leave an untracked empty directory (status --porcelain stays clean, git clean -fd removes empty untracked dirs)
      const untrackedJunkDir = path.join(expectedSlotDir, "untracked_scratch_dir");
      await fs.mkdir(untrackedJunkDir, { recursive: true });

      // Also test killWorkers cleanup_worktree: true removing untracked non-ignored files while preserving node_modules!
      const swKill = await mgr.createSwarm({ title: "Transient Aborted Swarm", repo_dir: repoDir });
      const addKill = await mgr.addWorkers({
        swarm_id: swKill.swarm_id,
        workers: [{ name: "temp-worker", slot: "kill-slot", role: "author", brief: "Aborted task" }],
      });
      const killSlotDir = addKill.workers[0].workspace_dir;
      await fs.mkdir(path.join(killSlotDir, "node_modules"), { recursive: true });
      await fs.writeFile(path.join(killSlotDir, "node_modules", "dep.txt"), "keep-me\n", "utf8");
      await fs.writeFile(path.join(killSlotDir, "untracked-junk.txt"), "remove-me\n", "utf8");
      await mgr.killWorkers({ swarm_id: swKill.swarm_id, worker_name: "temp-worker", cleanup_worktree: true });
      assert.equal(await fs.readFile(path.join(killSlotDir, "node_modules", "dep.txt"), "utf8"), "keep-me\n");
      await assert.rejects(() => fs.stat(path.join(killSlotDir, "untracked-junk.txt")), /ENOENT/);

      // Wave 2 Swarm dispatches worker onto same slot 'engine' with default policy 'auto'
      const sw2 = await mgr.createSwarm({
        title: "Wave 2 Swarm",
        repo_dir: repoDir,
      });
      const add2 = await mgr.addWorkers({
        swarm_id: sw2.swarm_id,
        workers: [{ name: "engine-v2", slot: "engine", role: "author", brief: "Build feature2 on top of feature1" }],
      });
      const w2 = add2.workers[0];
      assert.equal(w2.slot, "engine");
      assert.equal(w2.slot_persistent, true);
      assert.equal(w2.conversation_id, w1.conversation_id);
      assert.equal(w2.session_origin, "reused");
      assert.equal(w2.session_turn, 2);
      assert.equal(w2.rotation_reason, null);
      assert.equal(w2.workspace_dir, expectedSlotDir);

      // Verify runAx dispatch payload for reused session
      const reuseDispatch = dispatches[dispatches.length - 1];
      assert.equal(reuseDispatch.new_chat, false);
      assert.equal(reuseDispatch.conversation_id, w1.conversation_id);
      assert.equal(reuseDispatch.reuse_bound_workspace, true);
      assert.equal(reuseDispatch.workspace_dir, expectedSlotDir);
      assert.ok(reuseDispatch.prompt.includes("Workspace Sync Notice"));
      assert.ok(reuseDispatch.prompt.includes("Reused Session Turn #2"));
      assert.ok(reuseDispatch.prompt.includes(expectedSlotDir));
      assert.ok(reuseDispatch.prompt.includes(w2.branch));

      // node_modules/cached.txt AND merged feature1.txt still exist; untracked_scratch_dir removed by git clean -fd!
      assert.equal(
        await fs.readFile(path.join(expectedSlotDir, "node_modules", "cached.txt"), "utf8"),
        "fast-cache-v1\n"
      );
      assert.equal(await fs.readFile(path.join(expectedSlotDir, "feature1.txt"), "utf8"), "wave 1 content\n");
      await assert.rejects(() => fs.stat(untrackedJunkDir), /ENOENT/);

      // Dashboard markdown includes Session column with 'reused #2'
      const dash2 = await fs.readFile(sw2.dashboard_path, "utf8");
      assert.ok(dash2.includes("| Session |"));
      assert.ok(dash2.includes("| reused #2 |"));
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("Dirty-slot safety guard preserves uncommitted changes in slot worktree and falls back to ephemeral worktree", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      let nextConv = 1;
      const mockRunAx = async (args, { stdinJson } = {}) => {
        if (args[0] === "dispatch-task") {
          return {
            ok: true,
            state: "running",
            conversation_id: stdinJson.conversation_id || `c_dirty_${nextConv++}`,
            conversation_title: "Dirty Guard Task",
            progress_steps: [],
          };
        }
        return { ok: true, conversations: [] };
      };

      const mgr = createSwarmManager(mockRunAx);

      // Swarm 1 creates persistent slot 'alpha', leaves uncommitted file, and gets killed with cleanup_worktree: false
      const sw1 = await mgr.createSwarm({ title: "Swarm 1", repo_dir: repoDir });
      const add1 = await mgr.addWorkers({
        swarm_id: sw1.swarm_id,
        workers: [{ name: "alpha", role: "author", brief: "Start editing" }],
      });
      const slotDir = add1.workers[0].workspace_dir;
      await fs.writeFile(path.join(slotDir, "README.md"), "# Uncommitted precious user recovery edit\n", "utf8");
      await fs.writeFile(path.join(slotDir, "untracked_wip.txt"), "do not delete me\n", "utf8");

      await mgr.killWorkers({ swarm_id: sw1.swarm_id, worker_name: "alpha", cleanup_worktree: false });

      // Swarm 2 tries to use slot 'alpha' -> MUST NOT clobber slotDir! Falls back to ephemeral worktree!
      const sw2 = await mgr.createSwarm({ title: "Swarm 2", repo_dir: repoDir });
      const add2 = await mgr.addWorkers({
        swarm_id: sw2.swarm_id,
        workers: [{ name: "alpha", role: "author", brief: "Fresh attempt" }],
      });
      const w2 = add2.workers[0];

      assert.equal(w2.slot_persistent, false);
      assert.equal(w2.session_origin, "rotated");
      assert.equal(w2.rotation_reason, "slot_dirty_preserved");
      assert.notEqual(w2.workspace_dir, slotDir);
      assert.notEqual(w2.conversation_id, add1.workers[0].conversation_id);

      // Verify dirty files in original persistent slot worktree were 100% preserved
      assert.equal(
        await fs.readFile(path.join(slotDir, "README.md"), "utf8"),
        "# Uncommitted precious user recovery edit\n"
      );
      assert.equal(await fs.readFile(path.join(slotDir, "untracked_wip.txt"), "utf8"), "do not delete me\n");

      const status2 = await mgr.getStatus({ swarm_id: sw2.swarm_id });
      assert.ok(status2.board.some((b) => b.kind === "session_rotated" && b.text.includes("uncommitted")));
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("Automatic session rotation on recoverable errors (conversation_not_found, gemini_busy, folder_mismatch_on_reuse), task_limit_reached, ttl_expired, and reader poll release", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      let nextConv = 1;
      let failReuseWithCode = null;
      const convStates = new Map();

      const mockRunAx = async (args, { stdinJson } = {}) => {
        const cmd = args[0];
        if (cmd === "dispatch-task") {
          if (!stdinJson.new_chat && failReuseWithCode) {
            const errCode = failReuseWithCode;
            failReuseWithCode = null;
            throw new Error(`[${errCode}] Simulated recoverable reuse failure`);
          }
          const cid = stdinJson.conversation_id || `c_rot_${nextConv++}`;
          convStates.set(cid, { sidebarStatus: "ready", state: "completed", response: "OK" });
          return {
            ok: true,
            state: "running",
            conversation_id: cid,
            conversation_title: `Conv ${cid}`,
            progress_steps: [],
          };
        }
        if (cmd === "list-conversations") {
          return {
            ok: true,
            conversations: [...convStates.entries()].map(([id, st]) => ({
              id,
              title: `Conv ${id}`,
              status: st.sidebarStatus,
            })),
          };
        }
        if (cmd === "task-status") {
          const cid = args[args.indexOf("--conversation") + 1];
          return {
            ok: true,
            state: convStates.get(cid)?.state || "completed",
            conversation_id: cid,
            latest_response: "Audit complete",
            touched_files: [],
          };
        }
        if (cmd === "stop") return { ok: true };
        throw new Error(`Unexpected: ${cmd}`);
      };

      const mgr = createSwarmManager(mockRunAx);

      // Seed reader slot 'auditor' and verify pollSwarm immediately releases inherit slot on completion
      const swSeed = await mgr.createSwarm({
        title: "Seed Reader",
        repo_dir: repoDir,
        max_session_tasks: 2,
      });
      const seedAdd = await mgr.addWorkers({
        swarm_id: swSeed.swarm_id,
        workers: [{ name: "auditor", role: "reader", brief: "Audit pass 1" }],
      });
      const firstConvId = seedAdd.workers[0].conversation_id;
      await mgr.pollSwarm({ swarm_id: swSeed.swarm_id });

      const poolAfterPoll = await loadProjectPool(repoDir);
      assert.equal(poolAfterPoll.slots.auditor.busy.swarm_id, null, "Reader slot must release immediately on poll completion");

      // 1. Reuse reader slot -> turn 2 (reaches max_session_tasks = 2)
      const swReuse = await mgr.createSwarm({
        title: "Reader Turn 2",
        repo_dir: repoDir,
        max_session_tasks: 2,
      });
      const reuseAdd = await mgr.addWorkers({
        swarm_id: swReuse.swarm_id,
        workers: [{ name: "auditor", role: "reader", brief: "Audit pass 2" }],
      });
      assert.equal(reuseAdd.workers[0].conversation_id, firstConvId);
      assert.equal(reuseAdd.workers[0].session_origin, "reused");
      assert.equal(reuseAdd.workers[0].session_turn, 2);
      await mgr.pollSwarm({ swarm_id: swReuse.swarm_id });

      // 2. Next dispatch hits max_session_tasks=2 -> rotates with task_limit_reached!
      const swLimit = await mgr.createSwarm({
        title: "Reader Turn 3 Rotate",
        repo_dir: repoDir,
        max_session_tasks: 2,
      });
      const limitAdd = await mgr.addWorkers({
        swarm_id: swLimit.swarm_id,
        workers: [{ name: "auditor", role: "reader", brief: "Audit pass 3" }],
      });
      const rotatedConv1 = limitAdd.workers[0].conversation_id;
      assert.notEqual(rotatedConv1, firstConvId);
      assert.equal(limitAdd.workers[0].session_origin, "rotated");
      assert.equal(limitAdd.workers[0].rotation_reason, "task_limit_reached");
      assert.equal(limitAdd.workers[0].session_turn, 1);
      await mgr.pollSwarm({ swarm_id: swLimit.swarm_id });

      // 3. Test recoverable bridge reuse errors: conversation_not_found, gemini_busy, folder_mismatch_on_reuse
      for (const recoverableCode of [
        "conversation_not_found",
        "gemini_busy",
        "folder_mismatch_on_reuse",
      ]) {
        const beforePool = await loadProjectPool(repoDir);
        const prevCid = beforePool.slots.auditor.conversation_id;

        failReuseWithCode = recoverableCode;
        const swErr = await mgr.createSwarm({ title: `Error ${recoverableCode}`, repo_dir: repoDir });
        const errAdd = await mgr.addWorkers({
          swarm_id: swErr.swarm_id,
          workers: [{ name: "auditor", role: "reader", brief: `Test ${recoverableCode}` }],
        });
        const w = errAdd.workers[0];
        assert.equal(w.status, "running");
        assert.notEqual(w.conversation_id, prevCid);
        assert.equal(w.session_origin, "rotated");
        assert.equal(w.rotation_reason, recoverableCode);
        assert.equal(w.session_turn, 1);

        const st = await mgr.getStatus({ swarm_id: swErr.swarm_id });
        assert.ok(
          st.board.some((b) => b.kind === "session_rotated" && b.text.includes(recoverableCode)),
          `Expected session_rotated board entry for ${recoverableCode}`
        );
        await mgr.pollSwarm({ swarm_id: swErr.swarm_id });
      }

      // 4. Test ttl_expired rotation by backdating last_used_at in pool
      const poolForTtl = await loadProjectPool(repoDir);
      const preTtlCid = poolForTtl.slots.auditor.conversation_id;
      poolForTtl.slots.auditor.last_used_at = new Date(Date.now() - 30 * 3600_000).toISOString();
      await saveProjectPool(poolForTtl);

      const swTtl = await mgr.createSwarm({
        title: "TTL Expired Swarm",
        repo_dir: repoDir,
        session_ttl_hours: 24,
      });
      const ttlAdd = await mgr.addWorkers({
        swarm_id: swTtl.swarm_id,
        workers: [{ name: "auditor", role: "reader", brief: "Post-TTL audit" }],
      });
      assert.notEqual(ttlAdd.workers[0].conversation_id, preTtlCid);
      assert.equal(ttlAdd.workers[0].session_origin, "rotated");
      assert.equal(ttlAdd.workers[0].rotation_reason, "ttl_expired");
      assert.equal(ttlAdd.workers[0].session_turn, 1);
      await mgr.pollSwarm({ swarm_id: swTtl.swarm_id });
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("manageSessions supports list, reset_slot (delete_worktree false vs true), and prune", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      let nextConv = 1;
      const mockRunAx = async (args) => {
        if (args[0] === "dispatch-task") {
          return {
            ok: true,
            state: "completed",
            conversation_id: `c_mgmt_${nextConv++}`,
            conversation_title: "Mgmt Conv",
            progress_steps: [],
          };
        }
        return { ok: true, conversations: [] };
      };

      const mgr = createSwarmManager(mockRunAx);
      const sw = await mgr.createSwarm({ title: "Mgmt Swarm", repo_dir: repoDir });
      const added = await mgr.addWorkers({
        swarm_id: sw.swarm_id,
        workers: [
          { name: "slot-a", role: "author", brief: "Work A" },
          { name: "slot-b", role: "author", brief: "Work B" },
          { name: "slot-c", role: "author", brief: "Work C" },
        ],
      });

      // Merge all 3 so their persistent slot worktrees are idle and exist on disk
      for (const w of added.workers) {
        await mgr.mergeWorker({ swarm_id: sw.swarm_id, worker_name: w.name, cleanup: true });
      }

      const slotADir = added.workers.find((w) => w.name === "slot-a").workspace_dir;
      const slotBDir = added.workers.find((w) => w.name === "slot-b").workspace_dir;
      const slotCDir = added.workers.find((w) => w.name === "slot-c").workspace_dir;

      // 1. list with repo_dir and without repo_dir
      const listOne = await mgr.manageSessions({ action: "list", repo_dir: repoDir });
      assert.equal(listOne.ok, true);
      assert.equal(listOne.action, "list");
      assert.equal(listOne.pool.slots.length, 3);
      assert.ok(listOne.pool.slots.every((s) => s.status === "idle" && s.worktree_exists === true));

      const listAll = await mgr.manageSessions({ action: "list" });
      assert.equal(listAll.ok, true);
      assert.equal(listAll.pools.length, 1);
      assert.equal(listAll.pools[0].slots.length, 3);

      // 2. reset_slot with delete_worktree: false -> clears conversation_id & task_count, preserves worktree on disk
      const resetSoft = await mgr.manageSessions({
        action: "reset_slot",
        repo_dir: repoDir,
        slot: "slot-a",
        delete_worktree: false,
      });
      assert.equal(resetSoft.ok, true);
      assert.equal(resetSoft.deleted_worktree, false);
      const slotASummary = resetSoft.pool.slots.find((s) => s.slot === "slot-a");
      assert.equal(slotASummary.conversation_id, null);
      assert.equal(slotASummary.task_count, 0);
      assert.equal(slotASummary.worktree_exists, true);
      assert.ok((await fs.stat(slotADir)).isDirectory());

      // 3. reset_slot with delete_worktree: true -> deletes worktree from disk AND removes slot entry from pool
      const resetHard = await mgr.manageSessions({
        action: "reset_slot",
        repo_dir: repoDir,
        slot: "slot-a",
        delete_worktree: true,
      });
      assert.equal(resetHard.ok, true);
      assert.equal(resetHard.deleted_worktree, true);
      assert.equal(resetHard.pool.slots.find((s) => s.slot === "slot-a"), undefined);
      await assert.rejects(() => fs.stat(slotADir), /ENOENT/);

      // 4. prune with expired_only: true -> backdate slot-b so only slot-b is pruned & its worktree deleted
      const poolBeforePrune = await loadProjectPool(repoDir);
      poolBeforePrune.slots["slot-b"].last_used_at = new Date(Date.now() - 48 * 3600_000).toISOString();
      await saveProjectPool(poolBeforePrune);

      const pruneExpired = await mgr.manageSessions({
        action: "prune",
        repo_dir: repoDir,
        expired_only: true,
        session_ttl_hours: 24,
        delete_worktree: true,
      });
      assert.equal(pruneExpired.ok, true);
      assert.deepEqual(pruneExpired.pruned_slots, ["slot-b"]);
      assert.deepEqual(pruneExpired.deleted_worktrees, [slotBDir]);
      await assert.rejects(() => fs.stat(slotBDir), /ENOENT/);
      assert.ok((await fs.stat(slotCDir)).isDirectory(), "Non-expired slot-c worktree must remain intact");
      assert.deepEqual(
        pruneExpired.pool.slots.map((s) => s.slot),
        ["slot-c"]
      );

      // 5. prune with expired_only: false across all pools (omitting repo_dir)
      const pruneAll = await mgr.manageSessions({
        action: "prune",
        expired_only: false,
        delete_worktree: true,
      });
      assert.equal(pruneAll.ok, true);
      assert.deepEqual(pruneAll.pruned_slots, ["slot-c"]);
      assert.deepEqual(pruneAll.deleted_worktrees, [slotCDir]);
      await assert.rejects(() => fs.stat(slotCDir), /ENOENT/);
      assert.equal(pruneAll.pools[0].slots.length, 0);
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test("Edge cases: slot_busy sibling fallback, worktree_missing recreation & rotation, folder_button_not_found, and dispatch failure lock release", async () => {
  const repoDir = await makeTempGitRepo();
  try {
    await withIsolatedEnv(async () => {
      let nextConv = 1;
      let throwFatalOnce = false;
      let failFolderButtonOnce = false;

      const mockRunAx = async (args, { stdinJson } = {}) => {
        if (args[0] === "dispatch-task") {
          if (throwFatalOnce) {
            throwFatalOnce = false;
            throw new Error("Fatal bridge crash");
          }
          if (!stdinJson.new_chat && failFolderButtonOnce) {
            failFolderButtonOnce = false;
            throw new Error("[folder_button_not_found] Folder button missing");
          }
          return {
            ok: true,
            state: "running",
            conversation_id: stdinJson.conversation_id || `c_edge_${nextConv++}`,
            conversation_title: "Edge Conv",
            progress_steps: [],
          };
        }
        if (args[0] === "stop") return { ok: true };
        return { ok: true, conversations: [] };
      };

      const mgr = createSwarmManager(mockRunAx);

      // 1. Fatal dispatch error must release slot lock so slot does not stay stuck busy
      throwFatalOnce = true;
      const swFail = await mgr.createSwarm({ title: "Fail Swarm", repo_dir: repoDir });
      const failAdd = await mgr.addWorkers({
        swarm_id: swFail.swarm_id,
        workers: [{ name: "shared", role: "author", brief: "Will fail dispatch" }],
      });
      assert.equal(failAdd.workers[0].status, "failed");
      const poolAfterFail = await loadProjectPool(repoDir);
      assert.equal(poolAfterFail.slots.shared?.busy?.swarm_id ?? null, null);

      // 2. Sibling workers sharing the same slot simultaneously -> first owns persistent slot, second falls back to ephemeral with slot_busy
      const swBusy = await mgr.createSwarm({ title: "Busy Slot Swarm", repo_dir: repoDir, max_concurrency: 3 });
      const busyAdd = await mgr.addWorkers({
        swarm_id: swBusy.swarm_id,
        workers: [
          { name: "w1", slot: "shared", role: "author", brief: "Owner task" },
          { name: "w2", slot: "shared", role: "author", brief: "Sibling task" },
        ],
      });
      const w1 = busyAdd.workers.find((w) => w.name === "w1");
      const w2 = busyAdd.workers.find((w) => w.name === "w2");
      assert.equal(w1.slot_persistent, true);
      assert.equal(w1.session_origin, "fresh");
      assert.equal(w2.slot_persistent, false);
      assert.equal(w2.session_origin, "fresh");
      assert.equal(w2.rotation_reason, "slot_busy");
      assert.notEqual(w1.workspace_dir, w2.workspace_dir);

      // Merging ephemeral w2 must NOT release w1's active lock on 'shared'
      await mgr.mergeWorker({ swarm_id: swBusy.swarm_id, worker_name: "w2", cleanup: true });
      const poolMid = await loadProjectPool(repoDir);
      assert.equal(poolMid.slots.shared.busy.swarm_id, swBusy.swarm_id);
      assert.equal(poolMid.slots.shared.busy.worker_name, "w1");

      // Merge w1 -> releases 'shared'
      await mgr.mergeWorker({ swarm_id: swBusy.swarm_id, worker_name: "w1", cleanup: true });

      // 3. Delete persistent worktree directory from disk (simulating /tmp reboot wipe) -> recreates persistent worktree & rotates with worktree_missing
      await fs.rm(w1.workspace_dir, { recursive: true, force: true });
      const swMissingWt = await mgr.createSwarm({ title: "Missing WT Swarm", repo_dir: repoDir });
      const missingAdd = await mgr.addWorkers({
        swarm_id: swMissingWt.swarm_id,
        workers: [{ name: "w3", slot: "shared", role: "author", brief: "After reboot" }],
      });
      const w3 = missingAdd.workers[0];
      assert.equal(w3.slot_persistent, true);
      assert.equal(w3.workspace_dir, w1.workspace_dir);
      assert.equal(w3.session_origin, "rotated");
      assert.equal(w3.rotation_reason, "worktree_missing");
      assert.notEqual(w3.conversation_id, w1.conversation_id);
      await mgr.mergeWorker({ swarm_id: swMissingWt.swarm_id, worker_name: "w3", cleanup: true });

      // 4. folder_button_not_found recoverable reuse error rotates cleanly on same persistent worktree
      failFolderButtonOnce = true;
      const swBtn = await mgr.createSwarm({ title: "Folder Btn Swarm", repo_dir: repoDir });
      const btnAdd = await mgr.addWorkers({
        swarm_id: swBtn.swarm_id,
        workers: [{ name: "w4", slot: "shared", role: "author", brief: "Folder button fallback" }],
      });
      assert.equal(btnAdd.workers[0].slot_persistent, true);
      assert.equal(btnAdd.workers[0].session_origin, "rotated");
      assert.equal(btnAdd.workers[0].rotation_reason, "folder_button_not_found");
    });
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});
