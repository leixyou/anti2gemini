import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, SERVER_VERSION } from "../index.mjs";
import {
  loadPanelHtml,
  buildPanelSnapshot,
  buildWorkerDetail,
  PANEL_RESOURCE_URI,
  PANEL_RESOURCE_NAME,
  PANEL_RESOURCE_TITLE,
  PANEL_RESOURCE_MIME_TYPE,
} from "../panel.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function makeTempGitRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-panel-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
  await fs.writeFile(path.join(dir, "README.md"), "# Panel Demo\n", "utf8");
  await fs.writeFile(path.join(dir, "tracked.txt"), "line 1\nline 2\n", "utf8");
  execFileSync("git", ["add", "README.md", "tracked.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: dir });
  return dir;
}

async function connectTestClient(runAx) {
  const mcpServer = createMcpServer({ runAx });
  const client = new Client({ name: "panel-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    mcpServer,
    client,
    async close() {
      await client.close();
      await mcpServer.close();
    },
  };
}

test("MCP Server v3.2.1 registers exact 26 tools and 1 MCP App UI resource with SEP-1865 & Antigravity _meta", async () => {
  const { client, close } = await connectTestClient(async () => ({ ok: true }));
  try {
    assert.equal(SERVER_VERSION, "3.2.1");
    assert.deepEqual(client.getServerVersion(), { name: "anti2gemini", version: "3.2.1" });

    const { tools } = await client.listTools();
    assert.equal(tools.length, 26, `Expected exactly 26 tools, got ${tools.length}`);

    const expectedNames = [
      // 14 core tools
      "gemini_status",
      "gemini_ask",
      "gemini_dispatch_task",
      "gemini_task_status",
      "gemini_respond_task",
      "gemini_list_folders",
      "gemini_attach_folder",
      "gemini_list_conversations",
      "gemini_search_conversations",
      "gemini_read_conversation",
      "gemini_list_models",
      "gemini_select_model",
      "gemini_new_chat",
      "gemini_stop",
      // 8 swarm tools
      "gemini_swarm_create",
      "gemini_swarm_add",
      "gemini_swarm_poll",
      "gemini_swarm_send",
      "gemini_swarm_merge",
      "gemini_swarm_status",
      "gemini_swarm_kill",
      "gemini_swarm_sessions",
      // 1 entrypoint tool + 3 app-only tools
      "gemini_swarm_panel",
      "gemini_swarm_app_state",
      "gemini_swarm_app_worker_detail",
      "gemini_swarm_app_open_gemini",
    ];
    assert.deepEqual(
      tools.map((t) => t.name),
      expectedNames
    );

    const sessionsTool = tools.find((t) => t.name === "gemini_swarm_sessions");
    assert.ok(sessionsTool, "Missing gemini_swarm_sessions tool");
    assert.ok(!sessionsTool._meta?.ui?.visibility, "gemini_swarm_sessions must be visible to both Model and App");

    // Verify gemini_swarm_add worker schema exposes slot & session_policy, NOT external conversation_id
    const addTool = tools.find((t) => t.name === "gemini_swarm_add");
    const workerItemProps = addTool.inputSchema?.properties?.workers?.items?.properties || {};
    assert.ok("slot" in workerItemProps, "gemini_swarm_add worker schema should include slot");
    assert.ok("session_policy" in workerItemProps, "gemini_swarm_add worker schema should include session_policy");
    assert.ok(
      !("conversation_id" in workerItemProps),
      "gemini_swarm_add worker schema MUST NOT expose external conversation_id"
    );

    const panelTool = tools.find((t) => t.name === "gemini_swarm_panel");
    assert.equal(panelTool.title, "Gemini Swarm");
    assert.equal(
      panelTool.description,
      "Open or refresh the interactive Gemini-Swarm visual dashboard panel (side pane & global sidebar) showing live worker cards, concurrency slots, shared board timeline, git diffs, and interactive controls (poll, send, merge, kill, open in Gemini App)."
    );
    assert.deepEqual(panelTool._meta, {
      ui: { resourceUri: "ui://anti2gemini/swarm-panel.html" },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Gemini Swarm", hideFloatingComposer: true },
          { type: "global", title: "Gemini Swarm" },
        ],
      },
    });
    assert.ok(!panelTool.inputSchema.required || panelTool.inputSchema.required.length === 0);

    for (const appToolName of [
      "gemini_swarm_app_state",
      "gemini_swarm_app_worker_detail",
      "gemini_swarm_app_open_gemini",
    ]) {
      const appTool = tools.find((t) => t.name === appToolName);
      assert.ok(appTool, `Missing app tool ${appToolName}`);
      assert.deepEqual(appTool._meta, { ui: { visibility: ["app"] } });
    }

    const { resources } = await client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, PANEL_RESOURCE_URI);
    assert.equal(resources[0].name, PANEL_RESOURCE_NAME);
    assert.equal(resources[0].title, PANEL_RESOURCE_TITLE);
    assert.equal(resources[0].mimeType, PANEL_RESOURCE_MIME_TYPE);
    assert.deepEqual(resources[0]._meta, { ui: { prefersBorder: false } });
  } finally {
    await close();
  }
});

