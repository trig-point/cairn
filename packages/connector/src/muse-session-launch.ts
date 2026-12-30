import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";

import { plausibleModel, type SettingsLaunch } from "./claude-settings-launch.ts";
import { JsonlFileReaderError, openRegularJsonlFile, readJsonlBackwards, type JsonlBackwardCursor } from "./transcript/jsonl-file-reader.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE_FOLDER_PATTERN = /^\d{2,4}$/u;

export type MuseSessionLaunchTarget = Readonly<{ sessionId: string; sinceMs?: number; currentResume?: true }>;

/** `effortUnnamed`: the newest change names a tier no launch can carry, so no older effort stands in. */
export type MuseRecordedLaunch = SettingsLaunch & Readonly<{ effortUnnamed?: true }>;

/** The folder Muse picks from this environment, the same default the Muse proof reads. */
export function resolveMuseHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "muse");
}

/** Where each session's file was last found, so a row is not searched for on every read. */
const foundSessionFiles = new Map<string, string>();

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Muse files a session under the day it started, so the day folders are walked rather than derived from the id. */
export async function sessionFilePath(target: MuseSessionLaunchTarget, museHome: string): Promise<string | undefined> {
  if (!SESSION_ID_PATTERN.test(target.sessionId)) return undefined;
  const sessions = join(museHome, "sessions");
  const key = join(sessions, target.sessionId);
  const found = foundSessionFiles.get(key);
  if (found !== undefined) {
    if (await fileExists(found)) return found;
    foundSessionFiles.delete(key);
  }
  for (const year of await dateFolders(sessions)) {
    for (const month of await dateFolders(join(sessions, year))) {
      for (const day of await dateFolders(join(sessions, year, month))) {
        const candidate = join(sessions, year, month, day, target.sessionId, "session.jsonl");
        if (await fileExists(candidate)) {
          foundSessionFiles.set(key, candidate);
          return candidate;
        }
      }
    }
  }
  return undefined;
}

async function dateFolders(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    // Newest first: the session being read is usually a recent one.
    return entries.filter((entry) => entry.isDirectory() && DATE_FOLDER_PATTERN.test(entry.name)).map((entry) => entry.name).sort().reverse();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function readMuseSessionVersion(
  target: MuseSessionLaunchTarget,
  options: Readonly<{ museHome: string }>,
): Promise<string | undefined> {
  if (!SESSION_ID_PATTERN.test(target.sessionId)) return "no-session-file";
  const filePath = await sessionFilePath(target, options.museHome);
  if (filePath === undefined) return "absent";
  try {
    const fileStats = await stat(filePath);
    return `${fileStats.size}:${fileStats.mtimeMs}`;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : `unreadable:${String(error)}`;
  }
}

/** `cutOff`: the time limit ended this reading with older records still unread. */
export type MuseSessionReading = MuseRecordedLaunch & Readonly<{ mode?: MuseRecordedMode; cutOff?: true; missing?: true }>;

/** `unread`: the newest permission record lacks a field, so no older one stands in. */
type MuseRecordedMode = "bypass" | "default" | "unread";

type Scan = {
  fold: ReturnType<typeof museLaunchFold>;
  /** Records below this offset were read by an earlier scan. */
  floor: number;
  end: number;
  cursor?: JsonlBackwardCursor;
};
type Progress = { end: number; found: MuseSessionReading; scan?: Scan };

/** A reader looks for the launch's model and effort, or for the permission mode alone. */
type MuseSought = "launch" | "mode";

/**
 * The newest model and effort in the session log, each however far back: Muse records one only when it
 * changes. The first reading pages back until both are found; a later one reads what was added since.
 * `muse serve` session/read serves no effort outside a snapshot it may not send, measured on 1.5.5.
 */
export function museSessionLaunchReader(options: Readonly<{ museHome: string; limit: () => AbortSignal; seeks?: MuseSought }>):
  (target: MuseSessionLaunchTarget) => Promise<MuseSessionReading> {
  const sessions = new Map<string, Progress>();
  return async (target) => {
    const filePath = await sessionFilePath(target, options.museHome);
    if (filePath === undefined) return options.seeks === "mode" ? { missing: true } : {};
    if (target.sinceMs !== undefined && options.seeks === "mode") {
      const scan: Scan = { fold: museLaunchFold(target.sinceMs, "mode", target.currentResume), floor: 0, end: 0 };
      return await readOlder(scan, filePath, options.museHome, target.sessionId, options.limit())
        ? scan.fold.launch() : { cutOff: true };
    }
    const { size } = await stat(filePath);
    let progress = sessions.get(filePath);
    if (progress === undefined || size < progress.end) {
      progress = { end: 0, found: {} };
      sessions.set(filePath, progress);
    }
    const signal = options.limit();
    // A scan left over from the last reading is finished first, then whatever was added meanwhile.
    for (let resumed = progress.scan !== undefined; ; resumed = false) {
      progress.scan ??= { fold: museLaunchFold(undefined, options.seeks), floor: progress.end, end: progress.end };
      const { scan } = progress;
      if (!await readOlder(scan, filePath, options.museHome, target.sessionId, signal)) {
        const { mode, ...partial } = newerOver(progress.found, scan.fold.launch());
        // A mode this reading could not finish looking past is no reading.
        void mode;
        return { ...partial, cutOff: true };
      }
      progress.found = newerOver(progress.found, scan.fold.launch());
      progress.end = scan.end;
      delete progress.scan;
      if (!resumed) return progress.found;
    }
  };
}

/** Pages back to the scan's floor or until both values are found; false once the time limit ends it first. */
async function readOlder(scan: Scan, filePath: string, museHome: string, sessionId: string, signal: AbortSignal): Promise<boolean> {
  const makeError = (code: ConstructorParameters<typeof JsonlFileReaderError>[0], message: string) => new JsonlFileReaderError(code, message);
  for (;;) {
    const page = await readJsonlBackwards({ label: "Muse", homePath: museHome, sessionId,
      ...(scan.cursor === undefined ? {} : { cursor: scan.cursor }), makeError,
      openSessionFile: async (fileSystem) => await openRegularJsonlFile(filePath, fileSystem, "Muse", makeError) });
    if (scan.cursor === undefined) scan.end = page.followCursor.offset;
    for (const record of page.records) {
      if (record.startOffset < scan.floor) return true;
      if (scan.fold.take(parseRecord(record.raw))) return true;
    }
    if (page.reachedStart) return true;
    scan.cursor = page.beforeCursor;
    // Looked at after a page, so every reading gets further than the last.
    if (signal.aborted) return false;
  }
}

/** Field by field; an effort and "no name for it" are one field, so either clears the other. */
function newerOver(older: MuseSessionReading, newer: MuseSessionReading): MuseSessionReading {
  const mode = newer.mode ?? older.mode;
  const model = newer.model ?? older.model;
  const { effort, effortUnnamed } = newer.effort !== undefined || newer.effortUnnamed === true ? newer : older;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(effortUnnamed === undefined ? {} : { effortUnnamed }),
    ...(mode === undefined ? {} : { mode }),
  };
}

