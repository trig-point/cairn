import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, utimes } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type JournalDirection = "forward" | "open" | "back";
export const JOURNAL_ENDS = ["completed", "went-back", "refused", "stayed", "failed"] as const;
export type JournalEnd = (typeof JOURNAL_ENDS)[number];
export type JournalAhead = { machine: string; role: "host" | "gateways"; number: number; runsOn: string | null };

type JournalStep = {
  name: string;
  state: "waiting" | "begun" | "finished" | "undoing" | "undone";
  at: string | null;
  reason: string | null;
  ahead?: JournalAhead | undefined;
  removalNeedsVerification?: true | undefined;
};

export type RunJournal = {
  version: 1;
  run: string;
  id: string;
  startedAt: string;
  recordAt?: string;
  gatewayPair?: { old: string; destination: string };
  direction: JournalDirection;
  directionAt?: string;
  reason: string | null;
  end: JournalEnd | null;
  steps: JournalStep[];
};

export type JournalReading<Value extends RunJournal = RunJournal> =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "run"; run: Value }>
  | Readonly<{ kind: "unreadable"; path: string; cause: string }>;

export const RUN_JOURNAL_FILENAME = "run-journal.mts";

export const PROGRAM_RUN_SEEN_EVERY_MILLISECONDS = 10_000;
export const PROGRAM_RUN_SILENT_AFTER_MILLISECONDS = 3 * PROGRAM_RUN_SEEN_EVERY_MILLISECONDS;

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const reason = (value: unknown) => value === null || nonempty(value);
export const isJournalName = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]*$/u.test(value);

function timestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/u.exec(value);
  if (!match) return false;
  const date = new Date(`${match[1]}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(`${match[1]}T`);
}

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}

function isAhead(value: unknown): boolean {
  return fields(value, ["machine", "role", "number", "runsOn"]) && nonempty(value.machine)
    && (value.role === "host" || value.role === "gateways") && Number.isSafeInteger(value.number)
    && Number(value.number) > 0 && reason(value.runsOn);
}

function isStep(value: unknown): value is JournalStep {
  return fields(value, ["name", "state", "at", "reason", "ahead", "removalNeedsVerification"]) && isJournalName(value.name)
    && ["waiting", "begun", "finished", "undoing", "undone"].some(state => state === value.state)
    && (value.at === null || timestamp(value.at)) && reason(value.reason)
    && (value.ahead === undefined || isAhead(value.ahead))
    && (value.removalNeedsVerification === undefined
      || (value.name === "remove-source" && value.state === "begun" && value.removalNeedsVerification === true));
}

function isHandoffAgent(value: unknown): boolean {
  return fields(value, ["name", "machine"]) && nonempty(value.name) && nonempty(value.machine);
}

function isMoveSummary(value: unknown): boolean {
  return fields(value, ["awayMilliseconds", "connectedMachines", "oldCopyKept", "stoppedAtStep"])
    && (value.awayMilliseconds === undefined || (Number.isSafeInteger(value.awayMilliseconds) && Number(value.awayMilliseconds) >= 0))
    && (value.connectedMachines === undefined || (Number.isSafeInteger(value.connectedMachines) && Number(value.connectedMachines) >= 0))
    && (value.oldCopyKept === undefined || typeof value.oldCopyKept === "boolean")
    && (value.stoppedAtStep === undefined || isJournalName(value.stoppedAtStep));
}

export function isRunJournal(value: unknown): value is RunJournal {
  return fields(value, ["version", "run", "id", "startedAt", "direction", "directionAt", "reason", "end", "steps", "recordAt", "agentsWithoutHandoff", "summary", "gatewayPair"])
    && value.version === 1 && isJournalName(value.run) && nonempty(value.id) && timestamp(value.startedAt)
    && (value.recordAt === undefined || timestamp(value.recordAt))
    && (value.agentsWithoutHandoff === undefined || (Array.isArray(value.agentsWithoutHandoff) && value.agentsWithoutHandoff.every(isHandoffAgent)))
    && (value.gatewayPair === undefined || (fields(value.gatewayPair, ["old", "destination"]) && nonempty(value.gatewayPair.old)
      && nonempty(value.gatewayPair.destination) && value.gatewayPair.old !== value.gatewayPair.destination))
    && (value.summary === undefined || isMoveSummary(value.summary))
    && ["forward", "open", "back"].some(direction => direction === value.direction)
    && (value.directionAt === undefined || timestamp(value.directionAt)) && reason(value.reason)
    && (value.end === null || JOURNAL_ENDS.some(end => end === value.end))
    && Array.isArray(value.steps) && value.steps.length > 0 && value.steps.every(isStep)
    && new Set(value.steps.map(step => step.name)).size === value.steps.length;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export async function readRunJournal(path: string): Promise<JournalReading> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRunJournal(value)) throw new Error("Invalid run journal");
    return { kind: "run", run: value };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "none" };
    return { kind: "unreadable", path, cause: error instanceof Error ? error.message : String(error) };
  }
}

export type JournalWriter = (path: string, text: string) => Promise<void>;

/** Escalating pauses between rename retries while a scanner holds the file (~500 ms total). */
export const JOURNAL_REPLACE_DELAYS_MS = [20, 40, 80, 140, 220] as const;

/** Retries replacement while another program (such as a Windows scanner) holds the file for a moment. */
async function replaceWhileHeld(
  temporary: string,
  target: string,
  replace: (temporary: string, target: string) => Promise<void>,
  pause: (milliseconds: number) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { await replace(temporary, target); return; } catch (error) {
      const code = errorCode(error);
      const waitMs = JOURNAL_REPLACE_DELAYS_MS[attempt];
      if ((code !== "EPERM" && code !== "EBUSY") || waitMs === undefined) throw error;
      await pause(waitMs);
    }
  }
}

export async function writeRunJournalAtomically(
  path: string,
  text: string,
  replace: (temporary: string, target: string) => Promise<void> = rename,
  pause: (milliseconds: number) => Promise<unknown> = delay,
): Promise<void> {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await replaceWhileHeld(temporary, path, replace, pause);
  } catch (error) {
    try { await unlink(temporary); } catch (cleanupError) {
      if (errorCode(cleanupError) !== "ENOENT") throw new AggregateError([error, cleanupError], `Could not save or clean up ${path}`, { cause: cleanupError });
    }
    throw error;
  }
  if (process.platform === "win32") return;
  try {
    const directory = await open(folder, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (!["EACCES", "EPERM", "EINVAL", "ENOTSUP"].some(code => code === errorCode(error))) {
      throw new Error(`${path} is written, but may not survive a power cut`, { cause: error });
    }
  }
}

export async function saveRunJournal(path: string, run: RunJournal, write: JournalWriter = writeRunJournalAtomically): Promise<void> {
  if (!isRunJournal(run)) throw new Error("Invalid run journal");
  await write(path, `${JSON.stringify(run, null, 2)}\n`);
}

/** The caller holds the run lock across the read and write. */
export async function setJournalDirection(path: string, direction: Exclude<JournalDirection, "forward">, reason: string,
  steps?: RunJournal["steps"], write?: JournalWriter, read = readRunJournal): Promise<RunJournal> {
  const current = await read(path);
  if (current.kind === "none") throw new Error(`No run journal at ${path}`);
  if (current.kind === "unreadable") throw new Error(`Can't read ${path}: ${current.cause}`);
  if (current.run.direction !== "forward" || current.run.end !== null) return current.run;
  const next = { ...current.run, direction, directionAt: new Date().toISOString(), reason, steps: steps ?? current.run.steps };
  await saveRunJournal(path, next, write);
  return next;
}

export async function showJournalAlive(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}

export async function journalSeenAt(path: string): Promise<number | undefined> {
  try { return (await stat(path)).mtimeMs; } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

export type ProgramRunProgress = Readonly<{ step: string | null; since: string; next: string | null; reason: string | null }>;

export function programRunProgress({ steps, direction, startedAt, reason, end }: RunJournal): ProgramRunProgress {
  const ahead = direction === "back" ? steps.filter(({ state }) => state !== "waiting" && state !== "undone").reverse()
    : steps.filter(({ state }) => state !== "finished");
  const [current, next] = ahead;
  const last = steps.reduce((latest, { at }) => at !== null && at > latest ? at : latest, startedAt);
  return { step: current?.name ?? null, since: current?.at ?? last, next: next?.name ?? null,
    reason: end === null ? current?.reason ?? reason : reason };
}
