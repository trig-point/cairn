import { execFile } from "node:child_process";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { promisify } from "node:util";
import { isResumeSessionId } from "@cairn/contract";
import { DEFAULT_GEMINI_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { readWindowsPresence } from "@cairn/host-service";
import { windowsProcessSubtree, windowsStartTime, type ProcessTableRow } from "./process-table-rows.ts";
import { museSessionLane } from "./transcript/muse/file-reader.ts";

const run = promisify(execFile);

/** The conversation a running agy holds the lock of. `unknown` covers a failed reading and two locks. */
export type HeldConversation = Readonly<{ conversation: string; startedAtMs?: number; holderPids?: readonly number[] }>
  | "none" | "unknown" | "skipped";

export type WindowsMuseLock =
  | Readonly<{ kind: "bound"; conversation: string; startedAtMs: number }>
  | Readonly<{ kind: "none"; startedAtMs: number }>
  | Readonly<{ kind: "unreadable"; reason: "ambiguous" | "changed" | "header" | "presence" | "clock" | "other"; startedAtMs?: number }>
  | Readonly<{ kind: "skipped" }>;

type MusePaths = Readonly<{ kind: "paths"; paths: readonly string[]; startedAtMs: number }>
  | Extract<WindowsMuseLock, { kind: "unreadable" | "skipped" }>;

type WindowsMusePresence = Readonly<{
  home: string;
  rows: readonly ProcessTableRow[];
  refreshRows: () => Promise<readonly ProcessTableRow[]>;
}>;

export function sameGeminiConversation(left: string | null | undefined, right: string | null | undefined): boolean {
  return left === right || (typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase());
}

export interface GeminiLockOptions {
  readonly geminiHome?: string;
  readonly platform?: NodeJS.Platform;
  readonly lsofPath?: string;
  readonly procRoot?: string;
  readonly includeDescendants?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly windowsReader?: typeof readWindowsPresence;
  readonly onDiagnostic?: (message: string, error: unknown) => void;
  /** Another agent that holds one file per conversation: its folder and the file's ending. Unset is agy. */
  readonly conversations?: Readonly<{ folder: string; ending: string; program: RegExp }>;
}

function conversationsOf(options: GeminiLockOptions): NonNullable<GeminiLockOptions["conversations"]> {
  return options.conversations ?? { folder: geminiPresenceFolder(options.geminiHome), ending: ".lock", program: /^agy$/u };
}

export function geminiPresenceFolder(geminiHome = join(homedir(), DEFAULT_GEMINI_HOME_RELATIVE_PATH)): string {
  return join(geminiHome, "presence");
}

/**
 * The only reading of which conversation an agy is in. An old lock file stays on disk, so only a
 * file the process holds open counts, never the file's existence.
 */
export function readHeldConversations(
  pids: readonly number[], options: GeminiLockOptions & { platform: "win32"; windowsMuse: WindowsMusePresence },
): Promise<ReadonlyMap<number, WindowsMuseLock>>;
export function readHeldConversations(pids: readonly number[], options?: GeminiLockOptions): Promise<ReadonlyMap<number, HeldConversation>>;
export async function readHeldConversations(
  pids: readonly number[],
  options: GeminiLockOptions & { windowsMuse?: WindowsMusePresence } = {},
): Promise<ReadonlyMap<number, HeldConversation | WindowsMuseLock>> {
  const platform = options.platform ?? process.platform;
  if (pids.length === 0) return new Map();
  if (platform === "win32" && options.windowsMuse !== undefined) return await readWindowsMuseLocks(pids, options.windowsMuse, options);
  if (platform === "win32" && options.conversations === undefined) return await readWindowsLocks(pids, options);
  if (platform !== "darwin" && platform !== "linux") return new Map(pids.map((pid) => [pid, "unknown"]));
  const { folder, ending } = conversationsOf(options);
  // The system names an open file by its real path.
  let real: string;
  try {
    real = await realpath(folder);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") real = folder;
    else if (options.includeDescendants) {
      options.onDiagnostic?.("Muse conversation folder not read.", error);
      return new Map(pids.map((pid) => [pid, "unknown"]));
    } else throw error;
  }
  if (options.includeDescendants) return readHeldSubtrees(pids, platform, real, ending, options);
  const open = platform === "linux" ? await openFilesFromProc(pids, options) : await openFilesFromLsof(pids, options);
  return new Map(pids.map((pid): [number, HeldConversation] => {
    const files = open.get(pid);
    return [pid, files === undefined ? "unknown" : heldIn(files, real, ending, options.conversations !== undefined)];
  }));
}

async function readWindowsLocks(pids: readonly number[], options: GeminiLockOptions): Promise<ReadonlyMap<number, HeldConversation>> {
  const folder = geminiPresenceFolder(options.geminiHome);
  const resolved = await realpath(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return folder;
    throw error;
  });
  const readings = await readWindowsLockRows(pids, resolved, ".lock", options, "flat");
  return new Map<number, HeldConversation>(pids.map((pid) => {
    const reading = readings.get(pid);
    if (reading === undefined || typeof reading === "string") return [pid, reading ?? "unknown"];
    const lock = heldIn(reading.paths, resolved, ".lock", false, true);
    return [pid, typeof lock === "object" ? { ...lock, startedAtMs: reading.startedAtMs } : lock];
  }));
}