function recordedAtMs(record: Record<string, unknown>): number | undefined {
  const { recorded_at: micros } = record;
  return typeof micros === "number" && Number.isFinite(micros) ? micros / 1000 : undefined;
}

/**
 * Takes a session file's lines newest first; `take` answers true once nothing older matters.
 * A record from before `sinceMs` is already in the launch's own values and is passed over.
 * Switch confirmation also stops at the latest resume because another process can start in the same second.
 */
export function museLaunchFold(sinceMs?: number, seeks: MuseSought = "launch", currentResume = false): Readonly<{
  take(line: Record<string, unknown> | undefined): boolean;
  launch(): MuseSessionReading;
}> {
  let mode: MuseRecordedMode | undefined;
  let resumed = false;
  let model: string | undefined;
  let effort: AgentEffortLevel | undefined;
  let effortUnnamed = false;
  let modelSettled = false;
  let effortSettled = false;
  const settled = () => seeks === "mode" ? !currentResume && mode !== undefined : modelSettled && effortSettled;
  return {
    take(line) {
      if (line === undefined) {
        if (seeks !== "mode") return false;
        mode = "unread";
        return true;
      }
      for (const record of recordsIn(line)) {
        const at = recordedAtMs(record) ?? -Infinity;
        if (currentResume && record.payload_type === "session.resumed") {
          resumed = at >= (sinceMs ?? Infinity);
          return true;
        }
        if (sinceMs !== undefined && at < sinceMs) continue;
        const facts = recordOf(recordOf(record.payload)?.record);
        if (!modelSettled && record.payload_type === "runtime.session.metadata") {
          model = plausibleModel(facts?.model_id);
          modelSettled = true;
        } else if (!effortSettled && record.payload_type === "runtime.reasoning_effort_reconfigure"
          && (facts?.apply_outcome === undefined || facts.apply_outcome === "completed")) {
          effort = recordedEffort(facts?.effective);
          effortUnnamed = effort === undefined && typeof facts?.effective === "string";
          effortSettled = true;
        } else if (seeks === "mode" && mode === undefined && record.payload_type === "runtime.session.permission_profile_committed") {
          mode = recordedMode(recordOf(recordOf(record.payload)?.resolved_snapshot));
        }
      }
      return settled();
    },
    launch: () => ({
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(effortUnnamed ? { effortUnnamed: true as const } : {}),
      ...(mode === undefined || (currentResume && !resumed) ? {} : { mode }),
    }),
  };
}

/** Bypass is both at once: no file is fenced off and no action asks. */
function recordedMode(snapshot: Record<string, unknown> | undefined): MuseRecordedMode {
  const files = recordOf(snapshot?.filesystem)?.mode;
  const approval = snapshot?.approval;
  if (files === "unrestricted" && approval === "allow_all") return "bypass";
  if (files === "managed" && approval === "on_request") return "default";
  return "unread";
}

/** One line's records newest first: the line itself, then a retained frame's children in reverse. */
function recordsIn(line: Record<string, unknown>): Record<string, unknown>[] {
  const records = [line];
  const children = Array.isArray(line.children) ? line.children : [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = recordOf(children[index]);
    const inner = typeof child?.record_json === "string" ? parseRecord(child.record_json) : undefined;
    // A record with no time of its own is as old as the frame that holds it.
    if (inner !== undefined) records.push({ recorded_at: line.recorded_at, ...inner });
  }
  return records;
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    return recordOf(JSON.parse(line) as unknown);
  } catch (error: unknown) {
    // A line still being written is not JSON yet.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The log spells `x_high` where the wire says `xhigh`; tiers outside the wire union are dropped. */
function recordedEffort(value: unknown): AgentEffortLevel | undefined {
  if (typeof value !== "string") return undefined;
  const effort = value === "x_high" ? "xhigh" : value;
  return agentKindAcceptsEffort("muse", effort) ? effort as AgentEffortLevel : undefined;
}
