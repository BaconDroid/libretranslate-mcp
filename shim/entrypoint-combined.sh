#!/usr/bin/env bash
set -euo pipefail

python /app/mt_lt_shim.py 5000 &
SHIM=$!
node /app/dist/index.js &
MCP=$!

trap 'kill "$SHIM" "$MCP" 2>/dev/null || true' TERM INT
wait -n "$SHIM" "$MCP" || true
kill "$SHIM" "$MCP" 2>/dev/null || true
exit 1