type WindowsLockRow = Readonly<{ startedAtMs: number; paths: readonly string[] }> | "unknown" | "skipped";

async function readWindowsLockRows(pids: readonly number[], folder: string, ending: string, options: GeminiLockOptions, layout: "flat" | "muse"):
  Promise<ReadonlyMap<number, WindowsLockRow>> {
  const result = await (options.windowsReader ?? readWindowsPresence)(
    [...new Set(pids)].filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff),
    folder, ending, options.timeoutMs ?? 2_000, options.signal, layout);
  const held = new Map<number, WindowsLockRow>(pids.map(pid => [pid, result === "skipped" ? "skipped" : "unknown"]));
  if (result === "skipped") return held;
  const rows = "answer" in result ? result.answer?.rows : undefined;
  if ("failure" in result || typeof rows !== "object" || rows === null) {
    options.onDiagnostic?.(layout === "muse" ? "Muse presence files not read." : "Gemini presence files not read.",
      "failure" in result ? result.failure : new Error("Incomplete Windows presence answer"));
    return held;
  }
  const seen = new Set<number>();
  const entries: readonly unknown[] = Array.isArray(rows) ? rows : [rows];
  for (const row of entries) {
    if (typeof row !== "object" || row === null) continue;
    const { Pid: pid, Started: started, Paths: rawPaths } = row as Record<string, unknown>;
    if (typeof pid !== "number" || !held.has(pid)) continue;
    const startedAtMs = windowsStartTime(started);
    const paths = typeof rawPaths === "string" ? [rawPaths] : rawPaths;
    if (seen.has(pid) || startedAtMs === undefined || !Array.isArray(paths)
      || !paths.every((path: unknown) => typeof path === "string" && win32.isAbsolute(path))) held.set(pid, "unknown");
    else held.set(pid, { paths: paths as string[], startedAtMs });
    seen.add(pid);
  }
  return held;
}

