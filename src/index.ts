import "dotenv/config";
import { randomUUID } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { ClaudeProcess } from "./claude-process.js";
import { SignalClient, SignalEnvelope, SignalAttachment } from "./signal-client.js";
import {
  PermissionHandler,
  PermissionRequest,
  PermissionDecision,
  PERMISSION_LEGEND,
} from "./permission-handler.js";
import { markdownToSignalText, SignalText } from "./markdown.js";

// --- Config ---
const SIGNAL_ACCOUNT = process.env.SIGNAL_ACCOUNT!;
const ALLOWED_NUMBERS = new Set(
  (process.env.ALLOWED_NUMBERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
const PERMISSION_PORT = parseInt(process.env.PERMISSION_PORT || "19276", 10);
const SIGNAL_CLI_PATH =
  process.env.SIGNAL_CLI_PATH || path.join(os.homedir(), ".local", "bin", "signal-cli");
const SIGNAL_SOCKET =
  process.env.SIGNAL_SOCKET ||
  path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "signal-claude-bridge", "socket");

if (!SIGNAL_ACCOUNT) {
  console.error("[bot] SIGNAL_ACCOUNT is not set — add it to .env (e.g. +12025551234)");
  process.exit(1);
}

// --- State ---
const claudeProcesses = new Map<string, ClaudeProcess>();
// Per-sender message queue to prevent concurrent sends
const chatLocks = new Map<string, Promise<void>>();
// Track last session ID per sender for /resume
const lastSessionIds = new Map<string, string>();
// /resume pickers awaiting a numeric reply: sender -> session ids
const pendingResumePicks = new Map<string, string[]>();

const signal = new SignalClient(SIGNAL_ACCOUNT, SIGNAL_CLI_PATH, SIGNAL_SOCKET);

function withChatLock(sender: string, fn: () => Promise<void>): Promise<void> {
  const prev = chatLocks.get(sender) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  chatLocks.set(sender, next);
  return next;
}

function isAllowed(sender: string): boolean {
  if (ALLOWED_NUMBERS.size === 0) return false;
  return ALLOWED_NUMBERS.has(sender);
}

function getOrSpawnClaude(sender: string, resumeSessionId?: string): ClaudeProcess {
  let cp = claudeProcesses.get(sender);
  if (cp && cp.isRunning && !resumeSessionId) return cp;

  if (cp && cp.isRunning) {
    const sid = cp.getSessionId();
    if (sid) lastSessionIds.set(sender, sid);
    cp.kill();
  }

  cp = new ClaudeProcess();
  claudeProcesses.set(sender, cp);

  // Each process gets its own token: its IPC requests route to this sender
  // only, and its "session" grants die with it.
  const sessionToken = randomUUID();
  permissionHandler.registerSession(sessionToken, sender);

  cp.on("exit", () => {
    permissionHandler.unregisterSession(sessionToken);
    const sid = cp!.getSessionId();
    if (sid) lastSessionIds.set(sender, sid);
    console.log(`[bot] Claude process for ${sender} exited (session: ${sid})`);
  });

  cp.spawn(resumeSessionId, sessionToken);
  return cp;
}

/**
 * Async iterator over Claude's text output for one turn, completing on the
 * result event. Mirrors the Telegram bridge implementation.
 */
function streamClaude(claude: ClaudeProcess): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]() {
      let finished = false;
      let resolveNext: ((value: IteratorResult<string>) => void) | null = null;
      const pending: string[] = [];

      const onEvent = (event: Record<string, unknown>) => {
        if (event.type === "assistant") {
          const msg = event.message as {
            content?: Array<{ type: string; text?: string }>;
          } | undefined;
          if (msg?.content) {
            for (const block of msg.content) {
              if (block.type === "text" && block.text) {
                if (resolveNext) {
                  const r = resolveNext;
                  resolveNext = null;
                  r({ value: block.text, done: false });
                } else {
                  pending.push(block.text);
                }
              }
            }
          }
        } else if (event.type === "result") {
          finished = true;
          const result = event as Record<string, unknown>;
          if (result.is_error === true) {
            const errText = (result.error as string) || (result.result as string) || "An error occurred.";
            if (resolveNext) {
              const r = resolveNext;
              resolveNext = null;
              r({ value: errText, done: false });
            } else {
              pending.push(errText);
            }
          }
          if (resolveNext) {
            const r = resolveNext;
            resolveNext = null;
            r({ value: undefined as unknown as string, done: true });
          }
        }
      };

      const onExit = () => {
        finished = true;
        if (resolveNext) {
          const r = resolveNext;
          resolveNext = null;
          if (pending.length === 0) {
            r({ value: undefined as unknown as string, done: true });
          }
        }
      };

      claude.on("event", onEvent);
      claude.once("exit", onExit);

      return {
        next(): Promise<IteratorResult<string>> {
          if (pending.length > 0) {
            return Promise.resolve({ value: pending.shift()!, done: false });
          }
          if (finished) {
            claude.removeListener("event", onEvent);
            claude.removeListener("exit", onExit);
            return Promise.resolve({ value: undefined as unknown as string, done: true });
          }
          return new Promise((resolve) => {
            resolveNext = resolve;
          });
        },
        return(): Promise<IteratorResult<string>> {
          claude.removeListener("event", onEvent);
          claude.removeListener("exit", onExit);
          return Promise.resolve({ value: undefined as unknown as string, done: true });
        },
      };
    },
  };
}