test("loadPanelHtml and resources/read support fallback HTML and instant uncached hot reload via ANTI2GEMINI_SWARM_PANEL_HTML", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-html-"));
  const prevEnv = process.env.ANTI2GEMINI_SWARM_PANEL_HTML;
  const { client, close } = await connectTestClient(async () => ({ ok: true }));

  try {
    // 1. Missing file -> valid non-empty fallback HTML mentioning ./scripts/build.sh
    process.env.ANTI2GEMINI_SWARM_PANEL_HTML = path.join(tmpDir, "missing.html");
    const fallbackRes = await client.readResource({ uri: PANEL_RESOURCE_URI });
    assert.equal(fallbackRes.contents.length, 1);
    assert.equal(fallbackRes.contents[0].uri, PANEL_RESOURCE_URI);
    assert.equal(fallbackRes.contents[0].mimeType, PANEL_RESOURCE_MIME_TYPE);
    assert.deepEqual(fallbackRes.contents[0]._meta, { ui: { prefersBorder: false } });
    assert.ok(fallbackRes.contents[0].text.includes("<!doctype html>"));
    assert.ok(fallbackRes.contents[0].text.includes("./scripts/build.sh"));
    assert.ok(fallbackRes.contents[0].text.includes("ui/dist/swarm-panel.html"));

    // 2. Empty file -> also returns fallback HTML instead of empty document
    const customHtmlPath = path.join(tmpDir, "live-panel.html");
    await fs.writeFile(customHtmlPath, "   \n  ", "utf8");
    process.env.ANTI2GEMINI_SWARM_PANEL_HTML = customHtmlPath;
    const emptyFallback = await loadPanelHtml();
    assert.ok(emptyFallback.includes("./scripts/build.sh"));

    // 3. Hot reload: write v1 then overwrite with v2, verify immediate uncached read
    await fs.writeFile(customHtmlPath, "<!doctype html><html><body>Panel v1</body></html>", "utf8");
    const readV1 = await client.readResource({ uri: PANEL_RESOURCE_URI });
    assert.equal(readV1.contents[0].text, "<!doctype html><html><body>Panel v1</body></html>");

    await fs.writeFile(customHtmlPath, "<!doctype html><html><body>Panel v2 Hot Reload</body></html>", "utf8");
    const readV2 = await client.readResource({ uri: PANEL_RESOURCE_URI });
    assert.equal(readV2.contents[0].text, "<!doctype html><html><body>Panel v2 Hot Reload</body></html>");
  } finally {
    if (prevEnv === undefined) delete process.env.ANTI2GEMINI_SWARM_PANEL_HTML;
    else process.env.ANTI2GEMINI_SWARM_PANEL_HTML = prevEnv;
    await close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Full panel + app tools workflow: empty state, session_pool & worker session telemetry, bounded previews, live_git modes, open_gemini, and gemini_swarm_sessions", async () => {
  const repoDir = await makeTempGitRepo();
  const swarmHome = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-panel-home-"));
  const worktreeBase = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-panel-wt-"));
  const prevHome = process.env.ANTI2GEMINI_SWARM_HOME;
  const prevWt = process.env.ANTI2GEMINI_WORKTREE_BASE;
  process.env.ANTI2GEMINI_SWARM_HOME = swarmHome;
  process.env.ANTI2GEMINI_WORKTREE_BASE = worktreeBase;

  let runAxCalls = [];
  let nextId = 1;
  const convStates = new Map();

  const mockRunAx = async (args, opts = {}) => {
    runAxCalls.push({ args, stdinJson: opts.stdinJson || null, timeoutMs: opts.timeoutMs });
    const cmd = args[0];
    if (cmd === "dispatch-task") {
      const cid = opts.stdinJson?.conversation_id || `c_panel_${nextId++}`;
      if (!convStates.has(cid)) {
        convStates.set(cid, {
          sidebarStatus: "running",
          state: "running",
          response: "",
          touchedFiles: [],
          model: opts.stdinJson?.model || "Carbon 高",
          mountedFolder: opts.stdinJson?.workspace_dir ? path.basename(opts.stdinJson.workspace_dir) : null,
        });
      } else {
        convStates.get(cid).state = "running";
        convStates.get(cid).sidebarStatus = "running";
      }
      return {
        ok: true,
        state: "running",
        conversation_id: cid,
        conversation_title: `Worker ${cid}`,
        mounted_folder: convStates.get(cid).mountedFolder,
        progress_steps: ["Bootstrapping task"],
      };
    }
    if (cmd === "list-conversations") {
      return {
        ok: true,
        conversations: [...convStates.entries()].map(([id, st]) => ({
          id,
          title: `Worker ${id}`,
          status: st.sidebarStatus,
        })),
      };
    }
    if (cmd === "task-status") {
      const cIdx = args.indexOf("--conversation");
      const cid = cIdx >= 0 ? args[cIdx + 1] : null;
      const st = convStates.get(cid);
      return {
        ok: true,
        state: st.state,
        conversation_id: cid,
        conversation_title: `Worker ${cid}`,
        progress_steps: st.progressSteps || ["Writing implementation"],
        latest_response: st.response,
        touched_files: st.touchedFiles,
        auto_approved_actions: st.autoApproved || [],
      };
    }
    if (cmd === "open-conversation") {
      const cid = args[1];
      const st = convStates.get(cid);
      return {
        ok: true,
        id: cid,
        title: `Worker ${cid}`,
        model: st?.model || "Carbon 高",
        mounted_folder: st?.mountedFolder || "panel-worker",
      };
    }
    if (cmd === "stop") {
      return { ok: true, stopped: true };
    }
    throw new Error(`Unexpected mock runAx command: ${cmd}`);
  };

  const { client, close } = await connectTestClient(mockRunAx);

  try {
    // 1. Empty state launch ({}) -> never errors, returns selected_swarm_id: null, swarms: [], swarm: null, session_pool: null
    const emptyPanelRes = await client.callTool({ name: "gemini_swarm_panel", arguments: {} });
    assert.ok(!emptyPanelRes.isError);
    assert.equal(emptyPanelRes.structuredContent.ok, true);
    assert.equal(emptyPanelRes.structuredContent.selected_swarm_id, null);
    assert.deepEqual(emptyPanelRes.structuredContent.swarms, []);
    assert.equal(emptyPanelRes.structuredContent.swarm, null);
    assert.equal(emptyPanelRes.structuredContent.session_pool, null);

    // Explicit missing swarm_id on empty state -> graceful warning, ok: true
    const missingEmptyRes = await client.callTool({
      name: "gemini_swarm_app_state",
      arguments: { swarm_id: "sw-does-not-exist" },
    });
    assert.equal(missingEmptyRes.structuredContent.ok, true);
    assert.equal(missingEmptyRes.structuredContent.warning, "Swarm 'sw-does-not-exist' not found");
    assert.equal(missingEmptyRes.structuredContent.selected_swarm_id, null);
    assert.equal(missingEmptyRes.structuredContent.swarm, null);
    assert.equal(missingEmptyRes.structuredContent.session_pool, null);

    // 2. Create swarm & add workers via MCP tools -> verify structuredContent and session policy params
    const createRes = await client.callTool({
      name: "gemini_swarm_create",
      arguments: {
        title: "Visual Panel E2E Swarm",
        repo_dir: repoDir,
        max_concurrency: 2,
        default_session_policy: "auto",
        max_session_tasks: 6,
        session_ttl_hours: 24,
        persistent_worktrees: true,
      },
    });
    assert.equal(createRes.structuredContent.ok, true);
    assert.equal(createRes.structuredContent.default_session_policy, "auto");
    assert.equal(createRes.structuredContent.persistent_worktrees, true);
    const swarmId = createRes.structuredContent.swarm_id;
    assert.ok(swarmId.startsWith("sw-"));

    const longBrief = "B".repeat(900);
    const addRes = await client.callTool({
      name: "gemini_swarm_add",
      arguments: {
        swarm_id: swarmId,
        workers: [
          { name: "alpha", slot: "alpha", session_policy: "auto", role: "author", brief: longBrief },
          { name: "beta", slot: "beta", role: "author", brief: "Implement beta feature" },
          { name: "reviewer", role: "reviewer", brief: "Audit repository" },
        ],
      },
    });
    assert.equal(addRes.structuredContent.ok, true);
    assert.equal(addRes.structuredContent.worker_counts.running, 2);
    assert.equal(addRes.structuredContent.worker_counts.queued, 1);

    // 3. Verify gemini_swarm_app_state is pure disk-only (zero runAx calls!) and exposes session_pool + worker session fields
    const callsBeforeAppState = runAxCalls.length;
    const appStateRes = await client.callTool({
      name: "gemini_swarm_app_state",
      arguments: {},
    });
    assert.equal(runAxCalls.length, callsBeforeAppState, "gemini_swarm_app_state must NEVER invoke runAx");
    const snap = appStateRes.structuredContent;
    assert.equal(snap.ok, true);
    assert.equal(snap.selected_swarm_id, swarmId);
    assert.equal(snap.swarms.length, 1);
    assert.equal(snap.swarm.swarm_id, swarmId);
    assert.equal(snap.swarm.is_git_repo, true);
    assert.equal(snap.swarm.base_branch, "main");
    assert.equal(typeof snap.swarm.base_commit, "string");
    assert.equal(snap.swarm.max_concurrency, 2);
    assert.equal(snap.swarm.default_model, "Carbon 高");
    assert.equal(snap.swarm.default_session_policy, "auto");
    assert.equal(snap.swarm.max_session_tasks, 6);
    assert.equal(snap.swarm.session_ttl_hours, 24);
    assert.equal(snap.swarm.persistent_worktrees, true);
    assert.equal(snap.swarm.workers.length, 3);
    assert.ok(snap.swarm.board.length >= 4);
    assert.ok(snap.session_pool, "Expected session_pool at top level of snapshot");
    assert.equal(snap.session_pool.slots.length, 2);

    const alphaSnap = snap.swarm.workers.find((w) => w.name === "alpha");
    assert.equal(alphaSnap.slot, "alpha");
    assert.equal(alphaSnap.session_policy, "auto");
    assert.equal(alphaSnap.slot_persistent, true);
    assert.equal(alphaSnap.session_origin, "fresh");
    assert.equal(alphaSnap.session_turn, 1);
    assert.equal(alphaSnap.rotation_reason, null);
    assert.equal(alphaSnap.brief_preview.length, 320);
    assert.equal(alphaSnap.brief_length, 900);
    assert.deepEqual(alphaSnap.git_summary_brief, {
      is_git_repo: true,
      branch: alphaSnap.branch,
      dirty: false,
      changed_files_count: 0,
      changed_files: [],
      diff_stat: "",
      commits_ahead: 0,
    });

    // Missing explicit swarm_id when swarms exist -> falls back to latest swarm with warning
    const fallbackSnap = await buildPanelSnapshot({ swarm_id: "sw-unknown-999" });
    assert.equal(fallbackSnap.ok, true);
    assert.equal(fallbackSnap.warning, "Swarm 'sw-unknown-999' not found");
    assert.equal(fallbackSnap.selected_swarm_id, swarmId);
    assert.equal(fallbackSnap.swarm.swarm_id, swarmId);
    assert.ok(fallbackSnap.session_pool);

    // board_since & board_limit filtering
    const boardFiltered = await buildPanelSnapshot({ swarm_id: swarmId, board_since: 2, board_limit: 2 });
    assert.ok(boardFiltered.swarm.board.every((e) => e.seq > 2));
    assert.ok(boardFiltered.swarm.board.length <= 2);

    // 4. Test gemini_swarm_app_worker_detail with committed + uncommitted + untracked changes in worktree
    const alphaDir = alphaSnap.workspace_dir;
    await fs.writeFile(path.join(alphaDir, "committed.js"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "committed.js"], { cwd: alphaDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: add committed.js"], { cwd: alphaDir });

    await fs.writeFile(path.join(alphaDir, "tracked.txt"), "line 1\nline 2 modified\n", "utf8");
    await fs.writeFile(path.join(alphaDir, "untracked.md"), "# New Untracked Doc\nHello Swarm!\n", "utf8");

    const detailWorktreeRes = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: {
        swarm_id: swarmId,
        worker_name: "alpha",
      },
    });
    assert.ok(!detailWorktreeRes.isError);
    const detailWt = detailWorktreeRes.structuredContent;
    assert.equal(detailWt.ok, true);
    assert.equal(detailWt.swarm_id, swarmId);
    assert.equal(detailWt.worker.brief, longBrief);
    assert.equal(detailWt.worker.live_git.source, "worktree");
    assert.equal(detailWt.worker.live_git.worktree_exists, true);
    assert.equal(detailWt.worker.live_git.commits_ahead, 1);
    assert.equal(detailWt.worker.live_git.dirty, true);
    assert.ok(detailWt.worker.live_git.changed_files.some((f) => f.includes("tracked.txt")));
    assert.ok(detailWt.worker.live_git.changed_files.some((f) => f === "?? untracked.md"));
    assert.ok(detailWt.worker.live_git.changed_files.some((f) => f.includes("committed.js")));
    assert.ok(detailWt.worker.live_git.diff.includes("+export const x = 1;"));
    assert.ok(detailWt.worker.live_git.diff.includes("+line 2 modified"));
    assert.ok(detailWt.worker.live_git.diff.includes("+# New Untracked Doc"));

    // Test max_diff_chars truncation & include_diff=false
    const detailTrunc = await buildWorkerDetail({
      swarm_id: swarmId,
      worker_name: "alpha",
      include_diff: true,
      max_diff_chars: 300,
    });
    assert.equal(detailTrunc.worker.live_git.diff_truncated, true);
    assert.ok(detailTrunc.worker.live_git.diff.includes("[truncated at 300/"));

    const detailNoDiff = await buildWorkerDetail({
      swarm_id: swarmId,
      worker_name: "alpha",
      include_diff: false,
    });
    assert.equal(detailNoDiff.worker.live_git.diff, "");
    assert.equal(detailNoDiff.worker.live_git.diff_truncated, false);

    // 5. Complete alpha with a huge 90KB response, poll, verify bounded snapshot (<1 MiB), then merge & test merge_commit live_git
    const alphaConv = convStates.get(alphaSnap.conversation_id);
    alphaConv.sidebarStatus = "ready";
    alphaConv.state = "completed";
    alphaConv.response = "R".repeat(90_000);
    alphaConv.touchedFiles = [{ name: "committed.js" }, { name: "tracked.txt" }, { name: "untracked.md" }];

    const pollRes = await client.callTool({
      name: "gemini_swarm_poll",
      arguments: { swarm_id: swarmId },
    });
    assert.equal(pollRes.structuredContent.ok, true);
    assert.equal(pollRes.structuredContent.newly_completed.length, 1);

    const panelAfterPoll = await client.callTool({
      name: "gemini_swarm_panel",
      arguments: { swarm_id: swarmId },
    });
    const serializedSize = Buffer.byteLength(JSON.stringify(panelAfterPoll), "utf8");
    assert.ok(serializedSize < 250_000, `Expected panel CallToolResult << 1 MiB, got ${serializedSize} bytes`);
    assert.ok(panelAfterPoll.structuredContent.session_pool, "gemini_swarm_panel must return session_pool");
    const alphaPostPoll = panelAfterPoll.structuredContent.swarm.workers.find((w) => w.name === "alpha");
    assert.equal(alphaPostPoll.latest_response_preview.length, 1500);
    assert.equal(alphaPostPoll.latest_response_length, 90_000);

    // Merge alpha (persistent slot directory stays on disk, records merge_commit) -> MUST inspect merge_commit FIRST!
    const mergeRes = await client.callTool({
      name: "gemini_swarm_merge",
      arguments: { swarm_id: swarmId, worker_name: "alpha", cleanup: true },
    });
    assert.equal(mergeRes.structuredContent.ok, true);
    assert.ok(mergeRes.structuredContent.merge_commit);

    const detailMerged = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: swarmId, worker_name: "alpha" },
    });
    assert.equal(detailMerged.structuredContent.worker.live_git.source, "merge_commit");
    assert.equal(detailMerged.structuredContent.worker.live_git.worktree_exists, false);
    assert.ok(detailMerged.structuredContent.worker.live_git.diff.includes("+export const x = 1;"));
    assert.ok(detailMerged.structuredContent.worker.live_git.diff.includes("+line 2 modified"));
    assert.ok(detailMerged.structuredContent.worker.live_git.diff.includes("+# New Untracked Doc"));

    // 6. Test cached fallback on persistent slot: complete beta, poll (caches git_summary), then kill beta
    const betaSnap = panelAfterPoll.structuredContent.swarm.workers.find((w) => w.name === "beta");
    await fs.writeFile(path.join(betaSnap.workspace_dir, "beta.txt"), "beta work\n", "utf8");
    await fs.writeFile(path.join(betaSnap.workspace_dir, "tracked.txt"), "line 1\nbeta edit\n", "utf8");
    const betaConv = convStates.get(betaSnap.conversation_id);
    betaConv.sidebarStatus = "ready";
    betaConv.state = "completed";
    betaConv.response = "Beta finished";
    await client.callTool({ name: "gemini_swarm_poll", arguments: { swarm_id: swarmId } });

    // Send follow-up via gemini_swarm_send -> verify structuredContent
    const sendRes = await client.callTool({
      name: "gemini_swarm_send",
      arguments: { swarm_id: swarmId, worker_name: "beta", message: "Double check tests" },
    });
    assert.equal(sendRes.structuredContent.ok, true);

    // Status via gemini_swarm_status -> verify structuredContent
    const statusRes = await client.callTool({
      name: "gemini_swarm_status",
      arguments: { swarm_id: swarmId },
    });
    assert.equal(statusRes.structuredContent.ok, true);

    // Kill remaining workers -> cleans up beta slot state while keeping cached git_summary
    const killRes = await client.callTool({
      name: "gemini_swarm_kill",
      arguments: { swarm_id: swarmId, worker_name: "all", cleanup_worktree: true },
    });
    assert.equal(killRes.structuredContent.ok, true);

    const detailCached = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: swarmId, worker_name: "beta" },
    });
    assert.equal(detailCached.structuredContent.worker.live_git.source, "cached");
    assert.equal(detailCached.structuredContent.worker.live_git.worktree_exists, false);
    assert.ok(detailCached.structuredContent.worker.live_git.diff.includes("+beta edit"));

    // 7. Test gemini_swarm_app_open_gemini
    const openRes = await client.callTool({
      name: "gemini_swarm_app_open_gemini",
      arguments: { conversation_id: `  ${alphaSnap.conversation_id}  ` },
    });
    assert.ok(!openRes.isError);
    assert.deepEqual(openRes.structuredContent, {
      ok: true,
      id: alphaSnap.conversation_id,
      title: `Worker ${alphaSnap.conversation_id}`,
      model: "Carbon 高",
      mounted_folder: "slot-alpha",
    });
    const lastAxCall = runAxCalls[runAxCalls.length - 1];
    assert.deepEqual(lastAxCall.args, ["open-conversation", alphaSnap.conversation_id, "--last", "1"]);
    assert.equal(lastAxCall.timeoutMs, 25_000);

    // 8. Test gemini_swarm_sessions via MCP Client (list, reset_slot, prune)
    const listPoolRes = await client.callTool({
      name: "gemini_swarm_sessions",
      arguments: { action: "list", repo_dir: repoDir },
    });
    assert.ok(!listPoolRes.isError);
    assert.equal(listPoolRes.structuredContent.ok, true);
    assert.equal(listPoolRes.structuredContent.action, "list");
    assert.ok(listPoolRes.structuredContent.pool.slots.some((s) => s.slot === "alpha" && s.conversation_id !== null));

    const resetSlotRes = await client.callTool({
      name: "gemini_swarm_sessions",
      arguments: { action: "reset_slot", repo_dir: repoDir, slot: "beta", delete_worktree: false },
    });
    assert.ok(!resetSlotRes.isError);
    assert.equal(resetSlotRes.structuredContent.ok, true);
    assert.equal(resetSlotRes.structuredContent.action, "reset_slot");
    const resetBeta = resetSlotRes.structuredContent.pool.slots.find((s) => s.slot === "beta");
    assert.equal(resetBeta.conversation_id, null);
    assert.equal(resetBeta.worktree_exists, true);

    const pruneRes = await client.callTool({
      name: "gemini_swarm_sessions",
      arguments: { action: "prune", repo_dir: repoDir, expired_only: true, session_ttl_hours: 24 },
    });
    assert.ok(!pruneRes.isError);
    assert.equal(pruneRes.structuredContent.ok, true);
    assert.equal(pruneRes.structuredContent.action, "prune");

    // 9. Error handling for unknown worker in gemini_swarm_app_worker_detail
    const unknownWorkerRes = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: swarmId, worker_name: "ghost" },
    });
    assert.equal(unknownWorkerRes.isError, true);
    assert.ok(unknownWorkerRes.content[0].text.includes("Worker 'ghost' not found"));

    // 10. Non-git directory worker detail -> live_git fallback { available: false, source: "none", ... }
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-plain-"));
    try {
      const nonGitSwarm = await client.callTool({
        name: "gemini_swarm_create",
        arguments: { title: "Non-Git Swarm", repo_dir: plainDir },
      });
      await client.callTool({
        name: "gemini_swarm_add",
        arguments: {
          swarm_id: nonGitSwarm.structuredContent.swarm_id,
          workers: [{ name: "notes", role: "reader", brief: "Read notes" }],
        },
      });
      const nonGitDetail = await client.callTool({
        name: "gemini_swarm_app_worker_detail",
        arguments: {
          swarm_id: nonGitSwarm.structuredContent.swarm_id,
          worker_name: "notes",
        },
      });
      assert.equal(nonGitDetail.structuredContent.worker.live_git.available, false);
      assert.equal(nonGitDetail.structuredContent.worker.live_git.source, "none");
      assert.equal(nonGitDetail.structuredContent.worker.live_git.worktree_exists, false);
      assert.deepEqual(nonGitDetail.structuredContent.worker.live_git.changed_files, []);
      assert.equal(nonGitDetail.structuredContent.worker.live_git.diff, "");
      assert.equal(nonGitDetail.structuredContent.worker.live_git.diff_truncated, false);
    } finally {
      await fs.rm(plainDir, { recursive: true, force: true });
    }
  } finally {
    await close();
    if (prevHome === undefined) delete process.env.ANTI2GEMINI_SWARM_HOME;
    else process.env.ANTI2GEMINI_SWARM_HOME = prevHome;
    if (prevWt === undefined) delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    else process.env.ANTI2GEMINI_WORKTREE_BASE = prevWt;
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(swarmHome, { recursive: true, force: true });
    await fs.rm(worktreeBase, { recursive: true, force: true });
  }
});