async function readWindowsMuseLocks(pids: readonly number[], muse: WindowsMusePresence,
  options: GeminiLockOptions): Promise<ReadonlyMap<number, WindowsMuseLock>> {
  const folder = win32.join(muse.home, "sessions");
  const read = async (rows: readonly ProcessTableRow[]) => {
    const trees = pids.map(pid => [pid, windowsProcessSubtree(rows, pid)] as const);
    const holders = trees.flatMap(([, tree]) => tree.kind === "verified" ? tree.rows.map(row => row.pid) : []);
    const readings = holders.length === 0 ? new Map<number, WindowsLockRow>()
      : await readWindowsLockRows(holders, folder, ".session.lock", options, "muse");
    return new Map(trees.map(([pid, tree]) => [pid, pathsFor(tree, readings)]));
  };
  const initial = await read(muse.rows);
  const paths = [...initial.values()].flatMap(value => value.kind === "paths" ? value.paths : []);
  const lanes = new Map(await Promise.all([...new Set(paths)].map(async path =>
    [path, await classifyMuseLock(muse.home, folder, path, options.onDiagnostic)] as const)));
  const confirmed = [...initial.values()].some(value => value.kind === "paths") ? await read(await muse.refreshRows()) : undefined;
  return new Map([...initial].map(([pid, before]) => [pid, confirmedMuseLock(before, confirmed?.get(pid), lanes)]));
}

async function classifyMuseLock(home: string, sessions: string, path: string, onDiagnostic: GeminiLockOptions["onDiagnostic"]):
  Promise<Readonly<{ kind: "main"; conversation: string }> | Readonly<{ kind: "side_lane" | "unreadable" }>> {
  try {
    const components = win32.relative(sessions, path).split(win32.sep);
    const [year, month, day, rawId, file] = components;
    const sessionId = rawId?.toLowerCase();
    if (components.length !== 5 || !/^\d{4}$/u.test(year ?? "") || !/^\d{2}$/u.test(month ?? "")
      || !/^\d{2}$/u.test(day ?? "") || !isResumeSessionId(sessionId) || file?.toLowerCase() !== ".session.lock") {
      throw new Error("Unexpected Muse presence path");
    }
    return await museSessionLane(home, sessionId, win32.dirname(path)) === "main"
      ? { kind: "main", conversation: sessionId } : { kind: "side_lane" };
  } catch (error: unknown) {
    onDiagnostic?.("Muse session header not read.", error);
    return { kind: "unreadable" };
  }
}

function confirmedMuseLock(
  before: MusePaths, after: MusePaths | undefined, lanes: ReadonlyMap<string, Awaited<ReturnType<typeof classifyMuseLock>>>,
): WindowsMuseLock {
  if (before.kind !== "paths") return before;
  const { startedAtMs, paths } = before;
  if (after === undefined) return { kind: "unreadable", reason: "other", startedAtMs };
  if (after.kind !== "paths") return after;
  if (after.startedAtMs !== startedAtMs || after.paths.length !== paths.length
    || after.paths.some((path, index) => path.toLowerCase() !== paths[index]?.toLowerCase())) {
    return { kind: "unreadable", reason: "changed", startedAtMs };
  }
  const sessions = paths.map(path => lanes.get(path));
  if (sessions.some(lane => lane === undefined || lane.kind === "unreadable")) {
    return { kind: "unreadable", reason: "header", startedAtMs };
  }
  const main = sessions.filter(lane => lane?.kind === "main");
  if (main.length > 1 || (main.length === 0 && paths.length > 0)) return { kind: "unreadable", reason: "ambiguous", startedAtMs };
  return main[0] === undefined ? { kind: "none", startedAtMs } : { kind: "bound", conversation: main[0].conversation, startedAtMs };
}

function pathsFor(tree: ReturnType<typeof windowsProcessSubtree>, readings: ReadonlyMap<number, WindowsLockRow>): MusePaths {
  if (tree.kind === "unreadable") return tree;
  const { startedAtMs } = tree.rows[0];
  const paths = new Map<string, string>();
  for (const row of tree.rows) {
    const reading = readings.get(row.pid);
    if (reading === "skipped") return { kind: "skipped" };
    if (reading === undefined || reading === "unknown") return { kind: "unreadable", reason: "presence", startedAtMs };
    if (row.startedAtMs !== reading.startedAtMs) return { kind: "unreadable", reason: "changed", startedAtMs };
    for (const path of reading.paths) paths.set(path.toLowerCase(), path);
  }
  const ordered = [...paths.values()].sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()));
  return { kind: "paths", paths: ordered, startedAtMs };
}

