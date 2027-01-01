import type { ConfigEnvironment } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { aheadIn, PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, readProgramRun, resolveProgramRunPath, saveProgramRun, showProgramRunAlive, turnProgramRunBack, type ProgramRun } from "@cairn/contract/program-run";

type StepCompletion = Readonly<{ summary: NonNullable<ProgramRun["summary"]>; report?: string }>;

export class RemovalNeedsVerification extends Error {}

/** One step of a run. A break can come at any moment, so each function must be safe to call again. */
export type ProgramStep = Readonly<{
  name: string;
  /**
   * Whether the step's effect is there now. Before the point of no return a throw turns the run back, so that no machine
   * stays stopped for a question that failed. At that point and after it a throw means "can't tell", never "no".
   */
  isDone(): Promise<boolean>;
  /** Returns any summary fields to save with the finished step. */
  run(bindRecord?: (at: string) => Promise<void>, journal?: Readonly<ProgramRun>): Promise<void | StepCompletion>;
  /** Takes the effect back, also after a break in the middle of `run`, or when `run` was never called. */
  undo(): Promise<void>;
  /**
   * Once this step is done, the run only goes forward. Its effect lasts, and it comes before the first step that lets the
   * other machine run. So `isDone` reads a saved fact, and its "no" means that machine was never allowed to start.
   */
  noWayBack?: true;
}>;

/** "again": the run is still open and its journal says why; the service that runs the program starts it again. */
export type ProgramRunResult = "completed" | "went-back" | "again";

