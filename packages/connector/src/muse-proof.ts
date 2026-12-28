import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { isResumeSessionId } from "@cairn/contract";

import { heldByLsof, openFilesFromLsof, type HeldConversation } from "./gemini-lock.ts";
import type { ProcessTableRead } from "./process-table.ts";

/** The conversation the Muse in a pane holds. `unknown` covers a failed reading and any disagreement. */
export type MuseConversation = Readonly<{ conversation: string; pid: number }> | "none" | "unknown";

export interface MuseProofOptions {
  /** Muse's data folder; defaults to the one Muse itself would pick from this environment. */
  readonly dataHome?: string;
  readonly lsofPath?: string;
  readonly psPath?: string;
  readonly timeoutMs?: number;
  readonly onDiagnostic?: (message: string, error: unknown) => void;
}

const MUSE_BINARY = /^muse-bin-\d/u;
const run = promisify(execFile);

export function museRegistryFolder(options: MuseProofOptions): string {
  const dataHome = options.dataHome ?? (process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"));
  return join(dataHome, "muse", "runtime", "muse", "sessions");
}

/** The muse-bin of the pane's foreground group, which is not always the group's leader. */
function foregroundMuse(processInfo: unknown): number | "none" | "unknown" {
  const processes = (processInfo as { foreground_processes?: unknown } | undefined)?.foreground_processes;
  if (!Array.isArray(processes)) return "unknown";
  const pids = processes.flatMap((entry: { pid?: unknown; argv?: unknown }) => {
    const program: unknown = Array.isArray(entry?.argv) ? entry.argv[0] : undefined;
    return typeof program === "string" && MUSE_BINARY.test(basename(program)) && typeof entry.pid === "number" ? [entry.pid] : [];
  });
  const [pid, second] = pids;
  if (pid === undefined) return "none";
  return second === undefined ? pid : "unknown";
}

/** Whether a registry file's content names this conversation and this process. */
export function museFileAgrees(content: string, conversation: string, pid: number): boolean {
  const saved = JSON.parse(content) as { session_id?: unknown; process_generation_hint?: unknown };
  return saved.session_id === conversation && saved.process_generation_hint === `pid=${String(pid)}`;
}

async function conversationOf(pid: number, files: readonly string[], options: MuseProofOptions): Promise<HeldConversation> {
  const folder = await realpath(museRegistryFolder(options));
  const held = new Set(files.filter((file) => dirname(file) === folder && isResumeSessionId(basename(file, ".json"))));
  const [file, second] = held;
  if (file === undefined) return "none";
  if (second !== undefined) return "unknown";
  const conversation = basename(file, ".json");
  return museFileAgrees(await readFile(file, "utf8"), conversation, pid) ? { conversation } : "unknown";
}

/**
 * Muse holds one registry file open for the conversation it is in now. A file nobody holds stays
 * behind after a kill, so only an open one counts. One lsof answers for all the processes asked about.
 */
export async function readMuseHeld(pids: readonly number[], options: MuseProofOptions = {}): Promise<Map<number, HeldConversation>> {
  const read = new Map<number, HeldConversation>(pids.map((pid) => [pid, "unknown"]));
  try {
    const open = await openFilesFromLsof(pids, options);
    for (const pid of pids) {
      const files = open.get(pid);
      if (files === undefined) continue;
      try {
        read.set(pid, await conversationOf(pid, files, options));
      } catch (error: unknown) {
        options.onDiagnostic?.("Muse conversation not read.", error);
      }
    }
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse conversation not read.", error);
  }
  return read;
}

export async function readMuseConversation(processInfo: unknown, options: MuseProofOptions = {}): Promise<MuseConversation> {
  const pid = foregroundMuse(processInfo);
  if (typeof pid !== "number") return pid;
  const held = (await readMuseHeld([pid], options)).get(pid)!;
  return typeof held === "string" ? held : { conversation: held.conversation, pid };
}

/** Whether any process holds this conversation, suspended or outside Herdr; undefined where it cannot be told. */
export async function readMuseConversationHeld(conversation: string, options: MuseProofOptions = {}): Promise<boolean | undefined> {
  try {
    let file: string;
    try {
      file = await realpath(join(museRegistryFolder(options), `${conversation}.json`));
    } catch (error: unknown) {
      // No registry file, so nobody is in that conversation.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    return await heldByLsof(file, options);
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse conversation holders not read.", error);
    return undefined;
  }
}

/** Whether a Muse lives under the pane's shell or on its terminal, so a suspended one counts; undefined where it cannot be told. */
export async function readPaneRunsMuse(
  processInfo: unknown, readProcesses: () => Promise<ProcessTableRead>, options: MuseProofOptions = {},
): Promise<boolean | undefined> {
  const shell = (processInfo as { shell_pid?: unknown } | undefined)?.shell_pid;
  if (typeof shell !== "number" || !Number.isSafeInteger(shell) || shell <= 0) return undefined;
  const table = await readProcesses();
  // A table without the pane's shell says nothing about what runs under it.
  if (table.kind !== "ok" || !table.rows.some((row) => row.pid === shell)) {
    options.onDiagnostic?.("Muse processes not read.", new Error(table.kind === "ok" ? "shell not listed" : table.detail));
    return undefined;
  }
  const under = new Set([shell]);
  for (let size = 0; size !== under.size;) {
    size = under.size;
    for (const row of table.rows) if (row.pid !== undefined && row.parentPid !== undefined && under.has(row.parentPid)) under.add(row.pid);
  }
  const muses = table.rows.flatMap((row) => row.pid !== undefined && MUSE_BINARY.test(row.basename ?? "") ? [row.pid] : []);
  if (muses.some((pid) => under.has(pid))) return true;
  // A Muse whose launcher ended alone hangs under no shell any more, but keeps the pane's terminal.
  return muses.length === 0 ? false : await sharesTerminal(shell, muses, options);
}

/** Undefined where a terminal cannot be read, also for a process that ended since the table was taken. */
async function sharesTerminal(shell: number, pids: readonly number[], options: MuseProofOptions): Promise<boolean | undefined> {
  try {
    const { stdout } = await run(options.psPath ?? "/bin/ps", ["-o", "pid=,tty=", "-p", [shell, ...pids].join(",")], {
      timeout: options.timeoutMs ?? 2_000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
    });
    const terminals = new Map(stdout.split("\n").map((line) => {
      const [pid, terminal] = line.trim().split(/\s+/u);
      return [Number(pid), terminal];
    }));
    const own = terminals.get(shell);
    // "??" is a process with no terminal at all, and two of those share none.
    if (own === undefined || own.startsWith("?") || pids.some((pid) => terminals.get(pid) === undefined)) {
      throw new Error("A terminal is not listed");
    }
    return pids.some((pid) => terminals.get(pid) === own);
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse process terminals not read.", error);
    return undefined;
  }
}