async function readHeldSubtrees(
  pids: readonly number[], platform: "darwin" | "linux", folder: string, ending: string, options: GeminiLockOptions,
): Promise<ReadonlyMap<number, HeldConversation>> {
  let parents: ReadonlyMap<number, number>;
  try {
    parents = await readProcessParents(options);
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse process tree not read.", error);
    return new Map(pids.map((pid) => [pid, "unknown"]));
  }
  const subtrees = new Map(pids.map((pid) => [pid, processSubtree(pid, parents)]));
  const all = [...new Set([...subtrees.values()].flat())];
  const open = all.length === 0 ? new Map<number, string[]>()
    : platform === "linux" ? await openFilesFromProc(all, options) : await openFilesFromLsof(all, options);
  const absent = new Set(all.filter((pid) => !open.has(pid)));
  if ([...subtrees].some(([root, members]) => members.some((member) => member !== root && absent.has(member)))) {
    const observed = new Set<number>();
    try {
      await readProcessParents(options, observed);
      for (const [root, members] of subtrees) {
        subtrees.set(root, members.filter((member) => member === root || !absent.has(member) || observed.has(member)));
      }
    } catch (error: unknown) {
      options.onDiagnostic?.("Muse process tree not read again.", error);
    }
  }
  return new Map(pids.map((pid) => {
    const subtree = subtrees.get(pid) ?? [];
    if (subtree.length === 0 || subtree.some((member) => !open.has(member))) {
      options.onDiagnostic?.("Muse process files not read.", new Error(`Incomplete process or open file list for PID ${pid}`));
      return [pid, "unknown"];
    }
    return [pid, heldInSubtree(subtree, open, folder, ending)];
  }));
}

function heldInSubtree(
  subtree: readonly number[], open: ReadonlyMap<number, string[]>, folder: string, ending: string,
): HeldConversation {
  let conversation: string | undefined;
  const holderPids: number[] = [];
  for (const pid of subtree) {
    const files = open.get(pid);
    if (files === undefined) return "unknown";
    const held = heldIn(files, folder, ending, true);
    if (held === "none") continue;
    if (held === "unknown" || (conversation !== undefined && conversation !== held.conversation)) return "unknown";
    conversation = held.conversation;
    holderPids.push(pid);
  }
  return conversation === undefined ? "none" : { conversation, holderPids };
}

function processNumber(value: string | undefined, signed = false): number {
  const parsed = Number(value);
  if (value === undefined || !(signed ? /^-?\d+$/u : /^\d+$/u).test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error("Invalid process table number");
  }
  return parsed;
}

export async function readProcessParents(
  options: GeminiLockOptions = {}, observed?: Set<number>,
): Promise<ReadonlyMap<number, number>> {
  const uid = process.geteuid?.();
  const parents = new Map<number, number>();
  const add = (pid: number, parent: number, owner: number) => {
    observed?.add(pid);
    if (pid > 0 && owner === uid) parents.set(pid, parent);
  };
  switch (options.platform ?? process.platform) {
    case "darwin": {
      const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid=,uid="], {
        timeout: options.timeoutMs ?? 2_000, killSignal: "SIGKILL", signal: options.signal,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
      });
      for (const line of stdout.trim().split("\n")) {
        const match = /^\s*(\d+)[ \t]+(\d+)[ \t]+(-?\d+)\s*$/u.exec(line);
        add(processNumber(match?.[1]), processNumber(match?.[2]), processNumber(match?.[3], true));
      }
      break;
    }
    case "linux": {
      const root = options.procRoot ?? "/proc";
      for (const name of await readdir(root)) {
        if (!/^\d+$/u.test(name)) continue;
        const status = await readFile(join(root, name, "status"), "utf8").catch((error: unknown) => {
          if (gone(error)) return undefined;
          throw error;
        });
        if (status === undefined) continue;
        const parent = /^PPid:[ \t]+(\d+)[ \t]*$/mu.exec(status);
        const users = /^Uid:[ \t]+\d+[ \t]+(\d+)[ \t]+\d+[ \t]+\d+[ \t]*$/mu.exec(status);
        add(processNumber(name), processNumber(parent?.[1]), processNumber(users?.[1]));
      }
      break;
    }
    default:
      throw new Error("Process tree is unavailable on this platform");
  }
  return parents;
}

