import { createHash, randomUUID } from "node:crypto";
import { constants, mkdtempSync, readdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { herdrAgentKindFor } from "@cairn/contract";
import { programPastLaunchShim } from "@cairn/host-service";
import type { MarkedAgentKind, RawAgentSnapshot } from "@cairn/contract/fleet";
import type { GeminiChildEnvironment } from "./gemini-launch-env.ts";
import type { ProcessIdentity } from "./agent-identities.ts";
import { writeFileDurablyExclusive } from "./durable-write.ts";
import { quoteForPosixShell } from "./environment-probe.ts";
import { agentProcessId, harnessArgv } from "./launch-readback.ts";
import { syncDirectory } from "./sqlite-durability.ts";

export type LaunchMarker = Readonly<{ link: string; script: string; argvDigest: string; childEnv?: GeminiChildEnvironment;
  /** Windows: where the starter writes its `GeminiStarterRecord`. */
  record?: string }>;
export type LaunchSample = ProcessIdentity & Readonly<{ launchIdentity: "verified" }>;
const MAX_RETAINED_LAUNCHERS = 1_024;
/** Herdr 0.9.1 promotes a managed agent to interactive_ready only after this settle delay. */
export const READY_SETTLE_MS = 3_000;

export type ReadyExpectation = Readonly<{
  paneId: string; terminalId: string; workspaceId: string; kind: MarkedAgentKind; name: string;
  allowUnnamed: boolean;
  /** The pane's sequence before the launch was typed: null for a listed pane with no agent row. */
  baseline: number | null;
}>;

/** Herdr's own ready rule (expected kind, idle after a fresh state change), bound to the attempt's pane row. */
export function readyRow(agents: readonly RawAgentSnapshot[], expected: ReadyExpectation): RawAgentSnapshot | undefined {
  const rows = agents.filter(agent => agent.pane_id === expected.paneId || agent.terminal_id === expected.terminalId);
  const row = rows.length === 1 ? rows[0] : undefined;
  if (row === undefined || row.pane_id !== expected.paneId || row.terminal_id !== expected.terminalId
    || row.workspace_id !== expected.workspaceId || row.agent !== herdrAgentKindFor(expected.kind)
    || (row.agent_status !== "idle" && row.agent_status !== "done")) return undefined;
  if (row.name ? row.name !== expected.name : !expected.allowUnnamed) return undefined;
  const sequence = row.state_change_seq;
  return sequence !== undefined && (expected.baseline === null || sequence > expected.baseline) ? row : undefined;
}

/** Retires a retained launcher directory once its exact process has exited. */
export function retireLauncherAfterExit(link: string, pid: number, onError?: (error: unknown) => void): void {
  // A link outside a marker folder is a real program, as agy is on Windows, and its folder stays.
  if (!basename(dirname(link)).startsWith("cairn-agent-")) return;
  removeLinkAfterExit(dirname(link), pid, true, onError);
}

export function shellArguments(values: readonly string[]): string {
  if (values.some(value => value.includes("\0"))) throw new Error("Invalid launch argument.");
  return values.map(quoteForPosixShell).join(" ");
}

const NPM_CODEX_ENTRY = join("node_modules", "@openai", "codex", "bin", "codex.js");

function npmCodexBinary(wrapper: string): string | undefined {
  const { arch, platform } = process;
  if (!wrapper.endsWith(sep + NPM_CODEX_ENTRY) || (arch !== "x64" && arch !== "arm64")) return undefined;
  const system = platform === "win32" ? "pc-windows-msvc" : platform === "darwin" ? "apple-darwin"
    : platform === "linux" ? "unknown-linux-musl" : undefined;
  if (system === undefined) return undefined;
  const target = `${arch === "arm64" ? "aarch64" : "x86_64"}-${system}`;
  let root: string;
  try {
    root = dirname(createRequire(wrapper).resolve(`@openai/codex-${platform}-${arch}/package.json`));
  } catch {
    root = dirname(dirname(wrapper));
  }
  return join(root, "vendor", target, "bin", platform === "win32" ? "codex.exe" : "codex");
}

/** What agent-config's claude-launch-shim.mts removes before its gateway start; a start that steps past it removes the same. */
export const CLAUDE_SHIM_REMOVES: readonly string[] = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
  "TC_ACCT", "TEAMCLAUDE_LAUNCHED_ACCOUNT_PIN", "NODE_TLS_REJECT_UNAUTHORIZED"];

