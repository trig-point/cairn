import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rename, rmdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { basename, dirname, join } from "node:path";
import { resolveFleetStatePath, withSystemHome, type ConfigEnvironment } from "./config.ts";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "./config-writer.ts";
import type { UpdateHold } from "./machine-update.ts";
import type { EndedMove } from "./fleet/role-number.ts";
import { movePlanSchema } from "./host-move-view.ts";
import { endRunningMove, hostRecordEntrySchema, isSameMove, movingLine, readHostFile, readRecordEntries, readRunningMove, readRunningMoveSync, removeHostFile,
  resolveHostRecordPaths, saveRecordCopy, UnreadableHostFile, withOutcome, type HostRecordEntry } from "./host-record.ts";
import { isJournalName, isRunJournal, journalSeenAt, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, saveRunJournal, setJournalDirection, showJournalAlive,
  type JournalAhead, type JournalReading, type JournalWriter, type RunJournal } from "./run-journal.ts";

export { PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress,
  type ProgramRunProgress } from "./run-journal.ts";

export type ProgramRun = RunJournal & { direction: "forward" | "back"; end: "completed" | "went-back" | null; recordAt?: string;
  agentsWithoutHandoff?: readonly { name: string; machine: string }[];
  summary?: { awayMilliseconds?: number; connectedMachines?: number; oldCopyKept?: boolean; stoppedAtStep?: string } };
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

export const roleMoveStarted = (run: ProgramRun): boolean => run.steps.some(({ name, state }) => name === "started" && state === "finished");
export const roleMoveHeldSource = (run: ProgramRun): boolean =>
  run.steps.some(({ name, state, at, reason }) => name === "hold-source" && state === "finished" && at !== null && reason === null);

/** Whether going on with a role move can still start the old or the new side. */
export function canStillStartASide({ direction, steps }: Pick<ProgramRun, "direction" | "steps">): boolean {
  const stateOf = (step: string) => steps.find(({ name }) => name === step)?.state;
  if (direction === "forward") return (stateOf("done") ?? "waiting") === "waiting";
  // On the way back a step that never began is passed over.
  return stateOf("start-old-again") !== "undone" && stateOf("start-old-again") !== "waiting";
}

export function resolveProgramRunPath(run: string, environment: ConfigEnvironment = process.env): string {
  if (!isJournalName(run)) throw new Error("Invalid run name");
  return join(dirname(resolveFleetStatePath(undefined, withSystemHome(environment))), "program-runs", `${run}.json`);
}

/** An unreadable journal is its own answer, never "none": a run may be open behind it. */
export async function readProgramRun(run: string, environment: ConfigEnvironment = process.env): Promise<ProgramRunReading> {
  const path = resolveProgramRunPath(run, environment);
  return readMoveJournal(path);
}

function isProgramRun(value: unknown): value is ProgramRun {
  return isRunJournal(value) && isMoveJournal(value);
}

const moveJournalSchema = z.custom<ProgramRun>(isProgramRun, "Not a journal of a move");

export const MOVE_PROGRAM_REPORT_PARAMETER = "program";
const reportEntry = { entry: hostRecordEntrySchema };
export const moveProgramReportSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("alive"), ...reportEntry }),
  z.strictObject({ kind: z.literal("read"), ...reportEntry }),
  z.strictObject({ kind: z.literal("end"), ...reportEntry, journal: moveJournalSchema, plan: movePlanSchema.optional() }),
]);
export type MoveProgramReport = z.infer<typeof moveProgramReportSchema>;

/** Older journals identify the yes by their move number and a recorded open step taken after that yes. */
export function journalMatchesMove(journal: ProgramRun, entry: HostRecordEntry): boolean {
  if (journal.run !== ROLE_MOVE_RUN || journal.id !== `${entry.role}-${String(entry.number)}`) return false;
  if (journal.recordAt !== undefined) return journal.recordAt === entry.at;
  const open = journal.steps.find(step => step.name === "open" && step.state !== "waiting");
  return open?.at != null && Date.parse(open.at) >= Date.parse(entry.at);
}

function validateMoveEnd(entry: HostRecordEntry, journal: ProgramRun): void {
  const completed = journal.end === "completed" && journal.direction === "forward" && journal.reason === null
    && journal.steps.some(step => step.name === "done")
    && journal.steps.every(step => step.state === "finished" && step.at !== null && step.reason === null && step.ahead === undefined);
  const wentBack = journal.end === "went-back" && journal.direction === "back"
    && journal.steps.every(step => step.state === "undone" || step.state === "waiting");
  if (entry.role !== "host" || journal.recordAt !== entry.at || !journalMatchesMove(journal, entry)
    || !(entry.outcome === "done" && completed || entry.outcome === "went-back" && wentBack)) {
    throw new Error("The final journal does not fit the move outcome.");
  }
}

