import fs from "fs";
import os from "os";
import path from "path";

/**
 * Runs signal-cli inside a bubblewrap (bwrap) sandbox so a compromised
 * signal-cli build can reach only the bot's own Signal state and the network,
 * not the rest of the user's home directory (SSH keys, cloud credentials,
 * the bridge's IPC token, ...).
 *
 * Inside the sandbox signal-cli sees:
 *   - its binary (read-only)
 *   - /usr and a few /etc files needed for DNS, TLS and time (read-only)
 *   - its data dir ~/.local/share/signal-cli (read-write)
 *   - the directory holding the JSON-RPC socket (read-write)
 *   - private /tmp, /proc, /dev; the network
 * Nothing else under $HOME exists for it. Outgoing attachments are passed as
 * data: URIs (see SignalClient.send), so it never needs to read other files.
 *
 * Set SIGNAL_CLI_SANDBOX=0 to run signal-cli unsandboxed. If the sandbox is on
 * and bwrap is missing, startup fails rather than silently running without it.
 */

const BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap"];

// Read-only /etc entries a network client needs. Missing ones are skipped
// (--ro-bind-try), since distros differ.
const ETC_FILES = [
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/host.conf",
  "/etc/gai.conf",
  "/etc/localtime",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/java-openjdk",
];

export function sandboxEnabled(): boolean {
  return process.env.SIGNAL_CLI_SANDBOX !== "0";
}

export function signalCliDataDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "signal-cli");
}

function findBwrap(): string {
  const found = BWRAP_CANDIDATES.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      "bubblewrap (bwrap) not found; install it or set SIGNAL_CLI_SANDBOX=0 to run signal-cli unsandboxed"
    );
  }
  return found;
}

/**
 * Returns [command, args] that run `signalCliPath args...` inside the sandbox.
 */
export function sandboxedCommand(
  signalCliPath: string,
  args: string[],
  socketPath: string
): [string, string[]] {
  const bwrap = findBwrap();
  const home = os.homedir();
  const realBin = fs.realpathSync(signalCliPath);
  const dataDir = signalCliDataDir();
  const socketDir = path.dirname(path.resolve(socketPath));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const b: string[] = [
    "--unshare-all",
    "--share-net",
    "--die-with-parent",
    "--new-session",
    "--cap-drop", "ALL",
    "--clearenv",
    "--setenv", "HOME", home,
    "--setenv", "PATH", "/usr/bin",
    "--setenv", "LANG", process.env.LANG || "C.UTF-8",
    "--setenv", "TMPDIR", "/tmp",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib", "/lib64",
    "--symlink", "usr/bin", "/bin",
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
  ];
  if (process.env.XDG_DATA_HOME) b.push("--setenv", "XDG_DATA_HOME", process.env.XDG_DATA_HOME);
  for (const f of ETC_FILES) b.push("--ro-bind-try", f, f);
  b.push(
    "--ro-bind", realBin, realBin,
    "--bind", dataDir, dataDir,
    "--bind", socketDir, socketDir,
    "--chdir", dataDir,
    "--",
    realBin,
    // Pass the data dir explicitly: the native build finds "home" via
    // getpwuid (no /etc/passwd in here), not $HOME.
    "--config", dataDir,
    ...args
  );
  return [bwrap, b];
}
