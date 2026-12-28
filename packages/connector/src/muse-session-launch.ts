import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";

import { plausibleModel } from "./claude-settings-launch.ts";
import type { ObservedLaunchValues } from "./launch-readback.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATE_FOLDER_PATTERN = /^\d{2,4}$/u;
const DEFAULT_TAIL_BYTES = 256 * 1024;

export type MuseSessionLaunchTarget = Readonly<{ sessionId: string }>;

type ReadOptions = Readonly<{ museHome: string; tailBytes?: number }>;

/** Muse files a session under the day it started, so the day folders are walked rather than derived from the id. */
async function sessionFilePath(target: MuseSessionLaunchTarget, museHome: string): Promise<string | undefined> {
  if (!SESSION_ID_PATTERN.test(target.sessionId)) return undefined;
  const sessions = join(museHome, "sessions");
  for (const year of await dateFolders(sessions)) {
    for (const month of await dateFolders(join(sessions, year))) {
      for (const day of await dateFolders(join(sessions, year, month))) {
        const candidate = join(sessions, year, month, day, target.sessionId, "session.jsonl");
        try {
          await stat(candidate);
          return candidate;
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
  }
  return undefined;
}

async function dateFolders(folder: string): Promise<string[]> {
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && DATE_FOLDER_PATTERN.test(entry.name)).map((entry) => entry.name);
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
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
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
): Promise<ObservedLaunchValues> {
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
export function newestMuseLaunch(lines: readonly string[]): ObservedLaunchValues {
  let model: string | undefined;
  let effort: AgentEffortLevel | undefined;
  let modelSettled = false;
  let effortSettled = false;
  for (let index = lines.length - 1; index >= 0 && !(modelSettled && effortSettled); index -= 1) {
    for (const record of recordsIn(lines[index] ?? "")) {
      const payload = recordOf(record.payload);
      const facts = recordOf(payload?.record);
      if (!modelSettled && record.payload_type === "runtime.session.metadata") {
        model = plausibleModel(facts?.model_id);
        modelSettled = true;
      } else if (!effortSettled && record.payload_type === "runtime.reasoning_effort_reconfigure"
        && (facts?.apply_outcome === undefined || facts.apply_outcome === "completed")) {
        effort = recordedEffort(facts?.effective);
        effortSettled = true;
      }
      if (modelSettled && effortSettled) break;
    }
  }
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** One line's records newest first: the line itself, then a retained frame's children in reverse. */
function recordsIn(line: string): Record<string, unknown>[] {
  const parsed = parseRecord(line);
  if (parsed === undefined) return [];
  const records = [parsed];
  const children = Array.isArray(parsed.children) ? parsed.children : [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = recordOf(children[index]);
    const inner = typeof child?.record_json === "string" ? parseRecord(child.record_json) : undefined;
    if (inner !== undefined) records.push(inner);
  }
  return records;
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    return recordOf(JSON.parse(line) as unknown);
  } catch {
    return undefined;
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
