import http from "http";
import fs from "fs";
import { v4 as uuidv4 } from "uuid";
import {
  MAX_BODY_BYTES,
  NEVER_ALWAYS,
  isAuthorizedRequest,
  loadAllowRules,
  loadOrCreateToken,
  saveAllowRule,
} from "./ipc-security.js";

export interface PermissionRequest {
  id: string;
  toolName: string;
  toolInput: unknown;
  rawBody: string;
  /** Sender whose Claude process made the request (from its session token). */
  recipient: string;
  /** Session token of that Claude process; session grants are scoped to it. */
  sessionToken: string;
}

/** Header carrying the per-Claude-process session token (see registerSession). */
export const SESSION_HEADER = "x-bridge-session";

export type PermissionDecision = "allow" | "allowSession" | "alwaysAllow" | "deny";

interface PendingPermission {
  request: PermissionRequest;
  resolve: (decision: { allow: boolean; updatedInput?: Record<string, unknown>; systemMessage?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Sends a permission prompt to Signal and returns the sent-message timestamp
 * so reactions on it can be routed back to this request.
 */
type SendPermissionPrompt = (request: PermissionRequest) => Promise<number>;

export type SendImageHandler = (recipient: string, imagePath: string, caption?: string) => Promise<void>;

export type SendVoiceHandler = (recipient: string, voicePath: string) => Promise<void>;

export type InjectMessageHandler = (text: string, recipient?: string) => Promise<void>;

/** Sends a plain text message to a recipient, returns the sent timestamp. */
export type SendMessageHandler = (recipient: string, text: string) => Promise<number>;

// --- AskUserQuestion types ---

interface AskOption {
  label: string;
  description?: string;
}

interface AskQuestion {
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
}

interface AskSession {
  requestId: string;
  recipient: string;
  questions: AskQuestion[];
  currentIndex: number;
  answers: Record<string, string>;
}

// Signal reaction emoji → permission decision. Skin-tone variants of 👍/👎
// are matched by prefix in decisionForEmoji.
const EMOJI_DECISIONS: Array<[string, PermissionDecision]> = [
  ["\u{1F44D}", "allow"],        // 👍
  ["✅", "allowSession"],    // ✅
  ["⭐", "alwaysAllow"],     // ⭐
  ["\u{1F31F}", "alwaysAllow"],  // 🌟
  ["\u{1F44E}", "deny"],         // 👎
  ["❌", "deny"],            // ❌
  ["\u{1F6AB}", "deny"],         // 🚫
];

export function decisionForEmoji(emoji: string): PermissionDecision | null {
  for (const [prefix, decision] of EMOJI_DECISIONS) {
    if (emoji.startsWith(prefix)) return decision;
  }
  return null;
}

export const PERMISSION_LEGEND = "React: \u{1F44D} allow · ✅ session · ⭐ always · \u{1F44E} deny";

export class PermissionHandler {
  private server: http.Server;
  private pending = new Map<string, PendingPermission>();
  // Sent-message timestamp of each permission prompt → request id
  private promptTimestamps = new Map<number, string>();
  private sendPrompt: SendPermissionPrompt;
  private sendImage: SendImageHandler | null = null;
  private sendVoice: SendVoiceHandler | null = null;
  private injectMessage: InjectMessageHandler | null = null;
  private sendMsg: SendMessageHandler | null = null;
  private port: number;
  private timeoutMs = 120_000;
  // "Session" grants, scoped to the Claude process (session token) that was
  // approved; dropped when that process exits. Persistent "Always" rules are
  // kept separately.
  private sessionRules = new Map<string, Set<string>>();
  private alwaysRules = new Set<string>();
  private ipcToken: string;
  // Per-Claude-process session token -> the sender that process belongs to.
  // Requests are routed by this binding, never by "whoever is active".
  private sessions = new Map<string, string>();

  // AskUserQuestion state, keyed by recipient number
  private askSessions = new Map<string, AskSession>();

  constructor(port: number, sendPrompt: SendPermissionPrompt) {
    this.port = port;
    this.sendPrompt = sendPrompt;
    this.ipcToken = loadOrCreateToken();
    this.loadAlwaysAllowRules();

    this.server = http.createServer((req, res) => {
      if (!isAuthorizedRequest(req, this.ipcToken, this.port)) {
        res.writeHead(403);
        res.end("Forbidden");
        req.resume();
        return;
      }
      let received = 0;
      req.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_BODY_BYTES) {
          res.writeHead(413);
          res.end("Payload too large");
          req.destroy();
        }
      });
      if (req.method === "POST" && req.url === "/permission") {
        this.handlePermissionRequest(req, res);
      } else if (req.method === "POST" && req.url === "/send-image") {
        this.handleSendImage(req, res);
      } else if (req.method === "POST" && req.url === "/send-voice") {
        this.handleSendVoice(req, res);
      } else if (req.method === "POST" && req.url === "/send-message") {
        this.handleInjectMessage(req, res);
      } else if (req.method === "POST" && req.url === "/send-text") {
        this.handleSendText(req, res);
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });
  }

  setSendImageHandler(handler: SendImageHandler): void {
    this.sendImage = handler;
  }

  setSendVoiceHandler(handler: SendVoiceHandler): void {
    this.sendVoice = handler;
  }

  setInjectMessageHandler(handler: InjectMessageHandler): void {
    this.injectMessage = handler;
  }

  setSendMessageHandler(handler: SendMessageHandler): void {
    this.sendMsg = handler;
  }

  /** Bind a Claude process's session token to its sender. */
  registerSession(token: string, recipient: string): void {
    this.sessions.set(token, recipient);
  }

  /** Forget a Claude process: its routing binding and its session grants. */
  unregisterSession(token: string): void {
    this.sessions.delete(token);
    this.sessionRules.delete(token);
  }

  private bindingForRequest(req: http.IncomingMessage): { token: string; recipient: string } | undefined {
    const token = req.headers[SESSION_HEADER];
    if (typeof token !== "string") return undefined;
    const recipient = this.sessions.get(token);
    return recipient ? { token, recipient } : undefined;
  }

  // Tools that should always prompt the user regardless of rules
  // (e.g. ExitPlanMode requires reviewing the plan each time)
  private static ALWAYS_PROMPT = new Set(["ExitPlanMode"]);

  private loadAlwaysAllowRules(): void {
    for (const rule of loadAllowRules()) this.alwaysRules.add(rule);
    if (this.alwaysRules.size > 0) {
      console.log("[permission] loaded always-allow rules:", [...this.alwaysRules]);
    }
  }

  private isAutoAllowed(toolName: string, sessionToken: string): boolean {
    if (PermissionHandler.ALWAYS_PROMPT.has(toolName)) return false;
    return this.alwaysRules.has(toolName) || (this.sessionRules.get(sessionToken)?.has(toolName) ?? false);
  }

  private addAlwaysAllow(toolName: string): void {
    try {
      saveAllowRule(toolName);
      console.log("[permission] added always-allow rule for:", toolName);
    } catch (err) {
      console.error("[permission] failed to save always-allow rule:", err);
    }
  }

  clearSessionRules(): void {
    this.sessionRules.clear();
    this.alwaysRules.clear();
    this.loadAlwaysAllowRules();
    console.log("[permission] session rules cleared (always-allow rules reloaded)");
  }

  private handlePermissionRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const binding = this.bindingForRequest(req);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        // Fail closed: a request we cannot attribute to a bridge-spawned Claude
        // process gets no prompt, no auto-allow, and no routing guess.
        if (!binding) {
          console.log("[permission] denied unbound request (no valid session token)");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "Request is not bound to a bridge Claude session",
            },
          }));
          return;
        }
        const parsed = JSON.parse(body);
        const id = uuidv4();

        const toolName =
          parsed.tool_name ||
          parsed.toolName ||
          parsed.tool?.name ||
          "unknown tool";
        const toolInput =
          parsed.tool_input ||
          parsed.toolInput ||
          parsed.tool?.input ||
          parsed.input ||
          {};

        if (this.isAutoAllowed(toolName, binding.token)) {
          console.log("[permission] auto-allowed by session rule:", toolName);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              permissionDecisionReason: "Auto-allowed by session rule",
            },
          }));
          return;
        }

        const request: PermissionRequest = {
          id, toolName, toolInput, rawBody: body,
          recipient: binding.recipient, sessionToken: binding.token,
        };
        console.log("[permission] new request id:", id, "tool:", toolName);

        const decisionPromise = new Promise<{ allow: boolean; updatedInput?: Record<string, unknown>; systemMessage?: string }>(
          (resolve) => {
            const timer = setTimeout(() => {
              this.pending.delete(id);
              resolve({ allow: false });
            }, this.timeoutMs);

            this.pending.set(id, { request, resolve, timer });
          }
        );

        // For AskUserQuestion, show interactive question flow instead
        if (toolName === "AskUserQuestion") {
          await this.handleAskUserQuestion(id, request, toolInput);
        } else {
          const timestamp = await this.sendPrompt(request);
          if (timestamp) this.promptTimestamps.set(timestamp, id);
        }

        const decision = await decisionPromise;

        const hookOutput = decision.allow
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow" as const,
                permissionDecisionReason: "Approved by user via Signal",
                ...(decision.updatedInput && { updatedInput: decision.updatedInput }),
              },
              ...(decision.systemMessage && { systemMessage: decision.systemMessage }),
            }
          : {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny" as const,
                permissionDecisionReason: decision.systemMessage || "Denied by user via Signal",
              },
              ...(decision.systemMessage && { systemMessage: decision.systemMessage }),
            };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(hookOutput));
      } catch (err) {
        console.error("[permission] error handling request:", err);
        res.writeHead(500);
        res.end(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: "Internal error",
            },
          })
        );
      }
    });
  }

  /**
   * Resolve a permission from a Signal reaction. Returns the decision applied,
   * or null if the reaction didn't target a pending prompt / isn't mapped.
   */
  resolveByReaction(targetSentTimestamp: number, emoji: string, isRemove: boolean | undefined, reactor: string): PermissionDecision | null {
    if (isRemove) return null;
    const requestId = this.promptTimestamps.get(targetSentTimestamp);
    if (!requestId) return null;
    const decision = decisionForEmoji(emoji);
    if (!decision) return null;
    const applied = this.resolvePermission(requestId, decision, reactor);
    if (!applied) return null;
    this.promptTimestamps.delete(targetSentTimestamp);
    return applied;
  }

  // --- AskUserQuestion handling ---

  private async handleAskUserQuestion(
    requestId: string,
    request: PermissionRequest,
    toolInput: unknown,
  ): Promise<void> {
    const input = toolInput as { questions?: AskQuestion[] };
    const questions = input.questions;

    const fallback = async () => {
      const timestamp = await this.sendPrompt(request);
      if (timestamp) this.promptTimestamps.set(timestamp, requestId);
    };

    if (!questions || questions.length === 0 || !this.sendMsg) {
      await fallback();
      return;
    }

    const session: AskSession = {
      requestId,
      recipient: request.recipient,
      questions,
      currentIndex: 0,
      answers: {},
    };
    this.askSessions.set(session.recipient, session);

    await this.sendCurrentQuestion(session);
  }

  private formatQuestion(session: AskSession): string {
    const q = session.questions[session.currentIndex];
    const lines: string[] = [];
    if (session.questions.length > 1) {
      lines.push(`Question ${session.currentIndex + 1}/${session.questions.length}`);
    }
    if (q.header) lines.push(q.header);
    lines.push("", q.question, "");
    q.options.forEach((opt, i) => {
      lines.push(`${i + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ""}`);
    });
    lines.push("");
    lines.push(
      q.multiSelect
        ? "Reply with numbers (e.g. 1,3) or your own answer."
        : "Reply with a number or your own answer."
    );
    return lines.join("\n");
  }

  private async sendCurrentQuestion(session: AskSession): Promise<void> {
    if (this.sendMsg) {
      await this.sendMsg(session.recipient, this.formatQuestion(session));
    }
  }

  /**
   * Feed an incoming text message into an active AskUserQuestion session.
   * Returns true if the message was consumed as an answer.
   */
  async handlePossibleAskReply(sender: string, text: string): Promise<boolean> {
    const session = this.askSessions.get(sender);
    if (!session) return false;

    const q = session.questions[session.currentIndex];
    const trimmed = text.trim();

    let answer: string;
    if (/^\d+([\s,]+\d+)*$/.test(trimmed)) {
      const indices = trimmed.split(/[\s,]+/).map((n) => parseInt(n, 10) - 1);
      const labels = indices
        .filter((i) => i >= 0 && i < q.options.length)
        .map((i) => q.options[i].label);
      if (labels.length === 0) {
        if (this.sendMsg) {
          await this.sendMsg(sender, `No matching option. ${q.multiSelect ? "Reply with numbers (e.g. 1,3)" : `Reply with 1-${q.options.length}`} or your own answer.`);
        }
        return true;
      }
      answer = q.multiSelect ? labels.join(", ") : labels[0];
    } else {
      // Free-text answer
      answer = trimmed;
    }

    session.answers[q.question] = answer;
    session.currentIndex++;

    if (session.currentIndex < session.questions.length) {
      await this.sendCurrentQuestion(session);
      return true;
    }

    // All questions answered — deny the tool (AskUserQuestion UI doesn't work
    // in headless mode) but pass the answers via systemMessage so Claude
    // receives them.
    this.askSessions.delete(sender);

    const pending = this.pending.get(session.requestId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(session.requestId);

      const answersFormatted = Object.entries(session.answers)
        .map(([question, a]) => `"${question}" = "${a}"`)
        .join("\n");

      pending.resolve({
        allow: false,
        systemMessage: `The user answered your questions via Signal (AskUserQuestion is not supported in headless mode, but the answers were collected successfully):\n${answersFormatted}\n\nProceed using these answers.`,
      });
    }

    return true;
  }

  hasActiveAskSession(sender: string): boolean {
    return this.askSessions.has(sender);
  }

  // --- IPC endpoints ---

  private handleSendImage(req: http.IncomingMessage, res: http.ServerResponse): void {
    const binding = this.bindingForRequest(req);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { path: imagePath, caption } = JSON.parse(body);
        if (!imagePath || !fs.existsSync(imagePath)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "File not found: " + imagePath }));
          return;
        }
        if (!this.sendImage) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No image handler registered" }));
          return;
        }
        if (!binding) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not bound to a bridge Claude session; nothing was sent" }));
          return;
        }
        await this.sendImage(binding.recipient, imagePath, caption);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error("[permission] error sending image:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  }

  private handleSendVoice(req: http.IncomingMessage, res: http.ServerResponse): void {
    const binding = this.bindingForRequest(req);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { path: voicePath } = JSON.parse(body);
        if (!voicePath || !fs.existsSync(voicePath)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "File not found: " + voicePath }));
          return;
        }
        if (!this.sendVoice) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No voice handler registered" }));
          return;
        }
        if (!binding) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not bound to a bridge Claude session; nothing was sent" }));
          return;
        }
        await this.sendVoice(binding.recipient, voicePath);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error("[permission] error sending voice:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  }

  private handleSendText(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { text, recipient } = JSON.parse(body);
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing 'text' field" }));
          return;
        }
        if (!this.sendMsg) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No send-message handler registered" }));
          return;
        }
        await this.sendMsg(recipient || "", text);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error("[permission] error sending text:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  }

  private handleInjectMessage(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { text, recipient } = JSON.parse(body);
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing 'text' field" }));
          return;
        }
        if (!this.injectMessage) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No message handler registered" }));
          return;
        }
        await this.injectMessage(text, recipient);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error("[permission] error injecting message:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
    });
  }

  /**
   * Resolve a pending prompt. Returns the decision actually applied ("Always"
   * on a NEVER_ALWAYS tool is downgraded to "Session"), or null if the request
   * was unknown or already handled.
   */
  resolvePermission(id: string, requested: PermissionDecision, fromSender?: string): PermissionDecision | null {
    const pending = this.pending.get(id);
    if (!pending) return null;
    // Only the sender the prompt was sent to may answer it.
    if (fromSender !== undefined && fromSender !== pending.request.recipient) {
      console.log(`[permission] ignoring decision for ${id} from ${fromSender} (prompt belongs to ${pending.request.recipient})`);
      return null;
    }
    clearTimeout(pending.timer);
    this.pending.delete(id);

    const toolName = pending.request.toolName;
    const decision: PermissionDecision =
      requested === "alwaysAllow" && NEVER_ALWAYS.has(toolName) ? "allowSession" : requested;

    if (decision === "allowSession") {
      const token = pending.request.sessionToken;
      if (!this.sessionRules.has(token)) this.sessionRules.set(token, new Set());
      this.sessionRules.get(token)!.add(toolName);
      console.log("[permission] added session rule for:", toolName, "(this Claude process only)");
      pending.resolve({ allow: true });
    } else if (decision === "alwaysAllow") {
      this.alwaysRules.add(toolName);
      this.addAlwaysAllow(toolName);
      pending.resolve({ allow: true });
    } else {
      pending.resolve({ allow: decision === "allow" });
    }

    return decision;
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.server.listen(this.port, "127.0.0.1", () => {
        console.log(`[permission] IPC server listening on 127.0.0.1:${this.port}`);
        resolve();
      });
    });
  }

  stop(): void {
    this.server.close();
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ allow: false });
    }
    this.pending.clear();
    this.promptTimestamps.clear();
    this.askSessions.clear();
  }
}
