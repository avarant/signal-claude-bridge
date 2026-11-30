# Signal Claude Bridge

Signal bot that bridges messages to a persistent Claude Code subprocess. Ported from `~/telegram-claude-bridge`; the Claude-side plumbing is identical, the messenger side is signal-cli instead of the Telegram Bot API.

## Quick Start

```bash
# one-time: register the dedicated account (see README "Registration")
npm install
npm start
```

## Architecture

```
Signal servers ⇄ signal-cli daemon (child process, owns the account + E2E crypto)
                    ⇅  JSON-RPC over UNIX socket (signal-client.ts)
                 Bridge (index.ts)
                    ⇅
                 Claude subprocess (claude-process.ts)
                    spawned with: claude -p --input-format stream-json --output-format stream-json --verbose --settings claude-settings.json
                    ⇅
                 PreToolUse hooks → permission-hook.sh → HTTP POST to IPC server (port 19276)
                    ⇅
                 Permission Handler (permission-handler.ts) → Signal message; user reacts to decide
```

### Source Files

- `src/index.ts` — Main entry: envelope routing, commands, attachments, typing indicator, chunked styled delivery
- `src/signal-client.ts` — Spawns `signal-cli daemon --socket`, JSON-RPC client, attachment path resolution, outgoing attachments as `data:` URIs
- `src/sandbox.ts` — bubblewrap command line that confines signal-cli
- `src/claude-process.ts` — Claude Code subprocess lifecycle, stream-json protocol (sets `SIGNAL_BRIDGE=1`)
- `src/permission-handler.ts` — HTTP IPC server on localhost:19276, reaction→decision mapping, AskUserQuestion via numbered text replies
- `src/permission-hook.sh` — Shell script called by Claude's PreToolUse hook, forwards to IPC server
- `src/markdown.ts` — Markdown → Signal plain text + textStyle ranges (BOLD/ITALIC/MONOSPACE/STRIKETHROUGH)
- `claude-settings.json` — Passed via `--settings`, configures the PreToolUse hook

### Key Technical Details

