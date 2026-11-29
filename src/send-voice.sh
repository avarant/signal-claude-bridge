#!/usr/bin/env bash
# Send an audio file to the active Signal chat via the bridge's IPC server.
# Usage: send-voice.sh /absolute/path/to/audio.ogg

set -euo pipefail

VOICE_PATH="${1:?Usage: send-voice.sh /path/to/audio.ogg}"
PORT="${SIGNAL_BRIDGE_PORT:-19276}"

curl -s --max-time 30 \
  -X POST \
  -H "Content-Type: application/json" \
  -H @"${BRIDGE_IPC_HEADER_FILE:-$HOME/.config/signal-claude-bridge/ipc-header}" \
  -H @<(printf 'X-Bridge-Session: %s\n' "${BRIDGE_SESSION_TOKEN:-}") \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"path": sys.argv[1]}))' "$VOICE_PATH")" \
  "http://127.0.0.1:${PORT}/send-voice"
echo
