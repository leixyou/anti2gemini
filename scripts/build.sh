#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "[1/2] Compiling native macOS Accessibility bridge (gemini-ax)..."
mkdir -p "$ROOT_DIR/native/bin"
swiftc -O \
  -framework Cocoa \
  -framework ApplicationServices \
  "$ROOT_DIR/native/Sources/main.swift" \
  -o "$ROOT_DIR/native/bin/gemini-ax"

echo "[2/2] Ensuring MCP server dependencies..."
if [ ! -d "$ROOT_DIR/mcp-server/node_modules" ]; then
  (cd "$ROOT_DIR/mcp-server" && npm install --no-audit --no-fund)
fi

chmod +x "$ROOT_DIR/native/bin/gemini-ax" "$ROOT_DIR/mcp-server/index.mjs"
echo "Build complete:"
echo "  Binary: $ROOT_DIR/native/bin/gemini-ax"
echo "  Server: $ROOT_DIR/mcp-server/index.mjs"