// Signal shows long bodies as "read more"; keep each prompt part well under that.
const PROMPT_CHUNK = 1800;

/** Render tool input for the prompt, in full (no truncation). */
function formatToolInput(toolInput: unknown): string {
  if (typeof toolInput !== "object" || toolInput === null) return String(toolInput);
  return Object.entries(toolInput)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`)
    .join("\n");
}

/** Make bidi-override and zero-width characters visible so they cannot hide text. */
function escapeInvisible(s: string): string {
  return s.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`);
}

// --- Permission Handler ---
const permissionHandler = new PermissionHandler(
  PERMISSION_PORT,
  async (request: PermissionRequest): Promise<number> => {
    // Route to the sender whose Claude process asked (bound by session token).
    const recipient = request.recipient;

    // Show the COMPLETE input: an approval authorizes exactly what was shown.
    const fullInput = escapeInvisible(formatToolInput(request.toolInput));
    const header = `Permission Request\n\nTool: ${request.toolName}\n\n`;
    const parts: string[] = [];
    for (let i = 0; i < fullInput.length; i += PROMPT_CHUNK) parts.push(fullInput.slice(i, i + PROMPT_CHUNK));
    if (parts.length === 0) parts.push("");
    const n = parts.length;
    // Earlier chunks are informational; only the final one (with the legend)
    // is registered for reactions.
    for (let i = 0; i < n - 1; i++) {
      await signal.send(recipient, (i === 0 ? header : "") + parts[i] + `\n\n(part ${i + 1}/${n}, continued)`);
    }
    const last = (n === 1 ? header : "") + parts[n - 1] + (n > 1 ? `\n\n(part ${n}/${n}; react to THIS message, it approves all ${n} parts)` : "");
    return signal.send(recipient, `${last}\n\n${PERMISSION_LEGEND}`);
  }
);

// --- Message delivery ---

// Signal's message body limit is 2000 chars (longer bodies get rejected or
// converted to long-text attachments by clients). Chunk with headroom.
const SIGNAL_MAX_LEN = 1800;

// Split converted Signal text into chunks on line boundaries, rebasing the
// style ranges into each chunk's coordinates.
function chunkSignalText(st: SignalText, maxLen = SIGNAL_MAX_LEN): SignalText[] {
  if (st.text.length <= maxLen) return [st];
  const chunks: SignalText[] = [];
  let start = 0;
  while (start < st.text.length) {
    let end = Math.min(start + maxLen, st.text.length);
    let skipNewline = false;
    if (end < st.text.length) {
      const nl = st.text.lastIndexOf("\n", end);
      if (nl > start) {
        end = nl;
        skipNewline = true;
      }
    }
    const styles: string[] = [];
    for (const s of st.styles) {
      const [ss, ls, style] = s.split(":");
      const s0 = parseInt(ss, 10);
      const e0 = s0 + parseInt(ls, 10);
      const cs = Math.max(s0, start);
      const ce = Math.min(e0, end);
      if (ce > cs) styles.push(`${cs - start}:${ce - cs}:${style}`);
    }
    chunks.push({ text: st.text.slice(start, end), styles });
    start = skipNewline ? end + 1 : end;
  }
  return chunks;
}

