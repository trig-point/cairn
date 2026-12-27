import type { ConfigEnvironment } from "@cairn/contract/config";
import { readRecordEntries, recordMoveOutcome, recordOpenMove, type HostRecordEntry, type OpenMove } from "@cairn/contract/host-record";
import type { ProgramStep } from "./program-run.ts";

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
  /** The move whose entry is open or started there, whichever role it is for. */
  running(): Promise<MoveReference | undefined>;
}>;

/** The copy on the machine the program runs on. */
export function localRecordCopy(machine: string, environment: ConfigEnvironment): RecordCopy {
  return {
    machine,
    open: async (entry) => { await recordOpenMove(entry, environment); },
    settle: (move, outcome) => recordMoveOutcome(move, outcome, environment),
    outcome: async ({ role, number }) => (await readRecordEntries(environment)).find((entry) => entry.role === role && entry.number === number)?.outcome,
    running: async () => (await readRecordEntries(environment)).find(({ outcome }) => outcome === "open" || outcome === "started"),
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
    ...prepare,
    // Before "open", so that on the way back its undo comes after every record says "went back".
    { name: "start-old-again", isDone: () => Promise.resolve(true), run: nothingToUndo, undo: startOldAgain },
    openEverywhere,
    ...move,
    // The host's record is the lasting mark: the new machine may start only once it says so.
    { ...started("started", host), noWayBack: started("started", host).isDone },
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
