import type { ConfigEnvironment } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { readProgramRun, resolveProgramRunPath, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";

/** One step of a run. A break can come at any moment, so each function must be safe to call again. */
export type ProgramStep = Readonly<{
  name: string;
  /** Whether the step's effect is there now. A throw means "can't tell", never "no". */
  isDone(): Promise<boolean>;
  run(): Promise<void>;
  /** Takes the effect back, also after a break in the middle of `run`. */
  undo(): Promise<void>;
  /**
   * Makes this step the point of no return: whether it has ever worked. That is a fact that lasts, so read it from a mark
   * saved before the new side takes its first write, never from what runs now. A throw means "can't tell".
   */
  noWayBack?(): Promise<boolean>;
}>;

/** "again": the run is still open and its journal says why; the service that runs the program starts it again. */
export type ProgramRunResult = "completed" | "went-back" | "again";

export type ProgramRunOptions = Readonly<{
  run: string;
  steps: readonly ProgramStep[];
  environment?: ConfigEnvironment;
  operations?: ConfigWriteOperations;
}>;

type Direction = "on" | "back" | "again";
const text = (error: unknown): string => (error instanceof Error ? error.message : String(error)) || "unknown error";

async function readStartedRun(run: string, steps: readonly ProgramStep[], environment: ConfigEnvironment): Promise<ProgramRun> {
  const reading = await readProgramRun(run, environment);
  if (reading.kind === "none") throw new Error(`No ${run} run was started.`);
  if (reading.kind === "unreadable") throw new Error(`Can't read ${reading.path}: ${reading.cause}`);
  const known = reading.run.steps.map(({ name }) => name).join(", ");
  if (reading.run.end === null && known !== steps.map(({ name }) => name).join(", ")) throw new Error(`${reading.run.id} was started with other steps: ${known}.`);
  return reading.run;
}

/** Goes on with the open run from its journal. A journal that can't be read or saved throws, so nothing happens unrecorded. */
export async function continueProgramRun({ run, steps, environment = process.env, operations }: ProgramRunOptions): Promise<ProgramRunResult> {
  let journal = await readStartedRun(run, steps, environment);
  // The write before the break may have ended "unconfirmed".
  await confirmConfigFileSurvives(resolveProgramRunPath(run, environment), operations);
  if (journal.end !== null) return journal.end;

  async function save(change: Partial<ProgramRun>): Promise<void> {
    const next = { ...journal, ...change };
    await saveProgramRun(next, environment, operations);
    journal = next;
  }
  const mark = (index: number, state: ProgramRun["steps"][number]["state"], reason: string | null = null): Pick<ProgramRun, "steps"> => ({
    steps: journal.steps.map((step, position) => position === index ? { ...step, state, reason, at: step.state === state ? step.at : new Date().toISOString() } : step),
  });
  const recordFailure = (index: number, state: "begun" | "undoing", error: unknown) => save(mark(index, state, text(error)));
  const pastNoWayBack = () => steps.some(({ noWayBack }, index) => noWayBack !== undefined && journal.steps[index]!.state === "finished");

  async function forward(index: number): Promise<Direction> {
    const step = steps[index]!;
    if (journal.steps[index]!.state === "waiting") await save(mark(index, "begun"));
    let failure: string | undefined;
    try {
      if (!await step.isDone()) {
        await step.run();
        if (!await step.isDone()) failure = `${step.name} had no effect.`;
      }
    } catch (error) { failure = text(error); }
    let isPast = pastNoWayBack();
    if (failure !== undefined && step.noWayBack !== undefined) {
      // The step may have worked although it failed, now or before a break, and "can't tell" never goes back.
      try { isPast = await step.noWayBack(); } catch (error) {
        await recordFailure(index, "begun", error);
        return "again";
      }
    }
    if (failure === undefined) {
      await save(mark(index, "finished"));
      return "on";
    }
    if (isPast) {
      await recordFailure(index, "begun", failure);
      return "again";
    }
    await save({ ...mark(index, "begun", failure), direction: "back", reason: failure });
    return "back";
  }

  if (journal.direction === "forward") {
    let direction: Direction = "on";
    for (let index = 0; index < steps.length && direction === "on"; index += 1) {
      if (journal.steps[index]!.state !== "finished") direction = await forward(index);
    }
    if (direction === "again") return "again";
    if (direction === "on") {
      await save({ end: "completed" });
      return "completed";
    }
  }
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const { state, reason } = journal.steps[index]!;
    if (state === "waiting" || state === "undone") continue;
    if (state !== "undoing") await save(mark(index, "undoing", reason));
    try { await steps[index]!.undo(); } catch (error) {
      await recordFailure(index, "undoing", error);
      return "again";
    }
    await save(mark(index, "undone"));
  }
  await save({ end: "went-back" });
  return "went-back";
}
