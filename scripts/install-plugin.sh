#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_DST="${HOME}/.gemini/config/plugins/anti2gemini"
NODE_BIN="$(command -v node)"

if [ ! -x "$ROOT_DIR/native/bin/gemini-ax" ]; then
  "$ROOT_DIR/scripts/build.sh"
fi

echo "Installing anti2gemini plugin into: $PLUGIN_DST"
mkdir -p "$PLUGIN_DST/skills/gemini-bridge" "$PLUGIN_DST/skills/gemini-swarm" "$PLUGIN_DST/assets"
cp "$ROOT_DIR/plugin/plugin.json" "$PLUGIN_DST/plugin.json"
cp "$ROOT_DIR/plugin/skills/gemini-bridge/SKILL.md" "$PLUGIN_DST/skills/gemini-bridge/SKILL.md"
cp "$ROOT_DIR/plugin/skills/gemini-swarm/SKILL.md" "$PLUGIN_DST/skills/gemini-swarm/SKILL.md"
if [ -f "$ROOT_DIR/plugin/assets/logo.svg" ]; then
  cp "$ROOT_DIR/plugin/assets/logo.svg" "$PLUGIN_DST/assets/logo.svg"
fi

cat > "$PLUGIN_DST/mcp_config.json" <<EOF
{
  "mcpServers": {
    "bridge": {
      "command": "${NODE_BIN}",
      "args": ["${ROOT_DIR}/mcp-server/index.mjs"]
    }
  }
}
EOF

echo "Installed successfully!"
echo "Plugin directory: $PLUGIN_DST"
echo "Node executable:  $NODE_BIN"
echo "MCP entrypoint:   $ROOT_DIR/mcp-server/index.mjs"