export type ProgramRunOptions = Readonly<{
  run: string;
  steps: readonly ProgramStep[];
  environment?: ConfigEnvironment;
  operations?: ConfigWriteOperations;
  clock?: RetryClock;
  report?: (line: string) => void;
  turnBack?: (journal: ProgramRun, saveDirection: (reason?: string) => Promise<void>) => Promise<void>;
  reportAlive?: (signal: AbortSignal) => Promise<void>;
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

/** Until the work ends, whatever step it is at. One missed sign is harmless, so a failure doesn't stop the work. */
async function keepShowingAlive(run: string, environment: ConfigEnvironment, clock: RetryClock, signal: AbortSignal, report: (line: string) => void,
  reportAlive: ProgramRunOptions["reportAlive"]): Promise<void> {
  let sending: Promise<void> | undefined;
  while (!signal.aborted) {
    try { await showProgramRunAlive(run, environment); } catch (error) { report(`can't show that ${run} is running: ${text(error)}`); }
    if (reportAlive !== undefined && sending === undefined && !signal.aborted) {
      sending = reportAlive(signal).catch((error: unknown) => { if (!signal.aborted) report(`can't tell the host that ${run} is running: ${text(error)}`); })
        .finally(() => { sending = undefined; });
    }
    await clock.wait(PROGRAM_RUN_SEEN_EVERY_MILLISECONDS, signal);
  }
}

/** Renews the journal's sign of life for as long as the work takes, starting before its first action. */
export async function whileShowingAlive<Value>({ run, environment = process.env, clock = systemRetryClock, report = (line) => { process.emitWarning(line); }, reportAlive }: Omit<ProgramRunOptions, "steps">,
  work: () => Promise<Value>): Promise<Value> {
  await showProgramRunAlive(run, environment);
  const working = new AbortController();
  const alive = keepShowingAlive(run, environment, clock, working.signal, report, reportAlive);
  try { return await work(); } finally {
    working.abort();
    await alive;
  }
}

/** Goes on with the open run from its journal. A journal that can't be read or saved throws, so nothing happens unrecorded. */
export async function continueProgramRun(options: ProgramRunOptions): Promise<ProgramRunResult> {
  const { run, environment = process.env, operations, steps } = options;
  const started = await readStartedRun(run, steps, environment);
  // The write before the break may have ended "unconfirmed".
  await confirmConfigFileSurvives(resolveProgramRunPath(run, environment), operations);
  if (started.end !== null) return started.end;
  return whileShowingAlive(options, () => workThrough(started, options));
}

async function workThrough(started: ProgramRun, { steps, environment = process.env, operations, turnBack, report }: ProgramRunOptions): Promise<ProgramRunResult> {
  let journal = started;

  async function save(change: Partial<ProgramRun>): Promise<void> {
    const next = { ...journal, ...change };
    await saveProgramRun(next, environment, operations);
    journal = next;
  }
  const bindRecord = (at: string) => {
    if (journal.recordAt === at) return Promise.resolve();
    if (journal.recordAt !== undefined) throw new Error("The journal belongs to another recorded yes.");
    return save({ recordAt: at });
  };
  // A later failure may only mean that nobody answered, so keep earlier failures until the step works.
  const mark = (index: number, state: ProgramRun["steps"][number]["state"], reason: string | null = null, error?: unknown): Pick<ProgramRun, "steps"> => {
    const settled = state === "finished" || state === "undone";
    const needsVerification = error instanceof RemovalNeedsVerification;
    const ahead = aheadIn(needsVerification ? error.cause : error);
    return { steps: journal.steps.map((step, position) => position === index ? {
      ...step, state, reason, ahead: settled ? undefined : ahead ?? step.ahead,
      removalNeedsVerification: state !== "begun" ? undefined : needsVerification ? true : step.removalNeedsVerification,
      at: step.state === state ? step.at : new Date().toISOString(),
    } : step) };
  };
  const recordFailure = (index: number, state: "begun" | "undoing", error: unknown) => save(mark(index, state, text(error), error));
  const pastNoWayBack = () => steps.some(({ noWayBack }, index) => noWayBack === true && journal.steps[index]!.state === "finished");

  async function finish(index: number, completion: void | StepCompletion): Promise<void> {
    const finished = mark(index, "finished");
    if (completion === undefined) return save(finished);
    await save({ ...finished, summary: { ...journal.summary, ...completion.summary } });
    if (completion.report !== undefined) report?.(completion.report);
  }

  async function forward(index: number): Promise<Direction> {
    const step = steps[index]!;
    if (journal.steps[index]!.state === "waiting") await save(mark(index, "begun"));
    let failure: unknown;
    let completion: void | StepCompletion = undefined;
    try {
      if (!await step.isDone()) {
        completion = await step.run(bindRecord, journal);
        if (!await step.isDone()) failure = new Error(`${step.name} had no effect.`);
      }
    } catch (error) { failure = error ?? new Error(); }
    if (failure !== undefined && step.noWayBack === true) {
      // The step may have worked although it failed, so its effect decides, and "can't tell" never goes back.
      try { if (await step.isDone()) failure = undefined; } catch (error) {
        await recordFailure(index, "begun", error);
        return "again";
      }
    }
    if (failure === undefined) {
      await finish(index, completion);
      return "on";
    }
    if (pastNoWayBack()) {
      await recordFailure(index, "begun", failure);
      return "again";
    }
    const stepReason = text(failure);
    let savingDirection = false;
    const saveDirection = async (reason = stepReason) => {
      savingDirection = true;
      journal = await turnProgramRunBack(journal.run, reason, mark(index, "begun", stepReason, failure).steps, environment, operations);
    };
    if (turnBack === undefined) await saveDirection();
    else try { await turnBack(journal, saveDirection); } catch (error) {
      if (savingDirection) throw error;
      await recordFailure(index, "begun", error);
      return "again";
    }
    return "back";
  }

  if (journal.direction === "forward") {
    let direction: Direction = "on";
    for (let index = 0; index < steps.length && direction === "on"; index += 1) {
      if (journal.steps[index]!.state !== "finished") direction = await forward(index);
    }
    if (direction === "again") return "again";
    if (direction === "on") {
      await save({ end: "completed", reason: null });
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
