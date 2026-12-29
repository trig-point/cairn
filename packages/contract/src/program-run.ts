import { z } from "zod";
import { dirname, join } from "node:path";
import { resolveFleetStatePath, type ConfigEnvironment } from "./config.ts";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "./config-writer.ts";
import { readHostFile, removeHostFile, UnreadableHostFile } from "./host-record.ts";
import { isJournalName, isRunJournal, journalSeenAt, saveRunJournal, setJournalDirection, showJournalAlive,
  type JournalAhead, type JournalReading, type JournalWriter, type RunJournal } from "./run-journal.ts";

export { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress,
  type ProgramRunProgress } from "./run-journal.ts";

export type ProgramRun = RunJournal & { direction: "forward" | "back"; end: "completed" | "went-back" | null };
export type ProgramRunReading = JournalReading<ProgramRun>;

function isMoveJournal(run: RunJournal): run is ProgramRun {
  return (run.direction === "forward" || run.direction === "back")
    && (run.end === null || run.end === "completed" || run.end === "went-back");
}

/** An error that a step throws because a machine is ahead; the journal keeps which one. */
export class MachineAhead extends Error {
  public readonly ahead: JournalAhead;
  public constructor(message: string, ahead: JournalAhead, options?: ErrorOptions) {
    super(message, options);
    this.ahead = ahead;
  }
}
export const aheadIn = (error: unknown) => error instanceof MachineAhead ? error.ahead : undefined;

/** The run that moves the host or the gateways to another machine. */
export const ROLE_MOVE_RUN = "role-move";

/** Whether going on with a role move can still start the old or the new side. */
export function canStillStartASide({ direction, steps }: Pick<ProgramRun, "direction" | "steps">): boolean {
  const stateOf = (step: string) => steps.find(({ name }) => name === step)?.state;
  if (direction === "forward") return (stateOf("done") ?? "waiting") === "waiting";
  // On the way back a step that never began is passed over.
  return stateOf("start-old-again") !== "undone" && stateOf("start-old-again") !== "waiting";
}

export function resolveProgramRunPath(run: string, environment: ConfigEnvironment = process.env): string {
  if (!isJournalName(run)) throw new Error("Invalid run name");
  return join(dirname(resolveFleetStatePath(undefined, environment)), "program-runs", `${run}.json`);
}

/** An unreadable journal is its own answer, never "none": a run may be open behind it. */
export async function readProgramRun(run: string, environment: ConfigEnvironment = process.env): Promise<ProgramRunReading> {
  const path = resolveProgramRunPath(run, environment);
  return readMoveJournal(path);
}

const moveJournalSchema = z.custom<ProgramRun>(value => isRunJournal(value) && isMoveJournal(value));

async function readMoveJournal(path: string): Promise<ProgramRunReading> {
  try {
    const run = await readHostFile(path, moveJournalSchema);
    return run === undefined ? { kind: "none" } : { kind: "run", run };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", path, cause: error.reason };
  }
}

function writer(operations?: ConfigWriteOperations): JournalWriter {
  return (path, text) => writeConfigFileAtomically(path, text, { replaceExisting: true, flushFolder: true }, operations);
}

export async function saveProgramRun(run: ProgramRun, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<void> {
  if (!isMoveJournal(run)) throw new Error("Invalid move journal direction or end");
  await saveRunJournal(resolveProgramRunPath(run.run, environment), run, writer(operations));
}

export async function turnProgramRunBack(run: string, reason: string, steps: ProgramRun["steps"], environment: ConfigEnvironment,
  operations?: ConfigWriteOperations): Promise<ProgramRun> {
  const journal = await setJournalDirection(resolveProgramRunPath(run, environment), "back", reason, steps, writer(operations), readMoveJournal);
  if (!isMoveJournal(journal)) throw new Error("Invalid move journal direction or end");
  return journal;
}

export const showProgramRunAlive = (run: string, environment: ConfigEnvironment = process.env) => showJournalAlive(resolveProgramRunPath(run, environment));
export const programRunSeenAt = (run: string, environment: ConfigEnvironment = process.env) => journalSeenAt(resolveProgramRunPath(run, environment));

export const removeProgramRun = (run: string, environment: ConfigEnvironment = process.env): Promise<boolean> => removeHostFile(resolveProgramRunPath(run, environment));

/** Writes the journal of a new run with every step waiting. An open or unreadable run of the same kind refuses it. */
export async function openProgramRun(request: Readonly<{ run: string; id: string; steps: readonly string[] }>, environment: ConfigEnvironment = process.env,
  operations?: ConfigWriteOperations): Promise<ProgramRun> {
  const current = await readProgramRun(request.run, environment);
  if (current.kind === "unreadable") throw new Error(`Can't read ${current.path}: ${current.cause}`);
  if (current.kind === "run" && current.run.end === null) throw new Error(`${current.run.id} is still running.`);
  const opened: ProgramRun = { version: 1, run: request.run, id: request.id, startedAt: new Date().toISOString(), direction: "forward", reason: null, end: null,
    steps: request.steps.map((name) => ({ name, state: "waiting", at: null, reason: null })) };
  await saveProgramRun(opened, environment, operations);
  return opened;
}