export function processSubtree(root: number, parents: ReadonlyMap<number, number>): readonly number[] {
  if (!parents.has(root)) return [];
  const children = new Map<number, number[]>();
  for (const [pid, parent] of parents) {
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [pid]);
    else siblings.push(pid);
  }
  const subtree = new Set([root]);
  for (const pid of subtree) {
    for (const child of children.get(pid) ?? []) subtree.add(child);
  }
  return [...subtree];
}

/**
 * Whether anyone holds this conversation's lock, suspended or outside Herdr; undefined where it cannot
 * be told. The connector's readers are excluded from the result.
 */
export async function readLockHeld(conversation: string, options: GeminiLockOptions = {}): Promise<boolean | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return undefined;
  try {
    let file: string;
    try {
      const { folder, ending } = conversationsOf(options);
      file = await realpath(join(folder, `${conversation}${ending}`));
    } catch (error: unknown) {
      // No lock file, so nobody is in that conversation. A missing lsof is no such answer.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const excluded = options.includeDescendants ? await connectorSubtree(options) : undefined;
    return platform === "linux" ? await heldInProc(file, options, excluded) : await heldByLsof(file, options, excluded);
  } catch (error: unknown) {
    options.onDiagnostic?.(options.conversations === undefined ? "Gemini conversation lock not read." : "Conversation holders not read.", error);
    return undefined;
  }
}

async function connectorSubtree(options: GeminiLockOptions): Promise<ReadonlySet<number>> {
  const subtree = processSubtree(process.pid, await readProcessParents(options));
  if (subtree.length === 0) throw new Error("Connector process not found");
  return new Set(subtree);
}

async function heldByLsof(file: string, options: GeminiLockOptions, excluded: ReadonlySet<number> | undefined): Promise<boolean> {
  let output: string;
  try {
    ({ stdout: output } = await run(options.lsofPath ?? "/usr/sbin/lsof", ["-n", "-P", "-FpR", "--", file], {
      timeout: options.timeoutMs ?? 2_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
    }));
  } catch (error: unknown) {
    // Exit 1 with nothing printed means no process has the file open.
    const { code, stdout, stderr } = error as { code?: unknown; stdout?: string; stderr?: string };
    if (code !== 1 || stderr !== "" || stdout !== "") throw error;
    return false;
  }
  return output.split(/^p/mu).slice(1).some((record) => excluded === undefined
    ? Number(/^R(\d+)$/mu.exec(record)?.[1]) !== process.pid
    : !excluded.has(processNumber(/^\d+/u.exec(record)?.[0])));
}

const gone = (error: unknown) => ["ENOENT", "ESRCH"].includes(String((error as NodeJS.ErrnoException).code));

