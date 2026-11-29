# Signal Claude Bridge

A Signal bot that bridges messages to a persistent [Claude Code](https://docs.anthropic.com/en/docs/claude-code) subprocess, ported from [telegram-claude-bridge](../telegram-claude-bridge).

Signal has no bot API, so the bridge runs [signal-cli](https://github.com/AsamK/signal-cli) as a daemon (JSON-RPC over a UNIX socket) with a dedicated Signal account.

## Features

- **Markdown rendering** — Claude's markdown becomes native Signal text styles (bold, italic, monospace, strikethrough)
- **Interactive permissions via reactions** — react to the permission prompt:
  - 👍 Allow once · ✅ Allow for session · ⭐ Always allow · 👎 Deny
  - ⭐ is applied as ✅ for Bash/Write/Edit/Agent; rules live in `~/.config/signal-claude-bridge/permissions.json`
  - ✅ ("session") covers only the Claude process that asked and ends when it exits
- **AskUserQuestion support** — options arrive as a numbered list; reply with a number or free text
- **Image / voice / document support** in both directions
- **Per-sender sessions** — each allowed number gets its own persistent Claude subprocess
- **Cron injection** — `POST localhost:19276/send-message` (with `-H @~/.config/signal-claude-bridge/ipc-header`) feeds a prompt into the active session
- **Identity-aware** — sets `SIGNAL_BRIDGE=1` in the Claude subprocess

## Prerequisites

- Node.js v18+
- Claude Code CLI installed and authenticated
- signal-cli (native build): `~/.local/bin/signal-cli`
- A dedicated phone number for the bot (must receive one SMS or voice call)

## Registration (one-time)

1. Get a captcha token: open https://signalcaptchas.org/registration/generate.html, solve it, copy the `signalcaptcha://...` link (right-click "Open Signal" → copy link).

2. Register and verify:

```bash
signal-cli -a +1XXXXXXXXXX register --captcha 'signalcaptcha://...'
# receive the SMS code, then:
signal-cli -a +1XXXXXXXXXX verify 123456
# optional but recommended:
signal-cli -a +1XXXXXXXXXX updateProfile --given-name Clank
```

If SMS fails (e.g. VoIP number), add `--voice` to `register` for a phone call.

3. Fill in `.env`:

```bash
SIGNAL_ACCOUNT=+1XXXXXXXXXX      # the bot's number
ALLOWED_NUMBERS=+1YYYYYYYYYY     # your number
PERMISSION_PORT=19276
```

## Run

```bash
npm install
npm start                        # or: systemctl --user enable --now signal-claude-bridge
```

Send a message from your phone to the bot's number — Claude answers. `/help` lists commands.

## Architecture

```
Signal servers ⇄ signal-cli daemon (owns the account, E2E crypto)
                    ⇅  JSON-RPC / UNIX socket
                 Bridge (index.ts)
                    ⇅  stream-json on stdin/stdout
                 claude -p subprocess
                    ⇅
                 PreToolUse hook → permission-hook.sh → HTTP IPC (19276)
                    ⇅
                 Permission prompt in Signal → emoji reaction decides
```

See `CLAUDE.md` for source-file map and technical details.

## License

ISC