export function unsetStep(names: readonly string[]): string {
  return `unset ${names.join(" ")} || exit 1`;
}

type ProbedProgram = Readonly<{ kind: string; path?: string; shellPath?: string }>;

/** The same reading, naming the program that follows when `step` is set and the pane resolved to a launch shim. */
export function readingPastLaunchShim<Reading extends ProbedProgram | undefined>(
  kind: "claude" | "codex", reading: Reading, step: boolean | undefined): Reading {
  if (!step || reading?.kind !== "file" || !reading.path) return reading;
  const path = programPastLaunchShim(kind, reading.path, reading.shellPath ?? "");
  return path === undefined ? reading : { ...reading, path };
}

const NPM_SHIM_DIGESTS: ReadonlyMap<string, string> = new Map([
  ["codex.cmd", "0fd52614bcc23d6bf2ef74408a948452157d6ab77c02db200a351a499a3df5e6"],
  ["codex.ps1", "0c149db80ed0bf442c810146b0ad0163b74982fe4542d673f56c354d7b8229cb"],
]);

/** A file that is gone, locked or closed to this account. */
const UNREAD_FILE_CODES: ReadonlySet<string | undefined> = new Set(["ENOENT", "EACCES", "EPERM", "EBUSY"]);

function scriptDigest(text: string): string {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}

/** A Windows script that was read and is not npm's shim: no later read turns it into a program. */
export async function isForeignWindowsScript(path: string): Promise<boolean> {
  if (!/\.(?:bat|cmd|ps1)$/iu.test(path)) return false;
  try {
    return scriptDigest(await readFile(path, "utf8")) !== NPM_SHIM_DIGESTS.get(basename(path).toLowerCase());
  } catch (error) {
    // Not read, so the caller tries again.
    if (UNREAD_FILE_CODES.has((error as NodeJS.ErrnoException).code)) return false;
    throw error;
  }
}

async function windowsNpmCodexTarget(path: string, executable: string, file: FileHandle): Promise<string | undefined> {
  const name = basename(path).toLowerCase();
  // Only the generated npm shims preserve the pane's cwd, home and arguments on the way to codex.js.
  const digest = NPM_SHIM_DIGESTS.get(name);
  if (digest === undefined || join(await realpath(dirname(path)), name).toLowerCase() !== executable.toLowerCase()) return undefined;
  const body = Buffer.alloc(2048);
  const { bytesRead } = await file.read(body, 0, body.length, 0);
  if (bytesRead === body.length || scriptDigest(body.toString("utf8", 0, bytesRead)) !== digest) return undefined;
  const entry = join(dirname(executable), NPM_CODEX_ENTRY);
  if (!(await stat(entry)).isFile()) return undefined;
  return npmCodexBinary(await realpath(entry));
}

async function isWindowsPe(file: FileHandle): Promise<boolean> {
  const dosHeader = Buffer.alloc(64);
  if ((await file.read(dosHeader, 0, dosHeader.length, 0)).bytesRead !== dosHeader.length) return false;
  const signature = Buffer.alloc(4);
  const offset = dosHeader.readUInt32LE(60);
  return offset >= dosHeader.length && (await file.read(signature, 0, signature.length, offset)).bytesRead === signature.length
    && signature.toString("hex") === "50450000";
}

type LaunchTarget = { kind: "native"; executable: string } | { kind: "script" };