// Deliver plain markdown as one or more styled Signal messages. Never throws —
// send failures are logged and swallowed so a delivery problem can't wedge the
// per-sender lock.
async function deliverMarkdown(recipient: string, plain: string): Promise<void> {
  const converted = markdownToSignalText(plain);
  for (const chunk of chunkSignalText(converted)) {
    try {
      await signal.send(recipient, chunk.text, { textStyles: chunk.styles });
    } catch (err) {
      console.error("[bot] styled send failed, retrying plain:", (err as Error).message);
      await signal.send(recipient, chunk.text).catch((e) => {
        console.error("[bot] plain send also failed:", (e as Error).message);
      });
    }
  }
}

// --- Claude interaction ---
async function handleClaudeInteraction(
  sender: string,
  text: string,
  images?: Array<{ base64: string; mediaType: string }>,
): Promise<void> {
  withChatLock(sender, async () => {
    try {
      const claude = getOrSpawnClaude(sender);
      claude.sendMessage(text, images);

      // Signal typing indicators expire after ~15s; refresh while Claude works
      await signal.sendTyping(sender);
      const typing = setInterval(() => {
        signal.sendTyping(sender);
      }, 10_000);

      let fullText = "";
      try {
        for await (const chunk of streamClaude(claude)) {
          fullText += chunk;
        }
      } finally {
        clearInterval(typing);
        signal.sendTyping(sender, true);
      }

      if (fullText.trim()) {
        await deliverMarkdown(sender, fullText);
      } else {
        await signal.send(sender, "(No response from Claude)").catch(() => {});
      }
    } catch (err) {
      console.error("[bot] Error in Claude interaction:", err);
      await signal.send(sender, "Error processing message.").catch(() => {});
    }
  });
}

// --- Attachments ---

const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};

interface ProcessedAttachments {
  images: Array<{ base64: string; mediaType: string }>;
  notes: string[];
}

async function processAttachments(attachments: SignalAttachment[]): Promise<ProcessedAttachments> {
  const images: Array<{ base64: string; mediaType: string }> = [];
  const notes: string[] = [];

  for (const att of attachments) {
    const srcPath = signal.resolveAttachmentPath(att);
    if (!srcPath) {
      console.error("[bot] could not resolve attachment on disk:", att.id, att.contentType);
      continue;
    }
    const contentType = att.contentType || "application/octet-stream";

    if (IMAGE_TYPES[contentType]) {
      const ext = IMAGE_TYPES[contentType];
      const dest = `/tmp/signal_photo_${Date.now()}.${ext}`;
      await copyFile(srcPath, dest);
      console.log(`[bot] saved photo to ${dest}`);
      const buffer = await readFile(srcPath);
      images.push({ base64: buffer.toString("base64"), mediaType: contentType });
    } else if (contentType.startsWith("audio/")) {
      const ext = contentType.split("/")[1]?.split(";")[0] || "ogg";
      const dest = `/tmp/signal_voice_${Date.now()}.${ext}`;
      await copyFile(srcPath, dest);
      notes.push(`[Voice message received at ${dest}]`);
    } else {
      const safeName = att.filename
        ? att.filename.replace(/[^A-Za-z0-9._-]/g, "_")
        : `document.${contentType.split("/")[1]?.split(";")[0] || "bin"}`;
      const dest = `/tmp/signal_document_${Date.now()}_${safeName}`;
      await copyFile(srcPath, dest);
      notes.push(`[Document received at ${dest}]`);
    }
  }

  return { images, notes };
}

// --- Commands ---

async function getRecentSessions(): Promise<Array<{ sid: string; display: string; timestamp: number }>> {
  const { readdir, stat, open } = await import("node:fs/promises");
  const home = process.env.HOME || "/home/varant";
  const projectDir = `${home}/.claude/projects/-home-varant`;

  const files = await readdir(projectDir);
  const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));

  const sessions: Array<{ sid: string; display: string; timestamp: number }> = [];
  for (const file of jsonlFiles) {
    const filePath = `${projectDir}/${file}`;
    try {
      const fileStat = await stat(filePath);
      const fh = await open(filePath, "r");
      const firstLine = (await fh.readFile("utf-8")).split("\n")[0];
      await fh.close();
      if (!firstLine) continue;
      const entry = JSON.parse(firstLine);
      const sid = entry.sessionId || file.replace(".jsonl", "");
      const display = entry.content || entry.display || "(no message)";
      sessions.push({ sid, display, timestamp: fileStat.mtimeMs });
    } catch {
      continue;
    }
  }

  return sessions.sort((a, b) => b.timestamp - a.timestamp).slice(0, 8);
}

