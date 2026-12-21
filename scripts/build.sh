#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "[1/3] Compiling native macOS Accessibility bridge (gemini-ax)..."
mkdir -p "$ROOT_DIR/native/bin"
swiftc -O \
  -framework Cocoa \
  -framework ApplicationServices \
  "$ROOT_DIR/native/Sources/main.swift" \
  -o "$ROOT_DIR/native/bin/gemini-ax"

echo "[2/3] Ensuring MCP server dependencies..."
if [ ! -d "$ROOT_DIR/mcp-server/node_modules" ]; then
  (cd "$ROOT_DIR/mcp-server" && npm install --no-audit --no-fund)
fi

echo "[3/3] Building MCP App visual panel bundle (ui/dist/swarm-panel.html)..."
if [ -f "$ROOT_DIR/ui/package.json" ]; then
  if [ ! -d "$ROOT_DIR/ui/node_modules" ]; then
    (cd "$ROOT_DIR/ui" && npm install --no-audit --no-fund)
  fi
  (cd "$ROOT_DIR/ui" && npm run build)
fi

chmod +x "$ROOT_DIR/native/bin/gemini-ax" "$ROOT_DIR/mcp-server/index.mjs"
echo "Build complete:"
echo "  Binary:   $ROOT_DIR/native/bin/gemini-ax"
echo "  Server:   $ROOT_DIR/mcp-server/index.mjs"
echo "  Panel UI: $ROOT_DIR/ui/dist/swarm-panel.html"