- **signal-cli**: native (GraalVM) build at `~/.local/bin/signal-cli` → `~/.local/opt/signal-cli`. Account data lives in `~/.local/share/signal-cli/`.
- **Message identity**: `send` returns a `timestamp`; reactions reference it via `targetSentTimestamp`. That's how permission reactions are routed back to pending requests.
- **Permissions via reactions**: 👍 allow · ✅ allow for session · ⭐ always allow · 👎/❌/🚫 deny. Skin-tone variants match by prefix.
- **AskUserQuestion**: options are sent as a numbered list; the user replies with a number (or `1,3` for multiSelect) or free text. Answers are returned to Claude via the deny+systemMessage trick (same as the Telegram bridge).
- **Text styling**: markdown is converted to plain text plus `textStyle` ranges (`start:length:STYLE`, UTF-16 offsets). Falls back to unstyled text if a styled send fails.
- **Chunking**: messages are split at 1800 chars on line boundaries (Signal's body limit is 2000); style ranges are rebased per chunk.
- **Typing indicator**: refreshed every 10s while Claude works (Signal's expires after ~15s).
- **Unauthorized senders are ignored silently** (no reply) to avoid advertising the bridge.
- **Env**: `SIGNAL_BRIDGE=1` is set in the Claude subprocess; all other `CLAUDE*` vars (except `CLAUDE_API_KEY`) are stripped to avoid nested-session errors.

## Images / Voice / Documents

- **Signal → Claude**: attachments are decrypted by signal-cli into `~/.local/share/signal-cli/attachments/`. The bridge copies them to `/tmp/signal_photo_*` (images, also passed as base64 blocks), `/tmp/signal_voice_*` (audio, passed as a path for the transcribe skill), `/tmp/signal_document_*_<name>` (everything else, passed as a path).
- **Claude → Signal**: `src/send-image.sh /path "caption"` and `src/send-voice.sh /path` POST to the IPC server. The bridge reads the file and hands it to signal-cli as a base64 `data:` URI (the sandboxed signal-cli cannot read paths outside its data dir).

## Commands

- `/new` — kill current Claude process, start fresh
- `/resume [id]` — resume a session (no arg: numbered picker, reply with a number)
- `/id` — show your number
- `/help` — commands + reaction legend

## Scheduled Messages / Cron Jobs

Same as the Telegram bridge but on port 19276 and with `recipient` instead of `chatId`:

```bash
curl -s localhost:19276/send-message -H @$HOME/.config/signal-claude-bridge/ipc-header \
  -H 'Content-Type: application/json' \
  -d '{"text": "your prompt", "recipient": "+1..."}'   # recipient optional, defaults to first ALLOWED_NUMBERS
```

## Config (.env)

- `SIGNAL_ACCOUNT` — the bridge's own Signal number (E.164, e.g. +12025551234)
- `ALLOWED_NUMBERS` — comma-separated numbers allowed to talk to it
- `PERMISSION_PORT` — IPC server port (default 19276; Telegram bridge uses 19275)
- `SIGNAL_CLI_PATH`, `SIGNAL_SOCKET` — optional overrides
- `SIGNAL_CLI_SANDBOX` — `0` runs signal-cli without the bwrap sandbox (default: sandboxed)

## systemd Service

- `systemctl --user status signal-claude-bridge`
- `systemctl --user restart signal-claude-bridge`
- `journalctl --user -u signal-claude-bridge -f`

## Known Issues

- Same headless-mode sensitive-file gate as the Telegram bridge: Claude Code auto-denies edits to `.zshrc`/`.env`-style files even after the hook allows them. Workaround: edit via Bash/Python.
- signal-cli daemon dying takes the bridge down with it (exit → systemd restart). Registration/rate-limit errors show up in `journalctl`.

## Security

- **IPC auth**: every request to the localhost IPC server (port 19276) must send `X-Bridge-Token`. The token is created on first start in `~/.config/signal-claude-bridge/ipc-token`, next to a ready-made header file `ipc-header` (both 600, dir 700). Send it with `curl -H @~/.config/signal-claude-bridge/ipc-header` so the token never appears in argv / `ps`. Requests whose `Host` is not `127.0.0.1:19276` or `localhost:19276` are rejected (DNS rebinding), as are bodies over 4 MB. This blocks web pages (CSRF) and other local users from injecting prompts.
- **Bridge-only permission rules**: "Always allow" rules live in `~/.config/signal-claude-bridge/permissions.json`, not in `~/.claude/settings.local.json`, so broad rules from interactive Claude use never silently apply to messages arriving by chat.
- **No "Always" for code-exec tools**: `Bash`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit` and `Agent` can be allowed once or for the session, never permanently. An "Always" on one of them is applied as "Session", and such entries in the permissions file are ignored.
- **Fails closed**: the hook denies on a missing token, timeout or any IPC error. Hook payloads are not logged (tool input can hold secrets).
- **Recipient allowlist**: `/send-message` and `/send-text` only deliver to allowlisted numbers.
- **Per-process session binding**: each spawned Claude process gets a random `BRIDGE_SESSION_TOKEN` (env), mapped to its sender. The hook and `send-image.sh`/`send-voice.sh` send it as `X-Bridge-Session` (via a bash process-substitution header, so it is not in argv). `/permission`, `/send-image` and `/send-voice` route by that binding, never by "whoever is active", and a reaction only counts from the sender the prompt was sent to. Requests without a valid token are denied (`/permission`) or refused with an error (`/send-*`).
- **Session grants are per Claude process**: ✅ (and ⭐ downgraded on Bash/Write/Edit/…) allows that tool only for the Claude process that asked, and the grant is dropped when that process exits or respawns. Other senders' processes are not covered. Persistent ⭐ rules (`permissions.json`) still apply everywhere.
- **Full input on every prompt**: the permission prompt shows the complete tool input (no truncation), split into numbered parts if long. Only the final part (the one with the reaction legend) accepts reactions, and it approves all parts. Bidi-override and zero-width characters are shown as `<U+XXXX>`.
- **signal-cli is sandboxed** (`src/sandbox.ts`): it runs under bubblewrap with no access to `$HOME` except its own data dir `~/.local/share/signal-cli` and the socket dir. It sees read-only `/usr` and the `/etc` files needed for DNS/TLS, a private `/tmp`, a clean environment and the network, with all capabilities dropped. A compromised signal-cli build can misuse the bot's Signal account but cannot read SSH keys, cloud credentials, `.env` or the IPC token. Startup fails if `bwrap` is missing (no silent fallback). Because of the sandbox, any path passed to signal-cli itself (e.g. `updateProfile --avatar`) must live under its data dir.
