import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { cairnFolder, STATE_HOME_FALLBACK_SEGMENTS } from "@cairn/contract/config";
import { ACTIVE_RUN_LABEL_MAX, type RawActiveRun, type RawAgentSnapshot, type RawFeedEvent } from "@cairn/contract/fleet";

import { isProcessAlive } from "./claude-session-status.ts";

const MAX_RECORD_BYTES = 16 * 1024;
/** run-and-notify's own ceiling range; a value outside it is not a record written by that tool. */
const MAX_CEILING_MS = 2_147_483_647;

/** Where run-and-notify publishes one record per herdr session and pane. */
export function activeRunDirectory(environment: Readonly<{ XDG_STATE_HOME?: string }>, home: string): string {
  return join(cairnFolder(environment.XDG_STATE_HOME || join(home, ...STATE_HOME_FALLBACK_SEGMENTS)), "run-and-notify");
}

type ReaderOptions = Readonly<{
  directory: string;
  /** The herdr session label this process serves; pane ids repeat across sessions. */
  session: string;
  onDiagnostic: (message: string, error?: unknown) => void;
  isAlive?: (pid: number) => boolean;
  /** Wall-clock milliseconds; tests step it. */
  now?: () => number;
}>;

/**
 * Stamps each pane on a complete list with the run-and-notify run it waits on (CAI-6101). Only a
 * record whose runner is alive and whose ceiling has not passed is stamped; a missing, unreadable or
 * malformed record leaves the pane unchanged.
 */
export class ActiveRunReader {
  readonly #options: ReaderOptions;

  public constructor(options: ReaderOptions) {
    this.#options = options;
  }

  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list") return event;
    return { ...event, agents: event.agents.map((agent) => this.#stamped(agent)) };
  }

  #stamped(agent: RawAgentSnapshot): RawAgentSnapshot {
    const { active_run: incoming, ...unstamped } = agent;
    void incoming;
    const run = this.#liveRun(agent.pane_id);
    return run === undefined ? unstamped : { ...unstamped, active_run: run };
  }

  #liveRun(paneId: string): RawActiveRun | undefined {
    const { directory, session } = this.#options;
    const text = this.#readRecord(join(directory, `${hexOf(session)}-${hexOf(paneId)}.json`));
    const record = text === undefined ? undefined : parseRunnerRecord(text);
    if (record === undefined || record.session !== session || record.pane !== paneId) return undefined;
    const startedAtMs = Date.parse(record.startedAt);
    const now = (this.#options.now ?? Date.now)();
    if (!Number.isFinite(startedAtMs) || startedAtMs + record.ceilingMs <= now) return undefined;
    if (!(this.#options.isAlive ?? isProcessAlive)(record.pid)) return undefined;
    return { label: record.label.slice(0, ACTIVE_RUN_LABEL_MAX), started_at: record.startedAt };
  }

  #readRecord(path: string): string | undefined {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(path, "r");
      const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
      return bytesRead > MAX_RECORD_BYTES ? undefined : buffer.subarray(0, bytesRead).toString("utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.#options.onDiagnostic(`Active run record ${path} unreadable; the pane reads as no run`, error);
      }
      return undefined;
    } finally {
      // A throw from here would replace the read result and escape into the feed.
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch (error: unknown) {
          this.#options.onDiagnostic(`Active run record ${path} did not close`, error);
        }
      }
    }
  }
}

function hexOf(text: string): string {
  return Buffer.from(text, "utf8").toString("hex");
}

type RunnerRecord = Readonly<{ pid: number; session: string; pane: string; label: string; ceilingMs: number; startedAt: string }>;

function parseRunnerRecord(text: string): RunnerRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { pid, session, pane, label, ceilingMs, startedAt } = parsed as Record<string, unknown>;
  return Number.isSafeInteger(pid) && (pid as number) > 0 && typeof session === "string" && typeof pane === "string"
    && typeof label === "string" && label.trim().length > 0
    && Number.isInteger(ceilingMs) && (ceilingMs as number) >= 1 && (ceilingMs as number) <= MAX_CEILING_MS
    && typeof startedAt === "string"
    ? { pid: pid as number, session, pane, label: label.trim(), ceilingMs: ceilingMs as number, startedAt }
    : undefined;
}
