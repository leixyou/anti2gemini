#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIVE=1
if [ "${1:-}" = "--unit-only" ]; then
  LIVE=0
fi

echo "=== [1/3] Syntax & Unit Tests ==="
node --check "$ROOT_DIR/mcp-server/lib.mjs"
if [ -f "$ROOT_DIR/mcp-server/session-pool.mjs" ]; then
  node --check "$ROOT_DIR/mcp-server/session-pool.mjs"
fi
node --check "$ROOT_DIR/mcp-server/swarm.mjs"
if [ -f "$ROOT_DIR/mcp-server/panel.mjs" ]; then
  node --check "$ROOT_DIR/mcp-server/panel.mjs"
fi
node --check "$ROOT_DIR/mcp-server/index.mjs"

TEST_FILES=(
  "$ROOT_DIR/mcp-server/test/lib.test.mjs"
  "$ROOT_DIR/mcp-server/test/swarm.test.mjs"
)
if [ -f "$ROOT_DIR/mcp-server/test/session-pool.test.mjs" ]; then
  TEST_FILES+=("$ROOT_DIR/mcp-server/test/session-pool.test.mjs")
fi
if [ -f "$ROOT_DIR/mcp-server/test/panel.test.mjs" ]; then
  TEST_FILES+=("$ROOT_DIR/mcp-server/test/panel.test.mjs")
fi
node --test "${TEST_FILES[@]}"

if [ "$LIVE" -eq 0 ]; then
  echo "Unit tests passed (--unit-only)."
  exit 0
fi

echo ""
echo "=== [2/3] Native Binary Smoke Check ==="
if [ ! -x "$ROOT_DIR/native/bin/gemini-ax" ] || { [ -f "$ROOT_DIR/ui/package.json" ] && [ ! -f "$ROOT_DIR/ui/dist/swarm-panel.html" ]; }; then
  "$ROOT_DIR/scripts/build.sh"
fi
"$ROOT_DIR/native/bin/gemini-ax" self-test-approval
"$ROOT_DIR/native/bin/gemini-ax" status

echo ""
echo "=== [3/3] Live MCP Stdio Regression Test (Non-Destructive) ==="
node --input-type=module - "$ROOT_DIR" <<'EOF_JS'
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "./mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "./mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const rootDir = process.argv[2];
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(rootDir, "mcp-server/index.mjs")],
});
const client = new Client({ name: "anti2gemini-regression", version: "3.2.1" });
await client.connect(transport);

let origConvId = null;
let origModel = null;

