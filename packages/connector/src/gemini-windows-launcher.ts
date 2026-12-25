import { existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { quotePowerShell } from "@cairn/host-service";
import { writeFileDurably } from "./durable-write.ts";
import type { GeminiChildEnvironment } from "./gemini-launch-env.ts";
import { takeGeminiArguments, type GeminiStarterArguments } from "./gemini-launch-claim.ts";
import { argvDigest, type PreparedManagedLauncher } from "./managed-pane-launch.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

const EXIT_POLL_MS = 60_000;
/** How long a taken arguments file without a claim is read as a starter that is still claiming it. */
const CLAIM_GRACE_MS = 5_000;
/** A file is a launch's by the UUID that starts its name, after a dot for a temporary file. */
const LAUNCH_FILE = /^\.?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu;

/** The one owner-only folder for every file of a Windows Gemini launch; files lie flat in it and inherit its access list. */
export async function protectGeminiLaunchRoot(stateRoot: string,
  windowsPrivacy: Pick<WindowsPrivacy, "makePrivateDirectory">): Promise<string | undefined> {
  const root = join(stateRoot, "gemini-windows");
  return await windowsPrivacy.makePrivateDirectory(root) ? root : undefined;
}

export type WindowsPaneShellKind = "ps" | "cmd";

/** The line typed into the pane. It holds paths only; undefined when cmd can't quote one of them. */
export function geminiLaunchLine(shell: WindowsPaneShellKind, words: readonly string[]): string | undefined {
  if (shell === "ps") return `& ${words.map(quotePowerShell).join(" ")}`;
  // An interactive cmd expands % and ! inside quotes, and has no way to escape them there.
  return words.some(word => /[%!"\r\n]/u.test(word)) ? undefined : words.map(word => `"${word}"`).join(" ");
}

function starterPath(): string {
  return fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./gemini-starter.ts" : "./gemini-starter.js", import.meta.url));
}

/** Whether this shell can be given the line of a launch under `stateRoot`; asked before anything is typed. */
export function geminiLaunchQuotable(shell: WindowsPaneShellKind, stateRoot: string): boolean {
  return geminiLaunchLine(shell, [process.execPath, starterPath(), join(stateRoot, "gemini-windows", "x")]) !== undefined;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, error => {
    if (isMissing(error)) return false;
    throw error;
  });
}

/** Takes the arguments file from the starter; false when the starter took it first. */
async function cancel(argumentsFile: string, cancelled: string, onError?: (error: unknown) => void): Promise<boolean> {
  if (!await takeGeminiArguments(argumentsFile)) return await exists(cancelled);
  // The take alone keeps the starter out, so a rename a scanner blocks leaves the launch cancelled all the same.
  await rename(argumentsFile, cancelled).catch((error: unknown) => { onError?.(error); });
  return true;
}

/** Taken and never claimed: its starter is between the two steps of its claim, or the second one failed. */
function isStuck(names: readonly string[], id: string): boolean {
  return names.includes(`${id}.args.json`) && names.includes(`${id}.taken`) && claimName(names, id) === undefined;
}

/**
 * Ends a stuck launch as never run, and keeps that on disk. A starter creates `.go` before it runs agy, so
 * whoever links that name first decides; false when the starter did, or moved the file meanwhile.
 */
function abandonStuck(root: string, id: string, onError?: (error: unknown) => void): boolean {
  const argumentsFile = join(root, `${id}.args.json`);
  try {
    linkSync(argumentsFile, join(root, `${id}.go`));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return false;
    // Already there with no claim: an earlier attempt to give up, never a starter.
    if (code !== "EEXIST") throw error;
  }
  writeFileSync(join(root, `${id}.never-ran`), "", { mode: 0o600 });
  try {
    // The values leave every name of the file.
    truncateSync(argumentsFile);
    const kept = new Set([`${id}.go`, `${id}.never-ran`]);
    for (const name of readdirSync(root)) {
      if (LAUNCH_FILE.exec(name)?.[1] === id && !kept.has(name)) rmSync(join(root, name), { force: true });
    }
  } catch (error) { onError?.(error); }
  return true;
}

/** The starter's process ID, from the name of its claim; `argumentsFile` is the marker's script. */
export async function geminiLaunchOwner(argumentsFile: string): Promise<number | undefined> {
  const id = basename(argumentsFile, ".args.json");
  return claimPid(id, claimName(await readdir(dirname(argumentsFile)), id));
}

function processId(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 && value === (value | 0) ? value : undefined;
}

function claimName(names: readonly string[], id: string): string | undefined {
  return names.find(name => name.startsWith(`${id}.claim-`));
}

function claimPid(id: string, claim: string | undefined): number | undefined {
  return processId(Number(claim?.slice(`${id}.claim-`.length)));
}

export function isRunning(pid: number, onError?: (error: unknown) => void): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only "no such process" says it ended; anything else must not remove a live launch's files.
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") onError?.(error);
    return true;
  }
}

