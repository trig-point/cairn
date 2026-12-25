import { existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { quotePowerShell } from "@cairn/host-service";
import { writeFileDurably } from "./durable-write.ts";
import type { GeminiChildEnvironment } from "./gemini-launch-env.ts";
import { takeGeminiArguments, type GeminiStarterArguments } from "./gemini-launch-claim.ts";
import { argvDigest, type PreparedManagedLauncher } from "./managed-pane-launch.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

/** How long until a launch without an outcome is looked at again. */
export const GEMINI_RECHECK_MS = 60_000;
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

/** What a launch's files and processes show. A process that was never there is undefined. */
export type GeminiLaunchFacts = Readonly<{
  neverRan: boolean;
  cancelled: boolean;
  args: boolean;
  taken: boolean;
  claim: boolean;
  go: boolean;
  record: boolean;
  starter?: "running" | "ended" | "unknown" | undefined;
  agent?: "running" | "ended" | "unknown" | undefined;
  /** Someone else's take, too young to give up on. */
  fresh: boolean;
}>;

export type GeminiLaunchVerdict = "never-ran" | "ran" | "pending" | "give-up";

/** The one table of how a launch ended. "give-up" must first win `.go`, and is then "never-ran". */
export function decideGeminiLaunch(facts: GeminiLaunchFacts): GeminiLaunchVerdict {
  if (facts.neverRan || facts.cancelled) return "never-ran";
  if (facts.args && facts.taken && !facts.claim) return facts.fresh ? "pending" : "give-up";
  if ([facts.starter, facts.agent].some(state => state === "running" || state === "unknown")) return "pending";
  // A starter creates `.go` before it runs agy, so one that ended without it ran nothing.
  if (facts.claim && !facts.go && !facts.record) return "never-ran";
  return "ran";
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

function launchNames(root: string, id: string): string[] {
  return readdirSync(root).filter(name => LAUNCH_FILE.exec(name)?.[1] === id);
}

/** Reads one launch for the table. `agentPid` is what the pane showed; synchronous, for the restart cleanup. */
function launchFacts(root: string, id: string, agentPid: number | undefined, fresh: boolean,
  onError?: (error: unknown) => void): GeminiLaunchFacts {
  const state = (pid: number | undefined): GeminiLaunchFacts["starter"] => pid === undefined ? "unknown" : isRunning(pid, onError) ? "running" : "ended";
  const first = claimName(launchNames(root, id), id);
  let starter = first === undefined ? undefined : state(claimPid(id, first));
  // Read after the starter is seen gone, so what it wrote last is not missed.
  const names = launchNames(root, id);
  // A starter can claim between the two listings, and then it is asked for here.
  const claim = first ?? claimName(names, id);
  if (first === undefined && claim !== undefined) starter = state(claimPid(id, claim));
  const has = (suffix: string) => names.includes(`${id}.${suffix}`);
  const recorded = recordedPid(root, id);
  const seen = agentPid === undefined ? undefined : state(agentPid);
  return { neverRan: has("never-ran"), cancelled: has("cancelled"), args: has("args.json"), taken: has("taken"),
    claim: claim !== undefined, go: has("go"), record: recorded !== null, starter,
    agent: seen === "running" || recorded === null ? seen : state(recorded), fresh };
}

/**
 * Ends a taken and unclaimed launch as never run, and keeps that on disk. A starter creates `.go` before it runs
 * agy, so whoever links that name first decides; false when the starter did, or moved the file meanwhile.
 */
function giveUp(root: string, id: string, onError?: (error: unknown) => void): boolean {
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
  // The values leave every name of the file, also when it then can't be removed.
  try { truncateSync(argumentsFile); }
  catch (error) { onError?.(error); }
  return true;
}

/**
 * Removes a launch's files. A starter that still finds the arguments file or a claim could run agy, so `.taken`,
 * `.go` and `.never-ran` go only once those are seen gone; `keepMarks` leaves the last two for a later restart.
 * While the arguments file stays, nothing else is touched and the sweep tries again.
 */
function removeLaunch(root: string, id: string, keepMarks: boolean, onError?: (error: unknown) => void): void {
  const argumentsName = `${id}.args.json`;
  const marks = [`${id}.go`, `${id}.never-ran`];
  const taken = `${id}.taken`;
  const failed: unknown[] = [];
  const remove = (name: string) => {
    try { rmSync(join(root, name), { force: true }); }
    catch (error) { failed.push(error); }
  };
  remove(argumentsName);
  const names = launchNames(root, id);
  if (!names.includes(argumentsName)) {
    for (const name of names) if (name !== taken && !marks.includes(name)) remove(name);
    const left = launchNames(root, id);
    if (!left.includes(argumentsName) && claimName(left, id) === undefined) {
      remove(taken);
      if (!keepMarks) marks.forEach(remove);
    }
  }
  if (failed.length > 0) onError?.(failed[0]);
}

/**
 * How a launch has ended, or undefined while it can still be running; for a launch already typed. An unclaimed
 * input is cancelled, so it can never run. A launch that is over has its files removed.
 */
export function endGeminiLaunch(argumentsFile: string, onError?: (error: unknown) => void, agentPid?: number): "never-ran" | "ran" | undefined {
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
  let verdict = decideGeminiLaunch(launchFacts(root, id, agentPid, !taken && isFresh(argumentsFile), onError));
  if (verdict === "give-up") verdict = giveUp(root, id, onError) ? "never-ran" : "pending";
  if (verdict === "pending") return undefined;
  removeLaunch(root, id, false, onError);
  return verdict === "ran" ? "ran" : "never-ran";
}

/** Our own take keeps every starter out; another's is believed for a few seconds only. */
function isFresh(argumentsFile: string): boolean {
  try {
    const { mtimeMs, ctimeMs } = statSync(argumentsFile);
    return Date.now() - Math.max(mtimeMs, ctimeMs) < CLAIM_GRACE_MS;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Looks again until the launch has an outcome, and reports it after its files are removed. */
function removeAfterExit(argumentsFile: string, agentPid: number | undefined,
  onError?: (error: unknown) => void, onExit?: (ran: boolean) => void): void {
  let end: "never-ran" | "ran" | undefined;
  try { end = endGeminiLaunch(argumentsFile, onError, agentPid); }
  catch (error) { onError?.(error); }
  if (end === undefined) {
    setTimeout(() => { removeAfterExit(argumentsFile, agentPid, onError, onExit); }, GEMINI_RECHECK_MS).unref();
    return;
  }
  try { onExit?.(end === "ran"); }
  catch (error) { onError?.(error); }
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
      if (disarmed) return removeLaunch(root, id, false, onRetirementError);
      removeAfterExit(argumentsFile, pid, onRetirementError, onExit);
    },
  };
}

/**
 * Removes the files of each launch that has not changed for `maxAgeMs` and has no running starter or recorded
 * agy. An ID or record that can't be read counts as running only until that age. It settles no launch: one that
 * never ran keeps `.go` and `.never-ran`, for the restart that has to learn it.
 */
export async function expireGeminiLaunches(root: string, maxAgeMs: number, nowMs: number,
  onError?: (error: unknown) => void): Promise<void> {
  const launches = new Map<string, string[]>();
  for (const name of await readdir(root)) {
    const id = LAUNCH_FILE.exec(name)?.[1];
    if (id !== undefined) launches.set(id, [...launches.get(id) ?? [], name]);
  }
  for (const [id, names] of launches) {
    try {
      // Marked as never run: what else is left of it holds values, and goes now.
      if (names.includes(`${id}.never-ran`)) removeLaunch(root, id, true, onError);
      else if (await unchangedFor(root, names, maxAgeMs, nowMs)) await expireLaunch(root, id, names, onError);
    } catch (error) { onError?.(error); }
  }
}

/** A link and a rename change only the ctime, so a launch its starter has just taken is young again. */
async function unchangedFor(root: string, names: readonly string[], maxAgeMs: number, nowMs: number): Promise<boolean> {
  const changed = await Promise.all(names.map(name => stat(join(root, name)).then(entry => Math.max(entry.mtimeMs, entry.ctimeMs), error => {
    // Renamed or removed since the listing: the launch just changed, so the next sweep takes it.
    if (isMissing(error)) return Infinity;
    throw error;
  })));
  return nowMs - Math.max(...changed) > maxAgeMs;
}

async function expireLaunch(root: string, id: string, names: readonly string[], onError?: (error: unknown) => void): Promise<void> {
  const facts = launchFacts(root, id, undefined, false, onError);
  if (facts.starter === "running" || facts.agent === "running") return;
  let neverRan: boolean;
  if (names.includes(`${id}.args.json`) && !names.includes(`${id}.taken`)) {
    // Taken before it is removed, so a starter running now either wins the file or gets nothing.
    if (!await takeGeminiArguments(join(root, `${id}.args.json`))) return;
    neverRan = true;
  } else {
    // Past the age, a process that can't be checked counts as ended.
    const verdict = decideGeminiLaunch({ ...facts, starter: facts.starter && "ended", agent: facts.agent && "ended" });
    if (verdict === "give-up" && !giveUp(root, id, onError)) return;
    neverRan = verdict !== "ran";
  }
  if (neverRan) writeFileSync(join(root, `${id}.never-ran`), "", { mode: 0o600 });
  removeLaunch(root, id, neverRan, onError);
}
