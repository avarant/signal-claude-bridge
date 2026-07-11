#!/usr/bin/env bash
# PreToolUse hook script — called by Claude Code before every tool use
# Reads the hook payload from stdin, POSTs to the local IPC server,
# and outputs the decision JSON to stdout.

set -euo pipefail

PERMISSION_URL="http://127.0.0.1:${SIGNAL_BRIDGE_PORT:-19276}/permission"
TIMEOUT=120

echo "[permission-hook] called at $(date)" >> /tmp/signal-permission-hook.log

INPUT=$(cat)
echo "[permission-hook] input: $INPUT" >> /tmp/signal-permission-hook.log

RESPONSE=$(echo "$INPUT" | curl -s --max-time "$TIMEOUT" \
  -X POST \
  -H "Content-Type: application/json" \
  -d @- \
  "$PERMISSION_URL" 2>/dev/null) || {
  echo "[permission-hook] curl failed" >> /tmp/signal-permission-hook.log
  echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Timeout or connection error"}}'
  exit 0
}

echo "[permission-hook] response: $RESPONSE" >> /tmp/signal-permission-hook.log

echo "$RESPONSE"