/** agy's ID from the starter's record: null without a record, undefined when the record holds none. */
function recordedPid(root: string, id: string): number | null | undefined {
  try {
    const record = JSON.parse(readFileSync(join(root, `${id}.record.json`), "utf8")) as { processId?: unknown } | null;
    return processId(record?.processId);
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * The one answer to "is this launch still running". "unknown" is an ID or a record that can't be read; "unseen"
 * is a launch with no process to look for. Synchronous, for the restart cleanup that runs as the records open.
 */
function launchState(root: string, id: string, agentPid: number | undefined,
  onError?: (error: unknown) => void): "running" | "ended" | "unknown" | "unseen" {
  const claim = claimName(readdirSync(root), id);
  const starterPid = claimPid(id, claim);
  const pids = [agentPid, starterPid].filter(pid => pid !== undefined);
  if (pids.some(pid => isRunning(pid, onError))) return "running";
  // Read after the starter is seen gone, so a record it wrote last is not missed.
  const recorded = recordedPid(root, id);
  if (typeof recorded === "number" && isRunning(recorded, onError)) return "running";
  if (recorded === undefined || (claim !== undefined && starterPid === undefined)) return "unknown";
  return pids.length > 0 || recorded !== null ? "ended" : "unseen";
}

async function removeLaunchFiles(root: string, id: string): Promise<void> {
  const remove = (name: string) => rm(join(root, name), { force: true });
  const argumentsName = `${id}.args.json`;
  // First, so that no starter finds it once its `.taken` name is gone.
  await remove(argumentsName);
  const names = (await readdir(root)).filter(name => LAUNCH_FILE.exec(name)?.[1] === id);
  const failed = (await Promise.allSettled(names.map(remove))).find(result => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

/**
 * For a restart: how a launch an earlier connector typed has ended, or undefined while it can still be running.
 * An unclaimed input is cancelled, so it can never run. A launch that is over has its files removed.
 */
export function endGeminiLaunch(argumentsFile: string, onError?: (error: unknown) => void): "never-ran" | "ran" | undefined {
  const root = dirname(argumentsFile);
  const id = basename(argumentsFile, ".args.json");
  if (!existsSync(root)) return "ran";
  let taken = false;
  try {
    linkSync(argumentsFile, join(root, `${id}.taken`));
    taken = true;
    renameSync(argumentsFile, join(root, `${id}.cancelled`));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (taken) onError?.(error);
    else if (code !== "EEXIST" && code !== "ENOENT") throw error;
  }
  const list = () => readdirSync(root).filter(name => LAUNCH_FILE.exec(name)?.[1] === id);
  let names = list();
  if (isStuck(names, id)) {
    // Our own take keeps every starter out; another's is believed for a few seconds only.
    const { mtimeMs, ctimeMs } = statSync(argumentsFile);
    if (!taken && Date.now() - Math.max(mtimeMs, ctimeMs) < CLAIM_GRACE_MS) return undefined;
    if (!abandonStuck(root, id, onError)) return undefined;
    names = list();
  }
  const neverRanName = `${id}.never-ran`;
  const neverRan = names.includes(neverRanName) || names.includes(`${id}.cancelled`);
  if (!names.includes(neverRanName)) {
    const state = launchState(root, id, undefined, onError);
    if (state === "running" || state === "unknown") return undefined;
  }
  // Last, so that a removal that fails part way still reads as never run.
  for (const name of [...names.filter(name => name !== neverRanName), ...names.filter(name => name === neverRanName)]) {
    rmSync(join(root, name), { force: true });
  }
  return neverRan ? "never-ran" : "ran";
}

/** Removes this launch's own files, and nothing of agy's, once its processes are seen to have ended. */
async function removeAfterExit(root: string, id: string, agentPid: number | undefined,
  onError?: (error: unknown) => void, onExit?: () => void, seenRunning = false): Promise<void> {
  try {
    const state = launchState(root, id, agentPid, onError);
    if (state === "running") {
      setTimeout(() => { void removeAfterExit(root, id, agentPid, onError, onExit, true); }, EXIT_POLL_MS).unref();
      return;
    }
    // Otherwise nothing shows that the launch is over, and its files are left to the expiry.
    // A launch seen running and now without a trace has ended: the expiry removed its files first.
    if (state !== "ended" && !(seenRunning && state === "unseen")) return;
    // Reported after the cleanup, so that whoever hears it may remove the folder.
    try { await removeLaunchFiles(root, id); } finally { onExit?.(); }
  } catch (error) { onError?.(error); }
}

export type GeminiWindowsLaunch = Readonly<{
  /** From `protectGeminiLaunchRoot`. */
  root: string;
  shell: WindowsPaneShellKind;
  executable: string;
  args: readonly string[];
  childEnv: GeminiChildEnvironment;
  /** The role variables of this launch, and the names it must not inherit. */
  variables: Readonly<Record<string, string>>;
  unset?: readonly string[];
  onError?: (error: unknown) => void;
}>;

/** The Windows form of `prepareManagedLauncher`; undefined when the pane's shell can't quote a path. */
export function prepareGeminiWindowsLauncher(launch: GeminiWindowsLaunch): PreparedManagedLauncher | undefined {
  const { root, executable, args, childEnv } = launch;
  const id = randomUUID();
  const argumentsFile = join(root, `${id}.args.json`);
  const cancelled = join(root, `${id}.cancelled`);
  const command = geminiLaunchLine(launch.shell, [process.execPath, starterPath(), argumentsFile]);
  if (command === undefined) return undefined;
  const request: GeminiStarterArguments = { executable, args, set: { ...launch.variables, CAIRN_START_ATTEMPT: id, ...childEnv.set },
    unset: [...launch.unset ?? [], ...childEnv.unset] };
  const written = writeFileDurably(argumentsFile, JSON.stringify(request), 0o600);
  if (!written.written) throw new Error(written.error);
  let disarming: Promise<boolean> | undefined;
  const disarm = () => disarming ??= cancel(argumentsFile, cancelled, launch.onError);
  const ownerPid = async () => claimPid(id, claimName(await readdir(root), id));
  return {
    kind: "gemini",
    marker: { link: executable, script: argumentsFile, argvDigest: argvDigest([executable, ...args]), childEnv,
      record: join(root, `${id}.record.json`) },
    disarm, ownerPid, durable: true, command,
    async armed() {
      return disarming === undefined && await exists(argumentsFile) && !await exists(join(root, `${id}.taken`));
    },
    async finish(pid, settle, onRetirementError, onExit) {
      const disarmed = await disarm();
      if (!settle?.(disarmed)) return;
      if (disarmed) return await removeLaunchFiles(root, id);
      await removeAfterExit(root, id, pid, onRetirementError, onExit);
    },
  };
}

/**
 * Removes every file of each launch that has not changed for `maxAgeMs` and has no running starter or
 * recorded agy. An ID or record that can't be read counts as running only until that age.
 */
export async function expireGeminiLaunches(root: string, maxAgeMs: number, nowMs: number,
  onError?: (error: unknown) => void): Promise<void> {
  const launches = new Map<string, string[]>();
  for (const name of await readdir(root)) {
    const id = LAUNCH_FILE.exec(name)?.[1];
    if (id !== undefined) launches.set(id, [...launches.get(id) ?? [], name]);
  }
  for (const [id, names] of launches) {
    // Kept for the restart that has to learn this launch never ran.
    if (names.includes(`${id}.never-ran`)) continue;
    try {
      // A link and a rename change only the ctime, so a launch its starter has just taken is young again.
      const changed = await Promise.all(names.map(name => stat(join(root, name)).then(entry => Math.max(entry.mtimeMs, entry.ctimeMs), error => {
        // Renamed or removed since the listing: the launch just changed, so the next sweep takes it.
        if (isMissing(error)) return Infinity;
        throw error;
      })));
      if (nowMs - Math.max(...changed) <= maxAgeMs || launchState(root, id, undefined, onError) === "running") continue;
      if (isStuck(names, id)) { abandonStuck(root, id, onError); continue; }
      // Taken before it is removed, so a starter running now either wins the file or gets nothing.
      const taken = await takeGeminiArguments(join(root, `${id}.args.json`));
      // Taken by its starter since the listing: the launch is live, and the next sweep decides.
      if (!taken && names.includes(`${id}.args.json`) && !names.includes(`${id}.taken`)) continue;
      await removeLaunchFiles(root, id);
    } catch (error) { onError?.(error); }
  }
}
