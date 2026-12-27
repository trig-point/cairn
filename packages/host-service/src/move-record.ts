import type { ConfigEnvironment } from "@cairn/contract/config";
import { readRecordEntries, recordMoveOutcome, recordOpenMove, type HostRecordEntry, type OpenMove } from "@cairn/contract/host-record";
import { programRunProgress, readProgramRun, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import { continueProgramRun, type ProgramRunOptions, type ProgramRunResult, type ProgramStep } from "./program-run.ts";

export type MoveEntry = OpenMove & Required<Pick<OpenMove, "number" | "at">>;
export type MoveReference = Pick<HostRecordEntry, "role" | "number">;
type Outcome = HostRecordEntry["outcome"];

/** A machine that gave no answer. Any other error is an answer, and a move never passes over it. */
export class MachineNotReached extends Error {}

/**
 * One machine's own copy of the record. A write returns only once that machine confirmed it, and repeating one changes
 * nothing. A machine that can't be reached throws MachineNotReached.
 */
export type RecordCopy = Readonly<{
  machine: string;
  /** Every entry there, of both roles. */
  read(): Promise<readonly HostRecordEntry[]>;
  open(entry: MoveEntry): Promise<void>;
  settle(move: MoveReference, outcome: Exclude<Outcome, "open">): Promise<void>;
}>;

/** The copy on the machine the program runs on. */
export function localRecordCopy(machine: string, environment: ConfigEnvironment): RecordCopy {
  return {
    machine,
    read: () => readRecordEntries(environment),
    open: async (entry) => { await recordOpenMove(entry, environment); },
    settle: (move, outcome) => recordMoveOutcome(move, outcome, environment),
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
const findMove = (entries: readonly HostRecordEntry[], { role, number }: MoveReference) => entries.find((entry) => entry.role === role && entry.number === number);
const isPastOpen = (outcome: Outcome | undefined) => outcome === "started" || outcome === "done";
/** After a restore a number can be given twice, so a number alone doesn't name a move. */
const isSameMove = (one: MoveEntry | HostRecordEntry, other: MoveEntry | HostRecordEntry) =>
  one.role === other.role && one.number === other.number && one.machine === other.machine && one.previousMachine === other.previousMachine && one.at === other.at;

/** Every question to a machine goes through here, so that a move that stops names the machine. */
async function ask<Value>({ machine }: RecordCopy, work: () => Promise<Value>): Promise<Value> {
  try { return await work(); } catch (error) {
    const reason = `Waiting for ${machine}: ${text(error)}`;
    throw error instanceof MachineNotReached ? new MachineNotReached(reason, { cause: error }) : new Error(reason, { cause: error });
  }
}

const doesNotFit = ({ role, number, machine, outcome }: HostRecordEntry) => new Error(`its record says ${role} ${String(number)} to ${machine} is ${outcome}, which doesn't fit the host's.`);

/** What a copy still has to write when the host's record says the outer word and the copy the inner one. */
const STILL_TO_WRITE: Readonly<Record<Outcome, Partial<Record<Outcome, readonly Exclude<Outcome, "open">[]>>>> = {
  open: { open: [] },
  "went-back": { open: ["went-back"], "went-back": [] },
  started: { open: ["started"], started: [] },
  done: { open: ["started", "done"], started: ["done"], done: [] },
};

/**
 * The host's record decides, and every copy catches up with it here and nowhere else. A copy that says more than the
 * host, or has another move under the number, is never written over: it may run already.
 */
const catchUp = (copy: RecordCopy, decided: HostRecordEntry): Promise<void> => ask(copy, async () => {
  const found = findMove(await copy.read(), decided);
  if (found === undefined) {
    if (decided.outcome === "went-back") return;
    throw new Error(`its record has no entry for ${decided.role} ${String(decided.number)}.`);
  }
  const missing = isSameMove(found, decided) ? STILL_TO_WRITE[decided.outcome][found.outcome] : undefined;
  if (missing === undefined) throw doesNotFit(found);
  for (const outcome of missing) await copy.settle(found, outcome);
});

/** The steps of one move in the order the record needs; the parts say what is moved. */
export function roleMoveSteps({ copies, reference, entry, isOldGivenUp, prepare, startOldAgain, move, start, forgetPlan, report }: RoleMoveParts): ProgramStep[] {
  const { host } = copies;
  const own = () => ask(host, async () => findMove(await host.read(), reference));
  const decidedAs = async (outcome: Outcome): Promise<HostRecordEntry> => {
    const found = await own();
    if (found === undefined) throw new Error(`The host's record has no entry for ${reference.role} ${String(reference.number)}.`);
    return { ...found, outcome };
  };

  /** An earlier move that missed a machine left it open or started there, and it would refuse every later move. */
  async function settleEarlierMove(copy: RecordCopy, agreed: MoveEntry): Promise<void> {
    const left = (await ask(copy, copy.read)).find((found) => isSameMove(found, agreed) ? isPastOpen(found.outcome)
      : found.outcome === "open" || found.outcome === "started" || (found.role === agreed.role && found.number >= agreed.number));
    if (left === undefined) return;
    const decided = findMove(await ask(host, host.read), left);
    await (decided === undefined ? ask(copy, () => Promise.reject(doesNotFit(left))) : catchUp(copy, decided));
  }

  const openEverywhere: ProgramStep = {
    name: "open",
    async isDone() {
      const agreed = await entry();
      for (const copy of once([host, copies.old, copies.new])) {
        const found = findMove(await ask(copy, copy.read), reference);
        if (found === undefined || !isSameMove(found, agreed) || found.outcome !== "open") return false;
      }
      return true;
    },
    async run() {
      const agreed = await entry();
      const all = once([host, copies.old, copies.new]);
      // Before the first entry is written, so that a machine that doesn't fit leaves nothing open.
      for (const copy of all) if (copy.machine !== host.machine) await settleEarlierMove(copy, agreed);
      for (const copy of all) await ask(copy, () => copy.open(agreed));
    },
    async undo() {
      if (await own() === undefined) return;
      const back = await decidedAs("went-back");
      for (const copy of once([copies.new, host, copies.old])) {
        try { await catchUp(copy, back); } catch (error) {
          if (!(error instanceof MachineNotReached) || copy.machine !== copies.new.machine || copy.machine === host.machine) throw error;
          // Its entry stays open, so it can't start; the next move lets it catch up.
          report(`${copy.machine} not told that the move went back: ${text(error)}`);
        }
      }
    },
  };

  return [
    ...prepare,
    // Before "open", so that on the way back its undo comes after every record says "went back".
    { name: "start-old-again", isDone: () => Promise.resolve(true), run: nothingToUndo, undo: startOldAgain },
    openEverywhere,
    ...move,
    // Written before anything lets the new machine start, on the machine the program runs on.
    { name: "started", isDone: async () => isPastOpen((await own())?.outcome), run: async () => { await catchUp(host, await decidedAs("started")); }, undo: nothingToUndo, noWayBack: true },
    repeatable("started-new", async () => { await catchUp(copies.new, await decidedAs("started")); }),
    ...start,
    repeatable("done", async () => {
      const decided = await decidedAs("done");
      await catchUp(host, decided);
      await catchUp(copies.new, decided);
      if (copies.old.machine === host.machine || !await isOldGivenUp()) await catchUp(copies.old, decided);
    }),
    repeatable("forget-plan", forgetPlan),
  ];
}

/** Safe to repeat, so it runs at every try and counts as done once it worked. */
function repeatable(name: string, work: () => Promise<void>): ProgramStep {
  let isDone = false;
  return { name, isDone: () => Promise.resolve(isDone), run: async () => { await work(); isDone = true; }, undo: nothingToUndo };
}

type Closed = Readonly<{ end: "completed" | "went-back"; reason: string }>;

/** Goes on with the open move. One that somebody else closed in the host's record ends here, and nothing starts or stops. */
export async function continueRoleMove(parts: RoleMoveParts, options: Pick<ProgramRunOptions, "environment" | "operations" | "clock">): Promise<ProgramRunResult> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, options.environment);
  if (reading.kind === "run" && reading.run.end === null) {
    const { run } = reading;
    let closed: Closed | undefined;
    try {
      closed = await closedByOthers(run, parts);
      if (closed === undefined) await refuseAnOldJournal(run, parts);
    } catch (error) {
      const reason = text(error);
      parts.report(`${run.id} waits: ${reason}`);
      const { step } = programRunProgress(run);
      await saveProgramRun({ ...run, steps: run.steps.map((one) => one.name === step ? { ...one, reason } : one) }, options.environment, options.operations);
      return "again";
    }
    if (closed !== undefined) {
      parts.report(`${run.id} ends here: ${closed.reason}`);
      await parts.forgetPlan();
      await saveProgramRun({ ...run, ...closed }, options.environment, options.operations);
      return closed.end;
    }
  }
  return continueProgramRun({ ...options, run: ROLE_MOVE_RUN, steps: roleMoveSteps(parts), report: parts.report });
}

const isWaiting = ({ steps }: ProgramRun, step: string) => steps.some(({ name, state }) => name === step && state === "waiting");

/**
 * A host copy taken in the middle of a move brings its open journal back. The program itself closes the record before it
 * is finished, so a closed record alone says nothing: the journal must show that the program had not come that far.
 */
async function closedByOthers(run: ProgramRun, { copies: { host, old, new: next }, reference, report }: RoleMoveParts): Promise<Closed | undefined> {
  const entries = await ask(host, host.read);
  const own = findMove(entries, reference);
  const newest = Math.max(0, ...entries.filter(({ role }) => role === reference.role).map(({ number }) => number));
  const end = isPastOpen(own?.outcome) ? "completed" : "went-back";
  if (own !== undefined && isWaiting(run, "open")) return { end: "went-back", reason: `The record has another move with number ${String(reference.number)}.` };
  const isReplaced = newest > reference.number;
  const isOwn = own?.outcome === "went-back" ? run.direction === "back" : own?.outcome !== "done" || !isWaiting(run, "done");
  if (!isReplaced && isOwn) return undefined;
  // After a newer yes only "went back" is still true for every machine; the other words could let one start.
  const isStillTrue = own?.outcome === "went-back" || (own?.outcome === "done" && !isReplaced);
  const missed = own === undefined || !isStillTrue ? [] : await tellOthers(once([host, next, old]).slice(1), own, report);
  const why = isReplaced ? `The record has a newer ${reference.role} entry (number ${String(newest)}).` : `The record says ${end === "completed" ? "done" : "went back"}.`;
  return { end, reason: missed.length === 0 ? why : `${why} Not told: ${missed.join(", ")}.` };
}

/** Lets the copies catch up with a closed move, and returns the machines that gave no answer. */
async function tellOthers(copies: readonly RecordCopy[], closed: HostRecordEntry, report: (line: string) => void): Promise<string[]> {
  const missed: string[] = [];
  for (const copy of copies) {
    try { await catchUp(copy, closed); } catch (error) {
      if (!(error instanceof MachineNotReached)) throw error;
      report(`${copy.machine} not told that the move is closed: ${text(error)}`);
      missed.push(copy.machine);
    }
  }
  return missed;
}

/** A disk put back to the middle of a move has a journal older than the move. Going on or back from it could start two sides. */
async function refuseAnOldJournal(run: ProgramRun, { copies: { host, new: next }, reference }: RoleMoveParts): Promise<void> {
  if (!isWaiting(run, "started")) return;
  const own = findMove(await ask(host, host.read), reference);
  if (own === undefined) return;
  if (isPastOpen(own.outcome)) throw new Error("The host's record says started, but this journal hasn't come that far.");
  try {
    await ask(next, async () => {
      const found = findMove(await next.read(), reference);
      if (found !== undefined && (!isSameMove(found, own) || isPastOpen(found.outcome))) throw doesNotFit(found);
    });
  } catch (error) { if (!(error instanceof MachineNotReached)) throw error; }
}
