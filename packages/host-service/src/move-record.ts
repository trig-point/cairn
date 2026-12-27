import type { HostRecordEntry } from "@cairn/contract/host-record";
import type { ProgramStep } from "./program-run.ts";

export type MoveEntry = Omit<HostRecordEntry, "outcome">;
type Outcome = HostRecordEntry["outcome"];

/**
 * One machine's own copy of the record. A write returns only once that machine confirmed it, and repeating one changes
 * nothing. A machine that can't be reached throws.
 */
export type RecordCopy = Readonly<{
  machine: string;
  open(entry: MoveEntry): Promise<void>;
  settle(outcome: Exclude<Outcome, "open">): Promise<void>;
  /** What this move's entry says there, or undefined when there is none. */
  outcome(): Promise<Outcome | undefined>;
}>;

/** `host` keeps the record that decides; in a move of the host it is the old machine. */
export type RecordCopies = Readonly<{ host: RecordCopy; old: RecordCopy; new: RecordCopy }>;

export type RoleMoveParts = Readonly<{
  copies: RecordCopies;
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
  /** Removes the plan and the yes. */
  forgetPlan(): Promise<void>;
  report: (line: string) => void;
}>;

const text = (error: unknown): string => error instanceof Error ? error.message : String(error);
const once = (copies: readonly RecordCopy[]): RecordCopy[] => copies.filter(({ machine }, index) => copies.findIndex((other) => other.machine === machine) === index);
const nothingToUndo = () => Promise.resolve();

/** The steps of one move in the order the record needs; the parts say what is moved. */
export function roleMoveSteps({ copies, entry, prepare, startOldAgain, move, start, forgetPlan, report }: RoleMoveParts): ProgramStep[] {
  const { host } = copies;
  const allSay = async (order: readonly RecordCopy[], outcome: Outcome): Promise<boolean> => {
    for (const copy of order) if (await copy.outcome() !== outcome) return false;
    return true;
  };

  const openEverywhere: ProgramStep = {
    name: "open",
    isDone: () => allSay(once([host, copies.old, copies.new]), "open"),
    async run() {
      const opened = await entry();
      for (const copy of once([host, copies.old, copies.new])) await copy.open(opened);
    },
    async undo() {
      for (const copy of once([copies.new, host, copies.old])) {
        try { if (await copy.outcome() !== undefined) await copy.settle("went-back"); } catch (error) {
          if (copy.machine !== copies.new.machine || copy.machine === host.machine) throw error;
          // Its entry stays open, so it can't start; it learns the outcome when it asks the host.
          report(`${copy.machine} not told that the move went back: ${text(error)}`);
        }
      }
    },
  };

  const started = (name: string, copy: RecordCopy): ProgramStep => ({
    name,
    isDone: async () => ["started", "done"].includes(await copy.outcome() ?? ""),
    run: () => copy.settle("started"),
    undo: nothingToUndo,
  });

  return [
    ...prepare,
    // Before "open", so that on the way back its undo comes after every record says "went back".
    { name: "start-old-again", isDone: () => Promise.resolve(true), run: nothingToUndo, undo: startOldAgain },
    openEverywhere,
    ...move,
    { ...started("started", host), noWayBack: true },
    started("started-new", copies.new),
    ...start,
    {
      name: "done",
      isDone: () => allSay(once([host, copies.new, copies.old]), "done"),
      async run() {
        for (const copy of once([host, copies.new, copies.old])) {
          // The old machine was never told "started": until now its entry said "open", so it could not start.
          if (await copy.outcome() === "open") await copy.settle("started");
          await copy.settle("done");
        }
      },
      undo: nothingToUndo,
    },
    forgetPlanStep(forgetPlan),
  ];
}

/** Safe to repeat, so it runs at every try and counts as done once it worked. */
function forgetPlanStep(forgetPlan: () => Promise<void>): ProgramStep {
  let isForgotten = false;
  return { name: "forget-plan", isDone: () => Promise.resolve(isForgotten), run: async () => { await forgetPlan(); isForgotten = true; }, undo: nothingToUndo };
}