try {
  // 1. Verify all 26 MCP tools registered (14 core + 8 swarm + 1 gemini_swarm_panel + 3 app-only)
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.equal(names.length, 26, `Expected 26 tools, got ${names.length}: ${names.join(", ")}`);
  assert.ok(names.includes("gemini_search_conversations"), "Missing gemini_search_conversations");
  assert.ok(names.includes("gemini_swarm_create"), "Missing gemini_swarm_create");
  assert.ok(names.includes("gemini_swarm_poll"), "Missing gemini_swarm_poll");
  assert.ok(names.includes("gemini_swarm_merge"), "Missing gemini_swarm_merge");
  assert.ok(names.includes("gemini_swarm_sessions"), "Missing gemini_swarm_sessions");
  assert.ok(names.includes("gemini_swarm_panel"), "Missing gemini_swarm_panel");

  const sessionsRes = await client.callTool({ name: "gemini_swarm_sessions", arguments: { action: "list" } });
  assert.ok(!sessionsRes.isError, sessionsRes.content?.[0]?.text ?? "gemini_swarm_sessions call failed");
  assert.equal(
    sessionsRes.structuredContent?.ok,
    true,
    `Expected gemini_swarm_sessions structuredContent.ok === true, got: ${JSON.stringify(sessionsRes.structuredContent)}`
  );

  const panelTool = tools.find((t) => t.name === "gemini_swarm_panel");
  assert.ok(panelTool, "Missing gemini_swarm_panel definition");
  assert.equal(
    panelTool._meta?.ui?.resourceUri,
    "ui://anti2gemini/swarm-panel.html",
    `Unexpected gemini_swarm_panel resourceUri: ${JSON.stringify(panelTool._meta)}`
  );
  const entrypoints = panelTool._meta?.["com.google.antigravity/ui"]?.entrypoints;
  const epTypes = Array.isArray(entrypoints) ? entrypoints.map((e) => (typeof e === "string" ? e : e?.type)) : [];
  assert.ok(
    epTypes.includes("aux_pane") && epTypes.includes("global"),
    `Expected gemini_swarm_panel entrypoints to include aux_pane and global, got: ${JSON.stringify(entrypoints)}`
  );

  const appOnlyTools = [
    "gemini_swarm_app_state",
    "gemini_swarm_app_worker_detail",
    "gemini_swarm_app_open_gemini",
  ];
  for (const appToolName of appOnlyTools) {
    const appTool = tools.find((t) => t.name === appToolName);
    assert.ok(appTool, `Missing app-only tool: ${appToolName}`);
    const visibility = appTool._meta?.ui?.visibility;
    assert.ok(
      Array.isArray(visibility) && visibility.includes("app") && !visibility.includes("model"),
      `Expected ${appToolName} _meta.ui.visibility to contain "app" and NOT "model", got: ${JSON.stringify(visibility)}`
    );
  }
  console.log("  [PASS] 26 MCP tools registered (14 core + 8 swarm + 1 panel + 3 app-only) + gemini_swarm_sessions OK");

  // 1b. Verify MCP App resource registration, HTML bundle read, and gemini_swarm_panel call
  const { resources } = await client.listResources();
  const panelResource = resources.find((r) => r.uri === "ui://anti2gemini/swarm-panel.html");
  assert.ok(panelResource, "Missing ui://anti2gemini/swarm-panel.html in listResources()");
  assert.equal(
    panelResource.mimeType,
    "text/html;profile=mcp-app",
    `Expected mimeType text/html;profile=mcp-app, got ${panelResource.mimeType}`
  );
  const panelReadRes = await client.readResource({ uri: "ui://anti2gemini/swarm-panel.html" });
  const panelHtml = panelReadRes?.contents?.[0]?.text ?? "";
  assert.ok(
    typeof panelHtml === "string" && panelHtml.trim().length > 0,
    "Expected non-empty HTML from readResource(ui://anti2gemini/swarm-panel.html)"
  );
  const panelCallRes = await client.callTool({ name: "gemini_swarm_panel", arguments: {} });
  assert.ok(!panelCallRes.isError, panelCallRes.content?.[0]?.text ?? "gemini_swarm_panel call failed");
  assert.equal(
    panelCallRes.structuredContent?.ok,
    true,
    `Expected gemini_swarm_panel structuredContent.ok === true, got: ${JSON.stringify(panelCallRes.structuredContent)}`
  );
  console.log(`  [PASS] MCP App resource & gemini_swarm_panel (${panelHtml.length} chars HTML)`);

  // 2. Capture initial status to restore later
  const stRes = await client.callTool({ name: "gemini_status", arguments: {} });
  assert.ok(!stRes.isError, stRes.content[0].text);
  const st = JSON.parse(stRes.content[0].text);
  assert.equal(st.accessibility_trusted, true);
  origConvId = st.conversation_id || null;
  origModel = st.model || null;
  console.log(`  [PASS] gemini_status (model=${origModel}, conv=${origConvId})`);

  // 3. Full-history search (empty + keyword)
  const recentRes = await client.callTool({ name: "gemini_search_conversations", arguments: { query: "", limit: 10 } });
  assert.ok(!recentRes.isError, recentRes.content[0].text);
  const recent = JSON.parse(recentRes.content[0].text);
  assert.ok(recent.count > 0, "Expected recent conversations in search sheet");
  console.log(`  [PASS] gemini_search_conversations recent (${recent.count} hits)`);

  // 4. Test reading historical conversation with last_n, include_thinking=false, output_file (~/)
  const firstHit = recent.results[0];
  const tmpExport = path.join(os.tmpdir(), `anti2gemini-export-${Date.now()}.md`);
  const readRes = await client.callTool({
    name: "gemini_read_conversation",
    arguments: {
      conversation: firstHit.id,
      include_thinking: false,
      last_n: 2,
      output_file: tmpExport,
    },
  });
  assert.ok(!readRes.isError, readRes.content[0].text);
  const readData = JSON.parse(readRes.content[0].text);
  assert.ok(readData.returned_messages <= 2);
  const exportedText = await fs.readFile(tmpExport, "utf8");
  assert.ok(exportedText.startsWith("# "));
  await fs.rm(tmpExport, { force: true });
  console.log(`  [PASS] gemini_read_conversation (last_n=2, exported=${exportedText.length} chars)`);

  // 5. Verify list_folders
  const fldRes = await client.callTool({ name: "gemini_list_folders", arguments: {} });
  if (!fldRes.isError) {
    const fld = JSON.parse(fldRes.content[0].text);
    console.log(`  [PASS] gemini_list_folders (${fld.folders?.length ?? 0} saved folders)`);
  } else {
    console.log(`  [INFO] gemini_list_folders skipped in ask-only conversation: ${fldRes.content[0].text}`);
  }

  // 6. Test English/Chinese model alias ("carbon high" -> "Carbon 高") + shortest-path switching (restoring original model)
  const discRes = await client.callTool({ name: "gemini_list_models", arguments: { discover_all: true } });
  assert.ok(!discRes.isError, discRes.content[0].text);
  const disc = JSON.parse(discRes.content[0].text);
  assert.ok(Array.isArray(disc.models) && disc.models.length >= 2);
  const sw1 = await client.callTool({ name: "gemini_select_model", arguments: { model: "carbon high" } });
  assert.ok(!sw1.isError, sw1.content[0].text);
  const sw1Data = JSON.parse(sw1.content[0].text);
  assert.ok(sw1Data.selected_model.toLowerCase().includes("carbon"), `Unexpected model: ${sw1Data.selected_model}`);
  console.log(`  [PASS] gemini_select_model alias 'carbon high' -> ${sw1Data.selected_model} (direction=${sw1Data.direction})`);

  if (origModel) {
    const sw2 = await client.callTool({ name: "gemini_select_model", arguments: { model: origModel } });
    assert.ok(!sw2.isError, sw2.content[0].text);
    const sw2Data = JSON.parse(sw2.content[0].text);
    console.log(`  [PASS] restored model -> ${sw2Data.selected_model} (direction=${sw2Data.direction})`);
  }
} finally {
  if (origConvId) {
    await client.callTool({ name: "gemini_read_conversation", arguments: { conversation: origConvId, last_n: 1 } }).catch(() => {});
  }
  await client.close();
}
console.log("ALL REGRESSION CHECKS PASSED!");
EOF_JS