async function handleCommand(sender: string, text: string): Promise<void> {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ");

  switch (cmd) {
    case "/new": {
      const existing = claudeProcesses.get(sender);
      if (existing) {
        const sid = existing.getSessionId();
        if (sid) lastSessionIds.set(sender, sid);
        existing.kill();
        claudeProcesses.delete(sender);
      }
      permissionHandler.clearSessionRules();
      pendingResumePicks.delete(sender);
      await signal.send(sender, "Session cleared. Send a message to start a new one.");
      break;
    }

    case "/resume": {
      const existing = claudeProcesses.get(sender);
      if (arg) {
        if (existing) {
          existing.kill();
          claudeProcesses.delete(sender);
        }
        permissionHandler.clearSessionRules();
        await signal.send(sender, `Resuming session: ${arg}`);
        getOrSpawnClaude(sender, arg);
        return;
      }
      try {
        const sessions = await getRecentSessions();
        if (sessions.length === 0) {
          await signal.send(sender, "No sessions found.");
          return;
        }
        const lines = ["Pick a session to resume (reply with a number):", ""];
        sessions.forEach((s, i) => {
          const date = new Date(s.timestamp);
          const ts = date.toLocaleDateString("en-US", {
            month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
          });
          const msg = s.display.length > 60 ? s.display.slice(0, 60) + "…" : s.display;
          lines.push(`${i + 1}. [${ts}] ${msg}`);
        });
        pendingResumePicks.set(sender, sessions.map((s) => s.sid));
        await signal.send(sender, lines.join("\n"));
      } catch (err) {
        console.error("[bot] Error listing sessions:", err);
        await signal.send(sender, "Failed to list sessions.");
      }
      break;
    }

    case "/id":
      await signal.send(sender, `Your number: ${sender}`);
      break;

    case "/help":
      await signal.send(
        sender,
        [
          "Commands:",
          "/new — fresh Claude session",
          "/resume [id] — resume a previous session",
          "/id — show your number",
          "",
          `Permission prompts — ${PERMISSION_LEGEND}`,
        ].join("\n")
      );
      break;

    default:
      await signal.send(sender, `Unknown command: ${cmd}. Try /help.`);
  }
}

// --- Envelope routing ---

async function onEnvelope(envelope: SignalEnvelope): Promise<void> {
  // Senders with phone-number-privacy enabled only expose their ACI UUID, so
  // the allowlist accepts numbers and UUIDs. Reply to whichever id matched.
  const ids = [envelope.sourceNumber, envelope.sourceUuid, envelope.source].filter(
    (s): s is string => Boolean(s)
  );
  const dm = envelope.dataMessage;
  if (ids.length === 0 || !dm) return;

  const sender = ids.find((id) => isAllowed(id));
  if (!sender) {
    // Don't reply — no need to advertise the bridge to strangers
    console.log(`[bot] ignoring message from unauthorized sender ${ids.join(" / ")}`);
    return;
  }

  // Reactions → permission decisions
  if (dm.reaction) {
    const { emoji, targetSentTimestamp, isRemove } = dm.reaction;
    // Only the sender the prompt was sent to can resolve it.
    const decision = permissionHandler.resolveByReaction(targetSentTimestamp, emoji, isRemove, sender);
    if (decision) {
      const labels: Record<PermissionDecision, string> = {
        allow: "Allowed",
        allowSession: "Allowed (session)",
        alwaysAllow: "Always allowed",
        deny: "Denied",
      };
      await signal.send(sender, labels[decision]).catch(() => {});
    } else if (!isRemove) {
      console.log(`[bot] unmatched reaction ${emoji} on ${targetSentTimestamp}`);
    }
    return;
  }

  const text = (dm.message || "").trim();
  const attachments = dm.attachments || [];

  if (!text && attachments.length === 0) return;

  // Commands
  if (text.startsWith("/")) {
    await handleCommand(sender, text);
    return;
  }

  // Numeric reply to a pending /resume picker
  const resumeList = pendingResumePicks.get(sender);
  if (resumeList && /^\d+$/.test(text)) {
    pendingResumePicks.delete(sender);
    const idx = parseInt(text, 10) - 1;
    if (idx >= 0 && idx < resumeList.length) {
      const sid = resumeList[idx];
      const existing = claudeProcesses.get(sender);
      if (existing) {
        existing.kill();
        claudeProcesses.delete(sender);
      }
      permissionHandler.clearSessionRules();
      await signal.send(sender, `Resuming session: ${sid}`);
      getOrSpawnClaude(sender, sid);
    } else {
      await signal.send(sender, "No such session number.");
    }
    return;
  }
  pendingResumePicks.delete(sender);

  // Reply to an active AskUserQuestion?
  if (text && (await permissionHandler.handlePossibleAskReply(sender, text))) {
    return;
  }

  // Attachments (images to Claude as image blocks; audio/docs as file paths)
  if (attachments.length > 0) {
    try {
      const { images, notes } = await processAttachments(attachments);
      const parts = [...notes];
      if (text) parts.push(text);
      else if (images.length > 0 && parts.length === 0) parts.push("Describe this image.");
      await handleClaudeInteraction(sender, parts.join(" "), images.length > 0 ? images : undefined);
    } catch (err) {
      console.error("[bot] Error processing attachments:", err);
      await signal.send(sender, "Failed to process attachment.").catch(() => {});
    }
    return;
  }

  await handleClaudeInteraction(sender, text);
}