/** Bound to the durable entry, including the time of the yes since a restore can reuse a number. */
export async function saveReceivedMoveEnd(entry: HostRecordEntry, journal: ProgramRun, environment: ConfigEnvironment,
  journalOperations?: ConfigWriteOperations, savePlan?: () => Promise<void>, checkAdmission?: () => void): Promise<void> {
  validateMoveEnd(entry, journal);
  const entries = await readRecordEntries(environment);
  const recorded = entries.find(candidate => isSameMove(candidate, entry));
  const current = entries.findLast(({ role }) => role === entry.role);
  const local = await readProgramRun(ROLE_MOVE_RUN, environment);
  const newerJournal = local.kind === "run" && (local.run.id !== journal.id || local.run.recordAt !== entry.at)
    && Date.parse(local.run.recordAt ?? local.run.startedAt) >= Date.parse(entry.at);
  checkAdmission?.();
  // A recorded completion acknowledges a retry after another move has taken over the journal.
  if (entry.outcome === "done" && recorded?.outcome === "done" && (recorded !== current || newerJournal)) return;
  const before = entry.outcome === "done" ? "started" : "open";
  if (current === undefined || !isSameMove(current, entry)
    || (current.outcome !== before && current.outcome !== entry.outcome)
    || local.kind === "unreadable" || (local.kind === "run" && local.run.end === null)) {
    throw new Error("The move outcome does not fit this machine's record.");
  }
  if (local.kind === "run" && !isDeepStrictEqual(local.run, journal)
    && (local.run.recordAt === entry.at || newerJournal)) {
    throw new Error("A newer or different move journal is already here.");
  }
  if (current.outcome === entry.outcome && local.kind === "run" && isDeepStrictEqual(local.run, journal)) {
    await saveRecordCopy(entries, entry, environment);
    return;
  }
  await saveProgramRun(journal, environment, journalOperations);
  const saved = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (saved.kind !== "run" || !isDeepStrictEqual(saved.run, journal)) throw new Error("The end of the move did not read back.");
  if (current.outcome !== entry.outcome) await savePlan?.();
  checkAdmission?.();
  await saveRecordCopy(entries.map(candidate => candidate === current ? withOutcome(current, entry.outcome) : candidate), entry, environment);
  const confirmed = (await readRecordEntries(environment)).findLast(({ role }) => role === "host");
  if (confirmed === undefined || !isSameMove(confirmed, entry) || confirmed.outcome !== entry.outcome) throw new Error("The move outcome did not read back.");
}

const remoteSeen = new Map<string, Readonly<{ entry: HostRecordEntry; seenAt: number }>>();

export function heardRemoteMoveProgram(entry: HostRecordEntry, environment: ConfigEnvironment, now = Date.now()): void {
  remoteSeen.set(resolveHostRecordPaths(environment).recordPath, { entry, seenAt: now });
}

function remoteUpdateHold(entry: HostRecordEntry | undefined, environment: ConfigEnvironment, now: number): UpdateHold | undefined {
  if (entry === undefined) return undefined;
  const { recordPath } = resolveHostRecordPaths(environment);
  const heard = remoteSeen.get(recordPath);
  return heard !== undefined && isSameMove(heard.entry, entry) && now - heard.seenAt >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS
    ? "move-stuck" : "moving";
}

const roleMoveDecisionSchema = z.strictObject({ id: z.string().min(1), startedAt: z.iso.datetime(), action: z.enum(["go-back", "end-wait"]), recordAt: z.iso.datetime().optional() });
export type RoleMoveDecision = z.infer<typeof roleMoveDecisionSchema>["action"];
export const OPERATOR_GO_BACK_REASON = "The operator asked to go back.";
const decisionPath = (environment: ConfigEnvironment) => join(dirname(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), "role-move-decision.json");

export async function readRoleMoveDecision({ id, startedAt }: Pick<ProgramRun, "id" | "startedAt">, environment: ConfigEnvironment, recordAt?: string): Promise<RoleMoveDecision | undefined> {
  const saved = await readHostFile(decisionPath(environment), roleMoveDecisionSchema);
  if (saved?.id !== id || saved.startedAt !== startedAt) return undefined;
  return saved.action === "go-back" || (recordAt !== undefined && saved.recordAt === recordAt) ? saved.action : undefined;
}

export async function saveRoleMoveDecision({ id, startedAt }: Pick<ProgramRun, "id" | "startedAt">, action: RoleMoveDecision,
  environment: ConfigEnvironment, operations?: ConfigWriteOperations, recordAt?: string): Promise<void> {
  if (action === "end-wait" && recordAt === undefined) throw new Error("An end-wait request needs the host record time.");
  await writeConfigFileAtomically(decisionPath(environment), `${JSON.stringify({ id, startedAt, action, recordAt })}\n`, { replaceExisting: true, flushFolder: true }, operations);
}

export const removeRoleMoveDecision = (environment: ConfigEnvironment): Promise<boolean> => removeHostFile(decisionPath(environment));

async function readMoveJournal(path: string): Promise<ProgramRunReading> {
  try {
    const run = await readHostFile(path, moveJournalSchema);
    return run === undefined ? { kind: "none" } : { kind: "run", run };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", path, cause: error.reason };
  }
}

