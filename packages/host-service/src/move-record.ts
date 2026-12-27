import type { ConfigEnvironment } from "@cairn/contract/config";
import { readMoveOutcome, readNewestNumber, readRunningMove, recordMoveOutcome, recordOpenMove, type HostRecordEntry, type OpenMove } from "@cairn/contract/host-record";
import { programRunProgress, readProgramRun, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { continueProgramRun, type ProgramRunOptions, type ProgramRunResult, type ProgramStep } from "./program-run.ts";
import { readRunningInstall } from "./running-install.ts";

export type MoveEntry = OpenMove & Required<Pick<OpenMove, "number" | "at">>;
export type MoveReference = Pick<HostRecordEntry, "role" | "number">;
type Outcome = HostRecordEntry["outcome"];

/**
 * One machine's own copy of the record. A write returns only once that machine confirmed it, and repeating one changes
 * nothing. A machine that can't be reached throws.
 */
export type RecordCopy = Readonly<{
  machine: string;
  open(entry: MoveEntry): Promise<void>;
  settle(move: MoveReference, outcome: Exclude<Outcome, "open">): Promise<void>;
  /** What the move's entry says there, or undefined when there is none. */
  outcome(move: MoveReference): Promise<Outcome | undefined>;
  /** The highest number there for the role, or undefined without an entry. */
  newest(role: MoveReference["role"]): Promise<number | undefined>;
  /** The move whose entry is open or started there, whichever role it is for. */
  running(): Promise<MoveReference | undefined>;
  /** What installs or updates Cairn there now, in words, or undefined. A throw means "can't tell". */
  installing(): Promise<string | undefined>;
}>;

/** The copy on the machine the program runs on. */
export function localRecordCopy(machine: string, environment: ConfigEnvironment): RecordCopy {
  return {
    machine,
    open: async (entry) => { await recordOpenMove(entry, environment); },
    settle: (move, outcome) => recordMoveOutcome(move, outcome, environment),
    outcome: (move) => readMoveOutcome(move, environment),
    newest: (role) => readNewestNumber(role, environment),
    running: () => readRunningMove(environment),
    installing: () => readRunningInstall(environment),
  };
}

/** `host` keeps the record that decides; in a move of the host it is the old machine. */
export type RecordCopies = Readonly<{ host: RecordCopy; old: RecordCopy; new: RecordCopy }>;

export type RoleMoveParts = Readonly<{
  copies: RecordCopies;
  reference: MoveReference;
  /** The entry of this move, from its plan and the yes; the same at every call. */
  entry(): Promise<MoveEntry>;
  /** Everything up to the yes, the wait for it included. Nothing stops here. */
  prepare: readonly ProgramStep[];
  /** Lets the old side start again. Called on the way back only, after every record says "went back". */
  startOldAgain(): Promise<void>;
  /** From the first stop to the last check before the new machine may start. */
  move: readonly ProgramStep[];
  /** The new side's start and everything after it. Only forward. */
  start: readonly ProgramStep[];
  /** Whether the operator said not to wait for the old machine any more. Its entry then stays as it is, and it can't start. */
  isOldGivenUp(): Promise<boolean>;
  /** Removes the plan and the yes. */
  forgetPlan(): Promise<void>;
  report: (line: string) => void;
}>;

const text = (error: unknown): string => error instanceof Error ? error.message : String(error);
const once = (copies: readonly RecordCopy[]): RecordCopy[] => copies.filter(({ machine }, index) => copies.findIndex((other) => other.machine === machine) === index);
const nothingToUndo = () => Promise.resolve();

/** The steps of one move in the order the record needs; the parts say what is moved. */
export function roleMoveSteps({ copies, reference, entry, isOldGivenUp, prepare, startOldAgain, move, start, forgetPlan, report }: RoleMoveParts): ProgramStep[] {
  const { host } = copies;
  const allSay = async (order: readonly RecordCopy[], outcome: Outcome): Promise<boolean> => {
    for (const copy of order) if (await copy.outcome(reference) !== outcome) return false;
    return true;
  };

  /** A machine that was missing while an earlier move went back still says "open" and would refuse every later move. */
  async function settleLeftOpen(copy: RecordCopy): Promise<void> {
    const left = await copy.running();
    if (left === undefined || (left.role === reference.role && left.number === reference.number)) return;
    if (await host.outcome(left) === "went-back") await copy.settle(left, "went-back");
  }

  const openEverywhere: ProgramStep = {
    name: "open",
    isDone: () => allSay(once([host, copies.old, copies.new]), "open"),
    async run() {
      const opened = await entry();
      for (const copy of once([host, copies.old, copies.new])) {
        if (copy.machine !== host.machine) await settleLeftOpen(copy);
        await copy.open(opened);
      }
    },
    async undo() {
      for (const copy of once([copies.new, host, copies.old])) {
        try { if (await copy.outcome(reference) !== undefined) await copy.settle(reference, "went-back"); } catch (error) {
          if (copy.machine !== copies.new.machine || copy.machine === host.machine) throw error;
          // Its entry stays open, so it can't start; it learns the outcome when it asks the host.
          report(`${copy.machine} not told that the move went back: ${text(error)}`);
        }
      }
    },
  };

  /** An install takes its lock and then reads the record; the move writes "open" and then looks again. One of them sees the other. */
  const nothingInstalls = (name: string): ProgramStep => {
    let isChecked = false;
    return { name, isDone: () => Promise.resolve(isChecked), undo: nothingToUndo, async run() {
      for (const copy of once([host, copies.old, copies.new])) {
        let running: string | undefined;
        try { running = await copy.installing(); } catch (error) { throw new Error(`Can't tell whether Cairn is being installed on ${copy.machine}: ${text(error)}`, { cause: error }); }
        if (running !== undefined) throw new Error(`${running} is running on ${copy.machine}.`);
      }
      isChecked = true;
    } };
  };

  const started = (name: string, copy: RecordCopy): ProgramStep => ({
    name,
    isDone: async () => ["started", "done"].includes(await copy.outcome(reference) ?? ""),
    run: () => copy.settle(reference, "started"),
    undo: nothingToUndo,
  });

  const stillAsked = async (): Promise<RecordCopy[]> => {
    const isGivenUp = await isOldGivenUp();
    return once([host, copies.new, copies.old]).filter(({ machine }) => !isGivenUp || machine !== copies.old.machine);
  };

  return [
    nothingInstalls("check-installs"),
    ...prepare,
    // Before "open", so that on the way back its undo comes after every record says "went back".
    { name: "start-old-again", isDone: () => Promise.resolve(true), run: nothingToUndo, undo: startOldAgain },
    openEverywhere,
    nothingInstalls("check-installs-again"),
    ...move,
    // Written before anything lets the new machine start, on the machine the program runs on.
    { ...started("started", host), noWayBack: true },
    { ...started("started-new", copies.new), run: () => waitFor(copies.new, () => copies.new.settle(reference, "started")) },
    ...start,
    {
      name: "done",
      async isDone() {
        for (const copy of await stillAsked()) if (await waitFor(copy, () => copy.outcome(reference)) !== "done") return false;
        return true;
      },
      async run() {
        for (const copy of await stillAsked()) {
          await waitFor(copy, async () => {
            // The old machine was never told "started": until now its entry said "open", so it could not start.
            if (await copy.outcome(reference) === "open") await copy.settle(reference, "started");
            await copy.settle(reference, "done");
          });
        }
      },
      undo: nothingToUndo,
    },
    forgetPlanStep(forgetPlan),
  ];
}

/** After "started" nothing goes back, so the journal names the machine the move waits for. */
async function waitFor<Value>({ machine }: RecordCopy, work: () => Promise<Value>): Promise<Value> {
  try { return await work(); } catch (error) { throw new Error(`Waiting for ${machine}: ${text(error)}`, { cause: error }); }
}

/** Safe to repeat, so it runs at every try and counts as done once it worked. */
function forgetPlanStep(forgetPlan: () => Promise<void>): ProgramStep {
  let isForgotten = false;
  return { name: "forget-plan", isDone: () => Promise.resolve(isForgotten), run: async () => { await forgetPlan(); isForgotten = true; }, undo: nothingToUndo };
}

/** Goes on with the open move. One that somebody else closed in the host's record ends here, and nothing starts or stops. */
export async function continueRoleMove(parts: RoleMoveParts, options: Pick<ProgramRunOptions, "environment" | "operations" | "clock">): Promise<ProgramRunResult> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, options.environment);
  let closed: Awaited<ReturnType<typeof closedByOthers>>;
  if (reading.kind === "run" && reading.run.end === null) {
    try { closed = await closedByOthers(reading.run, parts); } catch (error) {
      const reason = text(error);
      parts.report(`${reading.run.id} waits: ${reason}`);
      const { step } = programRunProgress(reading.run);
      const steps = reading.run.steps.map((one) => one.name === step ? { ...one, reason } : one);
      await saveProgramRun({ ...reading.run, steps }, options.environment, options.operations);
      return "again";
    }
  }
  if (reading.kind !== "run" || closed === undefined) return continueProgramRun({ ...options, run: ROLE_MOVE_RUN, steps: roleMoveSteps(parts), report: parts.report });
  parts.report(`${reading.run.id} ends here: ${closed.reason}`);
  await parts.forgetPlan();
  await saveProgramRun({ ...reading.run, ...closed }, options.environment, options.operations);
  return closed.end;
}

/**
 * A host copy taken in the middle of a move brings its open journal back. The program itself closes the record before it
 * is finished, so a closed record alone says nothing: the journal must show that the program had not come that far.
 */
async function closedByOthers({ direction, steps }: ProgramRun, { copies: { host }, reference }: RoleMoveParts): Promise<Readonly<{ end: "completed" | "went-back"; reason: string }> | undefined> {
  const outcome = await host.outcome(reference);
  const newest = await host.newest(reference.role) ?? 0;
  const end = outcome === "started" || outcome === "done" ? "completed" : "went-back";
  if (newest > reference.number) return { end, reason: `The record has a newer ${reference.role} entry (number ${String(newest)}).` };
  const isOwn = outcome === "went-back" ? direction === "back" : outcome !== "done" || steps.some(({ name, state }) => name === "done" && state !== "waiting");
  return isOwn ? undefined : { end, reason: `The record says ${end === "completed" ? "done" : "went back"}.` };
}
