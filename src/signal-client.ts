import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import net from "net";
import fs from "fs";
import path from "path";
import { sandboxEnabled, sandboxedCommand, signalCliDataDir } from "./sandbox";

export interface SignalAttachment {
  contentType?: string;
  filename?: string;
  id?: string;
  size?: number;
  voiceNote?: boolean;
}

export interface SignalReaction {
  emoji: string;
  targetAuthor?: string;
  targetAuthorNumber?: string;
  targetSentTimestamp: number;
  isRemove?: boolean;
}

export interface SignalDataMessage {
  timestamp?: number;
  message?: string | null;
  attachments?: SignalAttachment[];
  reaction?: SignalReaction;
  quote?: unknown;
}

export interface SignalEnvelope {
  source?: string;
  sourceNumber?: string;
  sourceUuid?: string;
  sourceName?: string;
  timestamp?: number;
  dataMessage?: SignalDataMessage;
  syncMessage?: unknown;
  typingMessage?: unknown;
  receiptMessage?: unknown;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
};

/** Largest file sent as an attachment (Signal's own limit is ~100 MB). */
const MAX_ATTACHMENT_BYTES = 95 * 1024 * 1024;

/**
 * Read a local file into a data: URI for signal-cli. The sandboxed signal-cli
 * cannot see the caller's files, so attachment bytes travel over the socket
 * instead of as paths. The bridge (not signal-cli) does the file read.
 */
export function toDataUri(filePath: string): string {
  const size = fs.statSync(filePath).size;
  if (size > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large: ${size} bytes`);
  const mime = MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  // filename may not contain ';' or ',' in the data: URI parameter list
  const name = path.basename(filePath).replace(/[;,\s]/g, "_");
  return `data:${mime};filename=${name};base64,${fs.readFileSync(filePath).toString("base64")}`;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Spawns a signal-cli daemon (JSON-RPC over a UNIX socket) and provides a
 * request/notification client on top of it.
 *
 * Emits:
 *  - "envelope" (envelope: SignalEnvelope) for every received message
 *  - "exit" when the daemon process dies
 */
export class SignalClient extends EventEmitter {
  private daemon: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private buffer = "";
  private idCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private requestTimeoutMs = 60_000;

  constructor(
    private account: string,
    private signalCliPath: string,
    private socketPath: string
  ) {
    super();
  }

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    // A stale socket file prevents the daemon from binding
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // Doesn't exist — fine
    }

    const args = [
      "-a",
      this.account,
      "daemon",
      "--socket",
      this.socketPath,
      "--receive-mode",
      "on-start",
      "--no-receive-stdout",
      "--send-read-receipts",
    ];
    const [cmd, argv] = sandboxEnabled()
      ? sandboxedCommand(this.signalCliPath, args, this.socketPath)
      : [this.signalCliPath, args];
    console.log(`[signal] starting signal-cli ${sandboxEnabled() ? "in bwrap sandbox" : "UNSANDBOXED"}`);
    this.daemon = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"] });

    this.daemon.stdout!.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) console.log("[signal-cli]", text);
    });
    this.daemon.stderr!.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) console.error("[signal-cli]", text);
    });
    this.daemon.on("close", (code) => {
      console.error(`[signal-cli] daemon exited with code ${code}`);
      this.daemon = null;
      this.emit("exit", code);
    });

    await this.connectSocket();
    console.log("[signal] connected to daemon socket");
  }

  private async connectSocket(): Promise<void> {
    // The daemon needs a moment to create the socket
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (!this.daemon) throw new Error("signal-cli daemon exited during startup");
      if (fs.existsSync(this.socketPath)) {
        try {
          await this.tryConnect();
          return;
        } catch {
          // Socket exists but not accepting yet — retry
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("Timed out waiting for signal-cli daemon socket");
  }

  private tryConnect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      sock.once("connect", () => {
        this.socket = sock;
        sock.on("data", (chunk: Buffer) => this.onData(chunk));
        sock.on("close", () => {
          console.error("[signal] socket closed");
          this.socket = null;
          // Daemon "close" handler drives shutdown; if the socket alone died
          // while the daemon lives, treat it as fatal too.
          if (this.daemon) this.emit("exit", null);
        });
        resolve();
      });
      sock.once("error", (err) => reject(err));
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString();
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        console.error("[signal] non-JSON line:", trimmed.slice(0, 200));
        continue;
      }

      if (msg.id !== undefined && msg.id !== null) {
        // Response to one of our requests
        const pending = this.pending.get(String(msg.id));
        if (!pending) continue;
        this.pending.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          const err = msg.error as { message?: string; code?: number };
          pending.reject(new Error(`signal-cli RPC error ${err.code}: ${err.message}`));
        } else {
          pending.resolve(msg.result);
        }
      } else if (msg.method === "receive") {
        const params = msg.params as { envelope?: SignalEnvelope } | undefined;
        if (params?.envelope) {
          this.emit("envelope", params.envelope);
        }
      }
    }
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.socket) return Promise.reject(new Error("Not connected to signal-cli"));
    const id = String(++this.idCounter);
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params, id });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`signal-cli request timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(payload + "\n");
    });
  }

  /**
   * Send a message. Returns the sent-message timestamp, which is Signal's
   * message identity (reactions reference it via targetSentTimestamp).
   */
  async send(
    recipient: string,
    message: string,
    opts?: { attachments?: string[]; textStyles?: string[] }
  ): Promise<number> {
    const params: Record<string, unknown> = {
      account: this.account,
      recipient: [recipient],
      message,
    };
    if (opts?.attachments?.length) params.attachments = opts.attachments.map(toDataUri);
    if (opts?.textStyles?.length) params.textStyle = opts.textStyles;

    const result = (await this.request("send", params)) as { timestamp?: number };
    return result?.timestamp ?? 0;
  }

  async sendTyping(recipient: string, stop = false): Promise<void> {
    try {
      await this.request("sendTyping", {
        account: this.account,
        recipient: [recipient],
        stop,
      });
    } catch (err) {
      // Typing indicators are cosmetic — never let them break the flow
      console.error("[signal] sendTyping failed:", (err as Error).message);
    }
  }

  /**
   * Resolve a received attachment id to its file on disk. signal-cli stores
   * decrypted attachments under ~/.local/share/signal-cli/attachments/.
   */
  resolveAttachmentPath(att: SignalAttachment): string | null {
    if (!att.id) return null;
    const dir = path.join(signalCliDataDir(), "attachments");
    const direct = path.join(dir, att.id);
    if (fs.existsSync(direct)) return direct;
    // Some versions append an extension derived from the content type
    try {
      const match = fs.readdirSync(dir).find((f) => f.startsWith(att.id!));
      if (match) return path.join(dir, match);
    } catch {
      // Attachments dir missing
    }
    return null;
  }

  stop(): void {
    if (this.socket) {
      this.socket.removeAllListeners("close");
      this.socket.destroy();
      this.socket = null;
    }
    if (this.daemon && !this.daemon.killed) {
      this.daemon.kill("SIGTERM");
      this.daemon = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("SignalClient stopped"));
    }
    this.pending.clear();
  }
}
