import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createSwarmManager, DEFAULT_SWARM_MODEL, getWorktreeBaseDir } from "../swarm.mjs";

async function makeTempGitRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-sw-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: dir });
  return dir;
}

test("getWorktreeBaseDir isolates default path by UID and honors env override", () => {
  const prevWt = process.env.ANTI2GEMINI_WORKTREE_BASE;
  try {
    delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    const uidSuffix = typeof process.geteuid === "function" ? process.geteuid() : "user";
    assert.equal(getWorktreeBaseDir(), `/tmp/anti2gemini-worktrees-${uidSuffix}`);

    process.env.ANTI2GEMINI_WORKTREE_BASE = "~/custom-anti2gemini-wt";
    assert.equal(getWorktreeBaseDir(), path.join(os.homedir(), "custom-anti2gemini-wt"));
  } finally {
    if (prevWt === undefined) delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    else process.env.ANTI2GEMINI_WORKTREE_BASE = prevWt;
  }
});

test("Swarm lifecycle: concurrency queue, worktree isolation, zero-flicker poll, auto-commit merge & conflict abort", async () => {
  const repoDir = await makeTempGitRepo();
  const swarmHome = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-sw-home-"));
  const worktreeBase = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-sw-wt-"));
  const prevHome = process.env.ANTI2GEMINI_SWARM_HOME;
  const prevWt = process.env.ANTI2GEMINI_WORKTREE_BASE;
  process.env.ANTI2GEMINI_SWARM_HOME = swarmHome;
  process.env.ANTI2GEMINI_WORKTREE_BASE = worktreeBase;

  try {
    // Mock native runAx that simulates Gemini App conversations & sidebar states
    let nextId = 1;
    const convStates = new Map(); // convId -> { sidebarStatus, state, response, workspaceDir, touchedFiles }
    let taskStatusCalls = 0;

    const mockRunAx = async (args, { stdinJson } = {}) => {
      const cmd = args[0];
      if (cmd === "dispatch-task") {
        const cid = stdinJson.conversation_id || `c_mock_${nextId++}`;
        convStates.set(cid, {
          sidebarStatus: "running",
          state: "running",
          response: "",
          workspaceDir: stdinJson.workspace_dir,
          model: stdinJson.model,
          touchedFiles: [],
        });
        return {
          ok: true,
          state: "running",
          conversation_id: cid,
          conversation_title: `Task ${cid}`,
          mounted_folder: stdinJson.workspace_dir ? path.basename(stdinJson.workspace_dir) : undefined,
          progress_steps: ["Analyzing repo"],
        };
      }
      if (cmd === "list-conversations") {
        return {
          ok: true,
          conversations: [...convStates.entries()].map(([id, st]) => ({
            id,
            title: `Task ${id}`,
            status: st.sidebarStatus,
          })),
        };
      }
      if (cmd === "task-status") {
        taskStatusCalls += 1;
        const cIdx = args.indexOf("--conversation");
        const cid = cIdx >= 0 ? args[cIdx + 1] : null;
        const st = convStates.get(cid);
        return {
          ok: true,
          state: st.state,
          conversation_id: cid,
          conversation_title: `Task ${cid}`,
          progress_steps: st.state === "running" ? ["Editing files"] : [],
          latest_response: st.response,
          touched_files: st.touchedFiles,
          auto_approved_actions: st.autoApproved || [],
        };
      }
      if (cmd === "stop") {
        return { ok: true, stopped: true };
      }
      throw new Error(`Unexpected mock command: ${cmd}`);
    };

    const mgr = createSwarmManager(mockRunAx);

    // 1. Create swarm (defaults to Carbon 高, max_concurrency=2 for queue testing; explicit ephemeral mode)
    const created = await mgr.createSwarm({
      title: "Unit test swarm",
      repo_dir: repoDir,
      max_concurrency: 2,
      persistent_worktrees: false,
    });
    assert.equal(created.ok, true);
    assert.equal(created.default_model, DEFAULT_SWARM_MODEL);
    assert.equal(created.max_concurrency, 2);
    assert.equal(created.persistent_worktrees, false);

    // 2. Add 3 workers (2 authors with worktrees + 1 queued author + 1 queued reader)
    const added = await mgr.addWorkers({
      swarm_id: created.swarm_id,
      workers: [
        { name: "alpha", role: "author", brief: "Create alpha.txt" },
        { name: "beta", role: "author", brief: "Create beta.txt" },
        { name: "gamma", role: "author", brief: "Modify README.md (will conflict)" },
        { name: "auditor", role: "reader", brief: "Read README.md" },
      ],
    });
    assert.equal(added.worker_counts.running, 2);
    assert.equal(added.worker_counts.queued, 2);
    const alphaW = added.workers.find((w) => w.name === "alpha");
    const betaW = added.workers.find((w) => w.name === "beta");
    assert.equal(alphaW.workspace_mode, "worktree");
    assert.equal(betaW.workspace_mode, "worktree");
    assert.equal(alphaW.model, DEFAULT_SWARM_MODEL);
    assert.notEqual(alphaW.workspace_dir, betaW.workspace_dir);

    // 3. Zero-flicker poll while both are running in sidebar -> 0 task-status calls!
    const poll1 = await mgr.pollSwarm({ swarm_id: created.swarm_id });
    assert.equal(taskStatusCalls, 0, "Expected zero task-status window switches when sidebar shows running");
    assert.equal(poll1.all_workers_finished, false);

    // 4. Simulate alpha finishing and creating alpha.txt inside its worktree (without committing!)
    await fs.writeFile(path.join(alphaW.workspace_dir, "alpha.txt"), "from alpha\n", "utf8");
    const alphaSt = convStates.get(alphaW.conversation_id);
    alphaSt.sidebarStatus = "ready";
    alphaSt.state = "completed";
    alphaSt.response = "Created alpha.txt";
    alphaSt.touchedFiles = [{ name: "alpha.txt" }];
    alphaSt.autoApproved = [{ label: "允许" }];

    const poll2 = await mgr.pollSwarm({ swarm_id: created.swarm_id });
    assert.equal(taskStatusCalls, 1, "Only alpha should have triggered task-status");
    assert.equal(poll2.newly_completed.length, 1);
    assert.equal(poll2.newly_completed[0].name, "alpha");
    assert.equal(poll2.auto_approved.length, 1);
    // Queue auto-promotion: gamma should now be dispatched into the freed slot!
    assert.equal(poll2.promoted_from_queue.length, 1);
    assert.equal(poll2.promoted_from_queue[0].name, "gamma");
    assert.equal(poll2.worker_counts.running, 2);
    assert.equal(poll2.worker_counts.queued, 1);

    // 5. Merge alpha -> auto-commits alpha.txt on worker branch, merges into main, removes worktree!
    const mergedAlpha = await mgr.mergeWorker({ swarm_id: created.swarm_id, worker_name: "alpha" });
    assert.equal(mergedAlpha.ok, true);
    assert.equal(mergedAlpha.auto_committed_worktree_edits, true);
    assert.equal(mergedAlpha.cleaned_up, true);
    const mainAlpha = await fs.readFile(path.join(repoDir, "alpha.txt"), "utf8");
    assert.equal(mainAlpha, "from alpha\n");
    await assert.rejects(() => fs.stat(alphaW.workspace_dir), /ENOENT/);

    // 6. Test merge conflict safety: edit README.md on BOTH main (via beta) and gamma
    await fs.writeFile(path.join(betaW.workspace_dir, "README.md"), "# Beta version\n", "utf8");
    const betaSt = convStates.get(betaW.conversation_id);
    betaSt.sidebarStatus = "ready";
    betaSt.state = "completed";
    betaSt.response = "Updated README";

    const stNow = await mgr.getStatus({ swarm_id: created.swarm_id });
    const gammaW = stNow.workers.find((w) => w.name === "gamma");
    await fs.writeFile(path.join(gammaW.workspace_dir, "README.md"), "# Gamma conflicting version\n", "utf8");
    const gammaSt = convStates.get(gammaW.conversation_id);
    gammaSt.sidebarStatus = "ready";
    gammaSt.state = "completed";
    gammaSt.response = "Updated README differently";

    await mgr.pollSwarm({ swarm_id: created.swarm_id });
    const mergedBeta = await mgr.mergeWorker({ swarm_id: created.swarm_id, worker_name: "beta" });
    assert.equal(mergedBeta.ok, true);

    const conflictGamma = await mgr.mergeWorker({ swarm_id: created.swarm_id, worker_name: "gamma" });
    assert.equal(conflictGamma.ok, false);
    assert.equal(conflictGamma.error, "merge_conflict");
    assert.ok(conflictGamma.conflicted_files.includes("README.md"));
    // Main repo must still be completely clean after conflict abort!
    const mainStatus = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" });
    assert.equal(mainStatus.trim(), "");

    // 7. Kill remaining unmerged workers and verify worktree cleanup
    const killed = await mgr.killWorkers({ swarm_id: created.swarm_id, worker_name: "all" });
    assert.equal(killed.ok, true);
    assert.ok(killed.killed.includes("gamma"));
    await assert.rejects(() => fs.stat(gammaW.workspace_dir), /ENOENT/);

    // 8. Verify dashboard.md was generated
    const dash = await fs.readFile(created.dashboard_path, "utf8");
    assert.ok(dash.includes("# Gemini Swarm: Unit test swarm"));
    assert.ok(dash.includes("`alpha`"));
  } finally {
    if (prevHome === undefined) delete process.env.ANTI2GEMINI_SWARM_HOME;
    else process.env.ANTI2GEMINI_SWARM_HOME = prevHome;
    if (prevWt === undefined) delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    else process.env.ANTI2GEMINI_WORKTREE_BASE = prevWt;
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(swarmHome, { recursive: true, force: true });
    await fs.rm(worktreeBase, { recursive: true, force: true });
  }
});
