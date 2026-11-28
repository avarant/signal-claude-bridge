import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";

export interface PermissionRequest {
  id: string;
  toolName: string;
  toolInput: unknown;
  rawBody: string;
}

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

export type SendImageHandler = (imagePath: string, caption?: string) => Promise<void>;

export type SendVoiceHandler = (voicePath: string) => Promise<void>;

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
  private sessionRules = new Set<string>();
  private settingsPath: string;

  // AskUserQuestion state, keyed by recipient number
  private askSessions = new Map<string, AskSession>();

  private activeRecipient: string | null = null;

  constructor(port: number, sendPrompt: SendPermissionPrompt) {
    this.port = port;
    this.sendPrompt = sendPrompt;
    this.settingsPath = path.join(os.homedir(), ".claude", "settings.local.json");
    this.loadAlwaysAllowRules();

    this.server = http.createServer((req, res) => {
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

  setActiveRecipient(recipient: string | null): void {
    this.activeRecipient = recipient;
  }

  // Tools that should always prompt the user regardless of rules
  // (e.g. ExitPlanMode requires reviewing the plan each time)
  private static ALWAYS_PROMPT = new Set(["ExitPlanMode"]);

  private loadAlwaysAllowRules(): void {
    try {
      const raw = fs.readFileSync(this.settingsPath, "utf-8");
      const settings = JSON.parse(raw);
      const allow = settings?.permissions?.allow;
      if (Array.isArray(allow)) {
        for (const rule of allow) {
          this.sessionRules.add(rule);
        }
        console.log("[permission] loaded always-allow rules:", [...this.sessionRules]);
      }
    } catch {
      // File doesn't exist yet — no rules to load
    }
  }

  private isAutoAllowed(toolName: string): boolean {
    if (PermissionHandler.ALWAYS_PROMPT.has(toolName)) return false;
    return this.sessionRules.has(toolName);
  }

  private addAlwaysAllow(toolName: string): void {
    try {
      let settings: Record<string, unknown> = {};
      try {
        const raw = fs.readFileSync(this.settingsPath, "utf-8");
        settings = JSON.parse(raw);
      } catch {
        // File doesn't exist yet — start fresh
      }
      if (!settings.permissions) settings.permissions = {};
      const perms = settings.permissions as Record<string, unknown>;
      if (!Array.isArray(perms.allow)) perms.allow = [];
      if (!(perms.allow as string[]).includes(toolName)) {
        (perms.allow as string[]).push(toolName);
        fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
        fs.writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2) + "\n");
        console.log("[permission] added always-allow rule for:", toolName);
      }
    } catch (err) {
      console.error("[permission] failed to update settings:", err);
    }
  }

  clearSessionRules(): void {
    this.sessionRules.clear();
    this.loadAlwaysAllowRules();
    console.log("[permission] session rules cleared (always-allow rules reloaded)");
  }

  private handlePermissionRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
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

        if (this.isAutoAllowed(toolName)) {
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

        const request: PermissionRequest = { id, toolName, toolInput, rawBody: body };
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
  resolveByReaction(targetSentTimestamp: number, emoji: string, isRemove?: boolean): PermissionDecision | null {
    if (isRemove) return null;
    const requestId = this.promptTimestamps.get(targetSentTimestamp);
    if (!requestId) return null;
    const decision = decisionForEmoji(emoji);
    if (!decision) return null;
    if (!this.resolvePermission(requestId, decision)) return null;
    this.promptTimestamps.delete(targetSentTimestamp);
    return decision;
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

    if (!questions || questions.length === 0 || !this.sendMsg || !this.activeRecipient) {
      await fallback();
      return;
    }

    const session: AskSession = {
      requestId,
      recipient: this.activeRecipient,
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
        await this.sendImage(imagePath, caption);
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
        await this.sendVoice(voicePath);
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

  resolvePermission(id: string, decision: PermissionDecision): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);

    const toolName = pending.request.toolName;

    if (decision === "allowSession") {
      this.sessionRules.add(toolName);
      console.log("[permission] added session rule for:", toolName);
      pending.resolve({ allow: true });
    } else if (decision === "alwaysAllow") {
      this.sessionRules.add(toolName);
      this.addAlwaysAllow(toolName);
      pending.resolve({ allow: true });
    } else {
      pending.resolve({ allow: decision === "allow" });
    }

    return true;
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
