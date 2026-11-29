#!/usr/bin/env bash
# Send an image to the active Signal chat via the bridge's IPC server.
# Usage: send-image.sh /absolute/path/to/image.png "optional caption"

set -euo pipefail

IMAGE_PATH="${1:?Usage: send-image.sh /path/to/image.png [caption]}"
CAPTION="${2:-}"
PORT="${SIGNAL_BRIDGE_PORT:-19276}"

curl -s --max-time 30 \
  -X POST \
  -H "Content-Type: application/json" \
  -H @"${BRIDGE_IPC_HEADER_FILE:-$HOME/.config/signal-claude-bridge/ipc-header}" \
  -H @<(printf 'X-Bridge-Session: %s\n' "${BRIDGE_SESSION_TOKEN:-}") \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"path": sys.argv[1], "caption": sys.argv[2]}))' "$IMAGE_PATH" "$CAPTION")" \
  "http://127.0.0.1:${PORT}/send-image"
echo
