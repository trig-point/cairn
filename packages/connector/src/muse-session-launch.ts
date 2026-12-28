import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";

import { plausibleModel } from "./claude-settings-launch.ts";
import type { ObservedLaunchValues } from "./launch-readback.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE_FOLDER_PATTERN = /^\d{2,4}$/u;
const DEFAULT_TAIL_BYTES = 256 * 1024;

export type MuseSessionLaunchTarget = Readonly<{ sessionId: string }>;

type ReadOptions = Readonly<{ museHome: string; tailBytes?: number }>;

/** `effortUnnamed`: the newest change names a tier no launch can carry, so no older effort stands in. */
export type MuseRecordedLaunch = ObservedLaunchValues & Readonly<{ effortUnnamed?: true }>;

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

/**
 * The model and effort Muse last recorded for the session: the newest metadata fold's model
 * and the newest completed effort change in the session file's tail. `muse serve` session/read
 * folds the same facts but serves no effort outside a snapshot it may not send, measured on 1.5.5.
 */
export async function readMuseSessionLaunch(
  target: MuseSessionLaunchTarget,
  options: ReadOptions,
): Promise<MuseRecordedLaunch> {
  const filePath = await sessionFilePath(target, options.museHome);
  if (filePath === undefined) return {};
  let fileHandle: Awaited<ReturnType<typeof open>>;
  try {
    fileHandle = await open(filePath, "r");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const { size } = await fileHandle.stat();
    const length = Math.min(size, options.tailBytes ?? DEFAULT_TAIL_BYTES);
    const tail = Buffer.alloc(length);
    await fileHandle.read(tail, 0, length, size - length);
    return newestMuseLaunch(tail.toString("utf8").split("\n"));
  } finally {
    await fileHandle.close();
  }
}

/** Walks back from the last line; the newest metadata and effort records each settle their value. */
export function newestMuseLaunch(lines: readonly string[]): MuseRecordedLaunch {
  const fold = museLaunchFold();
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseRecord(lines[index] ?? "");
    if (parsed !== undefined && fold.take(parsed)) break;
  }
  return fold.launch();
}

/**
 * Takes a session file's lines newest first; `take` answers true once nothing older matters.
 * A record from before `sinceMs` is already in the launch's own values and is passed over.
 */
export function museLaunchFold(sinceMs?: number): Readonly<{
  take(line: Record<string, unknown>): boolean;
  launch(): MuseRecordedLaunch;
}> {
  let model: string | undefined;
  let effort: AgentEffortLevel | undefined;
  let effortUnnamed = false;
  let modelSettled = false;
  let effortSettled = false;
  return {
    take(line) {
      for (const record of recordsIn(line)) {
        // `recorded_at` is in microseconds.
        if (sinceMs !== undefined && typeof record.recorded_at === "number" && record.recorded_at / 1000 < sinceMs) continue;
        const facts = recordOf(recordOf(record.payload)?.record);
        if (!modelSettled && record.payload_type === "runtime.session.metadata") {
          model = plausibleModel(facts?.model_id);
          modelSettled = true;
        } else if (!effortSettled && record.payload_type === "runtime.reasoning_effort_reconfigure"
          && (facts?.apply_outcome === undefined || facts.apply_outcome === "completed")) {
          effort = recordedEffort(facts?.effective);
          effortUnnamed = effort === undefined && typeof facts?.effective === "string";
          effortSettled = true;
        }
      }
      return modelSettled && effortSettled;
    },
    launch: () => ({
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(effortUnnamed ? { effortUnnamed: true as const } : {}),
    }),
  };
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