/** For a machine whose record has a move running and no journal of it. */
export const endMoveByHand = (environment: ConfigEnvironment = process.env): string =>
  `If that move is over, connect this machine to the host, or set its outcome in ${resolveHostRecordPaths(environment).recordPath} to done if the new machine took over, or went-back if it did not. Remove receiverKey from that entry.`;

/** Why no install or update may begin on this machine, in one line, or undefined: a move is open here, or nobody can tell. */
export async function readInstallMoveRefusal(environment: ConfigEnvironment = process.env, options: { throwIfUnreadable?: boolean } = {}): Promise<string | undefined> {
  let move: HostRecordEntry | undefined;
  try { move = await readRunningMove(environment); } catch (error) {
    if (!(error instanceof UnreadableHostFile) || options.throwIfUnreadable) throw error;
    return error.message;
  }
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  const isOpen = journal.kind === "run" && journal.run.end === null;
  if (journal.kind === "unreadable") {
    const error = new UnreadableHostFile(journal.path, journal.cause);
    if (options.throwIfUnreadable) throw error;
    return `${error.message}. See: cairn role-move status`;
  }
  if (move !== undefined) return movingLine(move, isOpen ? undefined : endMoveByHand(environment));
  return isOpen ? `The move ${journal.run.id} isn't over. See: cairn role-move status` : undefined;
}

/** Follows the host's word on how a move ended, for a machine that the move's last steps left out. With a journal here, the program ends it. */
export async function followEndedMove(ended: EndedMove, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations,
  localNodeId?: string): Promise<boolean> {
  if (ended.role === "host" && ended.outcome === "done" && ended.machine === localNodeId) return false;
  const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (journal.kind === "unreadable" || (journal.kind === "run" && journal.run.end === null)) return false;
  return endRunningMove(ended, environment, operations);
}

/** Why the host holds back a click on Update, or undefined. On the way back the record says "went-back" before the move is over, so the journal counts too, from "open" on: a plan that waits for its yes holds nothing back. */
export function readUpdatesHeldSync(environment: ConfigEnvironment = process.env, onUnreadable: (error: Error) => void = () => undefined, now = Date.now()): UpdateHold | undefined {
  const recorded = readRunningMoveSync(environment, onUnreadable);
  if (recorded === "unread") return "move-unknown";
  const remote = () => remoteUpdateHold(recorded, environment, now);
  const path = resolveProgramRunPath(ROLE_MOVE_RUN, environment);
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isProgramRun(value)) throw new Error("Invalid move journal");
    const { id, end, steps } = value;
    if (end !== null) return remote();
    const matches = recorded === undefined
      ? steps.some(({ name, state }) => name === "open" && state !== "waiting")
      : id === `${recorded.role}-${String(recorded.number)}` && (value.recordAt === undefined || value.recordAt === recorded.at);
    if (!matches) return remote();
    return Math.abs(now - statSync(path).mtimeMs) >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS ? "move-stuck" : "moving";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return remote();
    onUnreadable(new UnreadableHostFile(path, error));
    return "move-unknown";
  }
}

function writer(operations?: ConfigWriteOperations): JournalWriter {
  return (path, text) => writeConfigFileAtomically(path, text, { replaceExisting: true, flushFolder: true }, operations);
}

export async function saveProgramRun(run: ProgramRun, environment: ConfigEnvironment = process.env, operations?: ConfigWriteOperations): Promise<void> {
  if (!isProgramRun(run)) throw new Error("Invalid move journal direction or end");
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

/** The caller holds the run lock and has confirmed the journal is unreadable. */
export async function archiveDamagedProgramRun(run: string, environment: ConfigEnvironment): Promise<string | undefined> {
  const path = resolveProgramRunPath(run, environment);
  let folder: string | undefined;
  try {
    folder = await mkdtemp(`${path}.damaged-`);
    const saved = join(folder, basename(path));
    await rename(path, saved);
    return saved;
  } catch (error) {
    if (folder !== undefined) await rmdir(folder).catch((cleanupError: unknown) => {
      if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new AggregateError([error, cleanupError], `Can't remove the empty journal archive at ${folder}.`, { cause: error });
      }
    });
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Writes the journal of a new run with every step waiting. An open or unreadable run of the same kind refuses it. */
export async function openProgramRun(request: Readonly<{ run: string; id: string; steps: readonly string[]; gatewayPair?: ProgramRun["gatewayPair"] }>, environment: ConfigEnvironment = process.env,
  operations?: ConfigWriteOperations): Promise<ProgramRun> {
  const current = await readProgramRun(request.run, environment);
  if (current.kind === "unreadable") throw new Error(`Can't read ${current.path}: ${current.cause}`);
  if (current.kind === "run" && current.run.end === null) throw new Error(`${current.run.id} is still running.`);
  const opened: ProgramRun = { version: 1, run: request.run, id: request.id, startedAt: new Date().toISOString(), direction: "forward", reason: null, end: null,
    ...(request.gatewayPair === undefined ? {} : { gatewayPair: request.gatewayPair }),
    steps: request.steps.map((name) => ({ name, state: "waiting", at: null, reason: null })) };
  await saveProgramRun(opened, environment, operations);
  return opened;
}