async function classifyLaunchTarget(path: string, executable: string, file: FileHandle, allowNpmCodex: boolean): Promise<LaunchTarget | undefined> {
  const header = Buffer.alloc(4);
  const { bytesRead } = await file.read(header);
  const prefix = header.toString("ascii", 0, 2);
  if (process.platform === "win32" && bytesRead === header.length) {
    if (prefix === "MZ" && await isWindowsPe(file)) return { kind: "native", executable };
    const binary = allowNpmCodex ? await windowsNpmCodexTarget(path, executable, file) : undefined;
    if (binary !== undefined) return await nativeLaunchTarget(binary);
  }
  if (bytesRead >= 2 && prefix === "#!") {
    const binary = allowNpmCodex ? npmCodexBinary(executable) : undefined;
    const target = binary === undefined ? undefined : await nativeLaunchTarget(binary);
    return target?.kind === "native" ? target : { kind: "script" };
  }
  if (bytesRead !== header.length) return undefined;
  return ["7f454c46", "cffaedfe", "feedfacf", "cafebabe", "cafebabf", "bebafeca", "bfbafeca"].includes(header.toString("hex"))
    ? { kind: "native", executable } : undefined;
}

export async function nativeLaunchTarget(path: string, allowNpmCodex = false): Promise<LaunchTarget | undefined> {
  if (!isAbsolute(path)) return undefined;
  try {
    const executable = await realpath(path);
    if (allowNpmCodex && executable.endsWith(sep + NPM_CODEX_ENTRY)) {
      const binary = npmCodexBinary(executable);
      return binary === undefined ? undefined : await nativeLaunchTarget(binary);
    }
    const file = await open(executable, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return undefined;
      return await classifyLaunchTarget(path, executable, file, allowNpmCodex);
    } finally { await file.close(); }
  } catch {
    return undefined;
  }
}

export function argvDigest(argv: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(argv)).digest("hex");
}

export function markedProcess(info: unknown, marker: LaunchMarker): number | undefined {
  const argv = harnessArgv(info);
  return argv?.[0] === marker.link && argvDigest(argv) === marker.argvDigest ? agentProcessId(info) : undefined;
}

type LauncherBody = (marker: LaunchMarker, markerEnvironment: string) => string;
type LauncherArgs = [executable: string, paneId: string, args: readonly string[], body: LauncherBody];

