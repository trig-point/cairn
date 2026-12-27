import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isResumeSessionId } from "@cairn/contract";

import { heldByLsof, openFilesFromLsof } from "./gemini-lock.ts";
import { readProcessTable } from "./process-table.ts";

/** The conversation the Muse in a pane holds. `unknown` covers a failed reading and any disagreement. */
export type MuseConversation = Readonly<{ conversation: string; pid: number }> | "none" | "unknown";

export interface MuseProofOptions {
  /** Muse's data folder; defaults to the one Muse itself would pick from this environment. */
  readonly dataHome?: string;
  readonly lsofPath?: string;
  readonly timeoutMs?: number;
  readonly readProcesses?: typeof readProcessTable;
  readonly onDiagnostic?: (message: string, error: unknown) => void;
}

const MUSE_BINARY = /^muse-bin-\d/u;

function registryFolder(options: MuseProofOptions): string {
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

/**
 * Muse holds one registry file open for the conversation it is in now. A file nobody holds stays
 * behind after a kill, so only an open one counts, and its own content has to name the same
 * conversation and process.
 */
export async function readMuseConversation(processInfo: unknown, options: MuseProofOptions = {}): Promise<MuseConversation> {
  const pid = foregroundMuse(processInfo);
  if (typeof pid !== "number") return pid;
  try {
    const files = (await openFilesFromLsof([pid], options)).get(pid);
    if (files === undefined) return "unknown";
    const folder = await realpath(registryFolder(options));
    const held = new Set(files.filter((file) => dirname(file) === folder && isResumeSessionId(basename(file, ".json"))));
    const [file, second] = held;
    if (file === undefined) return "none";
    if (second !== undefined) return "unknown";
    const saved = JSON.parse(await readFile(file, "utf8")) as { session_id?: unknown; process_generation_hint?: unknown };
    const conversation = basename(file, ".json");
    return saved.session_id === conversation && saved.process_generation_hint === `pid=${String(pid)}`
      ? { conversation, pid } : "unknown";
  } catch (error: unknown) {
    options.onDiagnostic?.("Muse conversation not read.", error);
    return "unknown";
  }
}

/** Whether any process holds this conversation, suspended or outside Herdr; undefined where it cannot be told. */
export async function readMuseConversationHeld(conversation: string, options: MuseProofOptions = {}): Promise<boolean | undefined> {
  try {
    let file: string;
    try {
      file = await realpath(join(registryFolder(options), `${conversation}.json`));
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

/** Whether a Muse lives anywhere under the pane's shell, so a suspended one counts; undefined where it cannot be told. */
export async function readPaneRunsMuse(processInfo: unknown, options: MuseProofOptions = {}): Promise<boolean | undefined> {
  const shell = (processInfo as { shell_pid?: unknown } | undefined)?.shell_pid;
  if (typeof shell !== "number" || !Number.isSafeInteger(shell) || shell <= 0) return undefined;
  const table = await (options.readProcesses ?? readProcessTable)({
    platform: "posix", timeoutMs: options.timeoutMs ?? 2_000, maxBufferBytes: 4 * 1_048_576,
  });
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
  return table.rows.some((row) => row.pid !== undefined && under.has(row.pid) && MUSE_BINARY.test(row.basename ?? ""));
}