async function heldInProc(file: string, options: GeminiLockOptions, excluded: ReadonlySet<number> | undefined): Promise<boolean> {
  const root = options.procRoot ?? "/proc";
  for (const pid of (await readdir(root)).filter((name) => /^\d+$/u.test(name))) {
    try {
      if (!excluded?.has(Number(pid)) && await processHolds(join(root, pid), file, excluded !== undefined)) return true;
    } catch (error: unknown) {
      if (gone(error)) continue;
      // sd-pam and ssh-agent hide their files from their own user. Only a hidden agy could hold the lock.
      if (!["EACCES", "EPERM"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
      // A process that ended since its refusal has no name left to read, and holds nothing.
      const name = await readFile(join(root, pid, "comm"), "utf8").catch((failure: unknown) => {
        if (gone(failure)) return "";
        throw failure;
      });
      if (conversationsOf(options).program.test(name.trim())) throw error;
    }
  }
  return false;
}

async function processHolds(folder: string, file: string, parentChecked: boolean): Promise<boolean> {
  // Another user's processes cannot be read, and cannot be in this user's conversation.
  if ((await stat(folder)).uid !== process.getuid?.()) return false;
  for (const entry of await readdir(join(folder, "fd"))) {
    const target = await readlink(join(folder, "fd", entry)).catch((error: unknown) => {
      if (gone(error)) return undefined;
      throw error;
    });
    if (target !== file) continue;
    if (parentChecked) return true;
    const status = await readFile(join(folder, "status"), "utf8");
    if (Number(/^PPid:\s+(\d+)$/mu.exec(status)?.[1]) !== process.pid) return true;
  }
  return false;
}

/** Muse keeps one folder for all of them, so another file it holds there is no conversation. */
function heldIn(files: readonly string[], folder: string, ending: string, idsOnly: boolean, windows = false): Exclude<HeldConversation, "skipped"> {
  const normalize = (path: string) => win32.normalize(path).toLowerCase();
  const path = windows ? win32 : { basename, dirname };
  const parent = windows ? normalize(folder) : folder;
  const held = new Map<string, string>();
  for (const entry of files) {
    const file = windows ? normalize(entry) : entry;
    if (path.dirname(file) !== parent || !file.endsWith(ending) || held.has(file)) continue;
    const leaf = path.basename(entry);
    const name = leaf.slice(0, leaf.length - ending.length);
    if (!idsOnly || isResumeSessionId(name)) held.set(file, name);
  }
  const [conversation, second] = held.values();
  if (conversation === undefined) return "none";
  return second === undefined && isResumeSessionId(windows ? conversation.toLowerCase() : conversation) ? { conversation } : "unknown";
}

/** A pid left out of the answer was not read. */
async function openFilesFromProc(pids: readonly number[], options: GeminiLockOptions): Promise<Map<number, string[]>> {
  const open = new Map<number, string[]>();
  for (const pid of pids) {
    const folder = join(options.procRoot ?? "/proc", String(pid), "fd");
    try {
      const files: string[] = [];
      for (const entry of await readdir(folder)) {
        // A descriptor closed since the listing has no target.
        const target = await readlink(join(folder, entry)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (target !== undefined) files.push(target);
      }
      open.set(pid, files);
    } catch (error: unknown) {
      options.onDiagnostic?.("Gemini conversation lock not read.", error);
    }
  }
  return open;
}

async function openFilesFromLsof(pids: readonly number[], options: GeminiLockOptions): Promise<Map<number, string[]>> {
  let output: string;
  try {
    ({ stdout: output } = await run(options.lsofPath ?? "/usr/sbin/lsof", ["-n", "-P", "-p", pids.join(","), "-Fpn"], {
      timeout: options.timeoutMs ?? 2_000, killSignal: "SIGKILL", signal: options.signal, maxBuffer: 4 * 1_048_576,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
    }));
  } catch (error: unknown) {
    // lsof exits 1 when one of the pids has gone, and still lists the others without a complaint.
    const { code, stdout, stderr } = error as { code?: unknown; stdout?: string; stderr?: string };
    if (code !== 1 || stderr !== "" || stdout === undefined) {
      options.onDiagnostic?.("Open files not read.", error);
      return new Map();
    }
    output = stdout;
  }
  const open = new Map<number, string[]>();
  let files: string[] | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) open.set(Number(line.slice(1)), files = []);
    else if (line.startsWith("n")) files?.push(line.slice(1));
  }
  return open;
}