// --- Start ---
async function main() {
  await permissionHandler.start();

  // Image/voice go to the sender bound to the requesting Claude process.
  permissionHandler.setSendImageHandler(async (recipient, imagePath, caption) => {
    if (!ALLOWED_NUMBERS.has(recipient)) throw new Error("Session sender is not in ALLOWED_NUMBERS");
    await signal.send(recipient, caption || "", { attachments: [imagePath] });
    console.log("[bot] sent image to", recipient, ":", imagePath);
  });

  permissionHandler.setSendVoiceHandler(async (recipient, voicePath) => {
    if (!ALLOWED_NUMBERS.has(recipient)) throw new Error("Session sender is not in ALLOWED_NUMBERS");
    await signal.send(recipient, "", { attachments: [voicePath] });
    console.log("[bot] sent voice to", recipient, ":", voicePath);
  });

  permissionHandler.setSendMessageHandler(async (recipient, text) => {
    const target = recipient || [...ALLOWED_NUMBERS][0];
    if (!target) throw new Error("No allowed number configured");
    if (!ALLOWED_NUMBERS.has(target)) throw new Error("Recipient is not in ALLOWED_NUMBERS");
    return signal.send(target, text);
  });

  // Inject message handler for cron jobs / external triggers
  permissionHandler.setInjectMessageHandler(async (text, recipient?) => {
    const target = recipient || [...ALLOWED_NUMBERS][0];
    if (!target) throw new Error("No allowed number configured");
    if (!ALLOWED_NUMBERS.has(target)) throw new Error("Recipient is not in ALLOWED_NUMBERS");
    console.log(`[bot] injected message for ${target}: ${text.slice(0, 80)}...`);
    handleClaudeInteraction(target, text);
  });

  signal.on("envelope", (envelope: SignalEnvelope) => {
    onEnvelope(envelope).catch((err) => {
      console.error("[bot] envelope handler error:", err);
    });
  });

  signal.on("exit", () => {
    // systemd restarts us; a dead daemon means no Signal connectivity anyway
    console.error("[bot] signal-cli daemon died — exiting for restart");
    shutdown(1);
  });

  console.log("[bot] Starting signal-cli daemon...");
  await signal.start();
  console.log(`[bot] Bridge is running as ${SIGNAL_ACCOUNT}`);
}

function shutdown(code: number): void {
  signal.stop();
  permissionHandler.stop();
  for (const [, cp] of claudeProcesses) {
    cp.kill();
  }
  process.exit(code);
}

process.on("SIGINT", () => {
  console.log("\n[bot] Shutting down...");
  shutdown(0);
});
process.on("SIGTERM", () => {
  shutdown(0);
});

main().catch((err) => {
  console.error("[bot] Fatal error:", err);
  process.exit(1);
});