export async function prepareManagedLauncher(...[kind, executable, paneId, args, body, durableRoot, childEnv]:
  | [kind: "claude" | "codex", ...LauncherArgs, durableRoot?: string | undefined]
  | [kind: "gemini", ...LauncherArgs, durableRoot: string | undefined, childEnv: GeminiChildEnvironment]) {
  const root = await realpath(tmpdir());
  if (durableRoot !== undefined) {
    await mkdir(durableRoot, { recursive: true, mode: 0o700 });
    const directory = await lstat(durableRoot);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
      throw new Error("Managed launch state must be private");
    }
    syncDirectory(dirname(durableRoot), process.platform);
  }
  const scriptHome = await mkdtemp(join(root, "cairn-start-"));
  let markerHome: string | undefined;
  try {
    const prefix = `cairn-agent-${randomUUID()}-`;
    if (durableRoot === undefined) markerHome = await mkdtemp(join(root, prefix));
    else {
      if (readdirSync(durableRoot).length >= MAX_RETAINED_LAUNCHERS) throw new Error("Managed launch state is full");
      markerHome = mkdtempSync(join(durableRoot, prefix));
    }
    const link = join(markerHome, herdrAgentKindFor(kind));
    const script = join(scriptHome, "launch");
    const owner = join(markerHome, "pid");
    const marker: LaunchMarker = { link, script, argvDigest: argvDigest([link, ...args]), ...(childEnv === undefined ? {} : { childEnv }) };
    const markerEnvironment = markerHome.slice(markerHome.lastIndexOf("/") + 1);
    await symlink(executable, link);
    await writeFile(script, [
      `[ "$HERDR_PANE_ID" = ${shellArguments([paneId])} ] || exit 1`,
      `[ -x ${shellArguments([link])} ] || exit 1`,
      "umask 077",
      `candidate=${shellArguments([owner + "-"])}$$`,
      `printf '%s\\n' "$$" 2>/dev/null > "$candidate" || exit 1`,
      `/bin/ln "$candidate" ${shellArguments([owner])} 2>/dev/null || exit 1`,
      '/bin/rm -f "$candidate" 2>/dev/null',
      '/bin/rm -f "$0" 2>/dev/null || exit 1',
      body(marker, markerEnvironment),
      ...(childEnv === undefined ? [] : [
        unsetStep(childEnv.unset),
        ...Object.entries(childEnv.set).map(([name, value]) => `export ${name}=${shellArguments([value])} || exit 1`),
        `exec ${shellArguments([marker.link, ...args])}`,
      ]),
    ].join("\n"), { mode: 0o600, flag: "wx" });
    const directory = markerHome;
    if (durableRoot !== undefined) {
      syncDirectory(directory, process.platform);
      syncDirectory(durableRoot, process.platform);
    }
    let disarming: Promise<boolean> | undefined;
    const missing = (error: NodeJS.ErrnoException) => error.code === "ENOENT";
    const ownerPid = async () => {
      const pid = Number(await readFile(owner, "utf8").catch(() => ""));
      return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    };
    const disarm = () => disarming ??= (async () => {
      if (durableRoot !== undefined) {
        const result = writeFileDurablyExclusive(owner, `fenced:${markerEnvironment}\n`, 0o600);
        if (result.written) return true;
        if (await ownerPid() !== undefined) return false;
        throw new Error(result.error);
      }
      return await writeFile(owner, "", { mode: 0o600, flag: "wx" }).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      });
    })();
    return {
      kind, marker, disarm, ownerPid, durable: durableRoot !== undefined,
      command: shellArguments(["/bin/sh", script]),
      async armed() {
        return disarming === undefined && await stat(owner).then(() => false, missing);
      },
      async finish(pid?: number, settle?: (fenced: boolean) => boolean, onRetirementError?: (error: unknown) => void,
        onExit?: (ran?: boolean) => void) {
        const disarmed = await disarm();
        const settled = settle?.(disarmed) ?? durableRoot === undefined;
        await rm(scriptHome, { recursive: true, force: true });
        if (!settled) return;
        if (disarmed && durableRoot !== undefined) await retireClaim(directory);
        else if (disarmed) await rm(directory, { recursive: true, force: true });
        else {
          const launchedPid = pid ?? await ownerPid();
          if (launchedPid !== undefined) removeLinkAfterExit(directory, launchedPid, durableRoot !== undefined, onRetirementError, onExit);
        }
      },
    };
  } catch (error) {
    await rm(scriptHome, { recursive: true, force: true });
    if (markerHome !== undefined) await rm(markerHome, { recursive: true, force: true });
    throw error;
  }
}

export type PreparedManagedLauncher = Awaited<ReturnType<typeof prepareManagedLauncher>>;

async function retireClaim(directory: string): Promise<void> {
  // An interpreter may already have opened the script, so retire the whole claim path at once.
  const retired = directory + "-retired";
  await rename(directory, retired);
  syncDirectory(dirname(directory), process.platform);
  await rm(retired, { recursive: true, force: true });
}

function removeLinkAfterExit(directory: string, pid: number, durable: boolean, onError?: (error: unknown) => void, onExit?: () => void): void {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      try { onExit?.(); }
      catch (error) { onError?.(error); }
      void (durable ? retireClaim(directory) : rm(directory, { recursive: true, force: true })).catch(error => onError?.(error));
      return;
    }
  }
  setTimeout(removeLinkAfterExit, 60_000, directory, pid, durable, onError, onExit).unref();
}