test("Merged and killed persistent-slot workers isolate historical git diffs and NEVER leak newer swarms' edits on the same slot", async () => {
  const repoDir = await makeTempGitRepo();
  const swarmHome = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-iso-home-"));
  const worktreeBase = await fs.mkdtemp(path.join(os.tmpdir(), "anti2gemini-iso-wt-"));
  const prevHome = process.env.ANTI2GEMINI_SWARM_HOME;
  const prevWt = process.env.ANTI2GEMINI_WORKTREE_BASE;
  process.env.ANTI2GEMINI_SWARM_HOME = swarmHome;
  process.env.ANTI2GEMINI_WORKTREE_BASE = worktreeBase;

  let nextId = 1;
  const convStates = new Map();

  const mockRunAx = async (args, opts = {}) => {
    const cmd = args[0];
    if (cmd === "dispatch-task") {
      const cid = opts.stdinJson?.conversation_id || `c_iso_${nextId++}`;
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
        conversation_title: `Worker ${cid}`,
        mounted_folder: opts.stdinJson?.workspace_dir ? path.basename(opts.stdinJson.workspace_dir) : null,
      };
    }
    if (cmd === "list-conversations") {
      return {
        ok: true,
        conversations: [...convStates.entries()].map(([id, st]) => ({
          id,
          title: `Worker ${id}`,
          status: st.sidebarStatus,
        })),
      };
    }
    if (cmd === "task-status") {
      const cIdx = args.indexOf("--conversation");
      const cid = cIdx >= 0 ? args[cIdx + 1] : null;
      const st = convStates.get(cid);
      return {
        ok: true,
        state: st.state,
        conversation_id: cid,
        conversation_title: `Worker ${cid}`,
        latest_response: st.response,
        touched_files: st.touchedFiles,
      };
    }
    if (cmd === "stop") {
      return { ok: true, stopped: true };
    }
    throw new Error(`Unexpected mock runAx command: ${cmd}`);
  };

  const { client, close } = await connectTestClient(mockRunAx);

  try {
    // Swarm #1 runs on persistent slot 'alpha' and merges file-v1.txt into main
    const sw1Create = await client.callTool({
      name: "gemini_swarm_create",
      arguments: { title: "Swarm Wave 1", repo_dir: repoDir },
    });
    const sw1Id = sw1Create.structuredContent.swarm_id;

    const sw1Add = await client.callTool({
      name: "gemini_swarm_add",
      arguments: {
        swarm_id: sw1Id,
        workers: [{ name: "alpha", slot: "alpha", role: "author", brief: "Add file-v1.txt" }],
      },
    });
    const sw1Alpha = sw1Add.structuredContent.workers[0];
    assert.equal(sw1Alpha.slot_persistent, true);
    assert.equal(sw1Alpha.session_origin, "fresh");

    await fs.writeFile(path.join(sw1Alpha.workspace_dir, "file-v1.txt"), "wave 1 content\n", "utf8");
    convStates.get(sw1Alpha.conversation_id).sidebarStatus = "ready";
    convStates.get(sw1Alpha.conversation_id).state = "completed";
    await client.callTool({ name: "gemini_swarm_poll", arguments: { swarm_id: sw1Id } });

    const sw1Merge = await client.callTool({
      name: "gemini_swarm_merge",
      arguments: { swarm_id: sw1Id, worker_name: "alpha", cleanup: true },
    });
    assert.equal(sw1Merge.structuredContent.ok, true);
    // Persistent slot directory MUST still exist on disk after merge!
    const slotStat = await fs.stat(sw1Alpha.workspace_dir);
    assert.equal(slotStat.isDirectory(), true);

    // Swarm #2 reuses persistent slot 'alpha' and edits a DIFFERENT file 'file-v2.txt' in the SAME directory
    const sw2Create = await client.callTool({
      name: "gemini_swarm_create",
      arguments: { title: "Swarm Wave 2", repo_dir: repoDir },
    });
    const sw2Id = sw2Create.structuredContent.swarm_id;

    const sw2Add = await client.callTool({
      name: "gemini_swarm_add",
      arguments: {
        swarm_id: sw2Id,
        workers: [{ name: "alpha", slot: "alpha", role: "author", brief: "Add file-v2.txt" }],
      },
    });
    const sw2Alpha = sw2Add.structuredContent.workers[0];
    assert.equal(sw2Alpha.workspace_dir, sw1Alpha.workspace_dir, "Swarm #2 must reuse the exact persistent slot directory");
    assert.equal(sw2Alpha.session_origin, "reused");
    assert.equal(sw2Alpha.session_turn, 2);

    await fs.writeFile(path.join(sw2Alpha.workspace_dir, "file-v2.txt"), "wave 2 secret content\n", "utf8");
    await fs.writeFile(path.join(sw2Alpha.workspace_dir, "tracked.txt"), "line 1\nwave 2 tracked edit\n", "utf8");

    // Inspect Swarm #1's merged 'alpha' worker while Swarm #2 is actively mutating the shared persistent slot directory!
    const sw1DetailRes = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: sw1Id, worker_name: "alpha" },
    });
    assert.ok(!sw1DetailRes.isError);
    const sw1Git = sw1DetailRes.structuredContent.worker.live_git;
    assert.equal(sw1Git.source, "merge_commit");
    assert.ok(sw1Git.diff.includes("file-v1.txt"), "Swarm #1 diff must contain file-v1.txt");
    assert.ok(sw1Git.diff.includes("+wave 1 content"), "Swarm #1 diff must contain wave 1 content");
    assert.ok(!sw1Git.diff.includes("file-v2.txt"), "Swarm #1 diff MUST NOT leak Swarm #2's file-v2.txt!");
    assert.ok(!sw1Git.diff.includes("wave 2 secret content"), "Swarm #1 diff MUST NOT leak wave 2 content!");
    assert.ok(!sw1Git.diff.includes("wave 2 tracked edit"), "Swarm #1 diff MUST NOT leak wave 2 tracked edit!");

    // Meanwhile Swarm #2's active 'alpha' worker sees live worktree changes
    const sw2ActiveDetail = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: sw2Id, worker_name: "alpha" },
    });
    assert.equal(sw2ActiveDetail.structuredContent.worker.live_git.source, "worktree");
    assert.ok(sw2ActiveDetail.structuredContent.worker.live_git.diff.includes("file-v2.txt"));
    assert.ok(sw2ActiveDetail.structuredContent.worker.live_git.diff.includes("+wave 2 tracked edit"));

    // Complete & kill Swarm #2 (without merging), then start Swarm #3 editing file-v3.txt -> Swarm #2 killed worker must NOT leak file-v3.txt!
    convStates.get(sw2Alpha.conversation_id).sidebarStatus = "ready";
    convStates.get(sw2Alpha.conversation_id).state = "completed";
    await client.callTool({ name: "gemini_swarm_poll", arguments: { swarm_id: sw2Id } });
    await client.callTool({
      name: "gemini_swarm_kill",
      arguments: { swarm_id: sw2Id, worker_name: "alpha", cleanup_worktree: true },
    });

    const sw3Create = await client.callTool({
      name: "gemini_swarm_create",
      arguments: { title: "Swarm Wave 3", repo_dir: repoDir },
    });
    const sw3Id = sw3Create.structuredContent.swarm_id;
    const sw3Add = await client.callTool({
      name: "gemini_swarm_add",
      arguments: {
        swarm_id: sw3Id,
        workers: [{ name: "alpha", slot: "alpha", role: "author", brief: "Add file-v3.txt" }],
      },
    });
    const sw3Alpha = sw3Add.structuredContent.workers[0];
    await fs.writeFile(path.join(sw3Alpha.workspace_dir, "file-v3.txt"), "wave 3 content\n", "utf8");
    await fs.writeFile(path.join(sw3Alpha.workspace_dir, "tracked.txt"), "line 1\nwave 3 tracked edit\n", "utf8");

    const sw2KilledDetail = await client.callTool({
      name: "gemini_swarm_app_worker_detail",
      arguments: { swarm_id: sw2Id, worker_name: "alpha" },
    });
    assert.equal(sw2KilledDetail.structuredContent.worker.live_git.source, "cached");
    assert.ok(sw2KilledDetail.structuredContent.worker.live_git.changed_files.includes("?? file-v2.txt"));
    assert.ok(sw2KilledDetail.structuredContent.worker.live_git.diff.includes("+wave 2 tracked edit"));
    assert.ok(
      !sw2KilledDetail.structuredContent.worker.live_git.changed_files.some((f) => f.includes("file-v3.txt")),
      "Killed persistent-slot worker changed_files MUST NOT leak Swarm #3's file-v3.txt!"
    );
    assert.ok(
      !sw2KilledDetail.structuredContent.worker.live_git.diff.includes("file-v3.txt") &&
        !sw2KilledDetail.structuredContent.worker.live_git.diff.includes("wave 3 tracked edit"),
      "Killed persistent-slot worker diff MUST NOT leak Swarm #3's edits!"
    );
  } finally {
    await close();
    if (prevHome === undefined) delete process.env.ANTI2GEMINI_SWARM_HOME;
    else process.env.ANTI2GEMINI_SWARM_HOME = prevHome;
    if (prevWt === undefined) delete process.env.ANTI2GEMINI_WORKTREE_BASE;
    else process.env.ANTI2GEMINI_WORKTREE_BASE = prevWt;
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(swarmHome, { recursive: true, force: true });
    await fs.rm(worktreeBase, { recursive: true, force: true });
  }
});

test("CLI stdio entrypoint starts cleanly and logs v3.2.1 banner", async () => {
  const indexPath = path.resolve(__dirname, "../index.mjs");
  const stderrOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [indexPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for stdio startup banner. stderr=${stderr}`));
    }, 5000);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("[anti2gemini-mcp v3.2.1] ready")) {
        clearTimeout(timer);
        child.stdin.end();
        child.kill("SIGTERM");
        resolve(stderr);
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  assert.ok(stderrOut.includes("[anti2gemini-mcp v3.2.1] ready"));
});
