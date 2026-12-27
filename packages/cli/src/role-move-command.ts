import type { ConfigEnvironment } from "@cairn/contract/config";
import { removeHostMove, removeMoveYes } from "@cairn/contract/host-move";
import { readRecordEntries, readRunningMove, recordMoveOutcome, type HostRecordEntry } from "@cairn/contract/host-record";
import { PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress, programRunSeenAt, readProgramRun, removeProgramRun, ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
import { emitCommandRun } from "./command-telemetry.ts";
import type { Output } from "./tracked-work-rollback.ts";

export const ROLE_MOVE_USAGE = "  cairn role-move <status|end [--give-up <move>]> (a move of the host or the gateways on this machine)";

type Context = Output & Readonly<{ environment: NodeJS.ProcessEnv; now?: () => number }>;

export async function runRoleMoveCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [action, flag, giveUp] = args;
    const isKnown = args.length === 1 ? action === "status" || action === "end" : args.length === 3 && action === "end" && flag === "--give-up";
    if (!isKnown) {
      context.warn(ROLE_MOVE_USAGE);
      return exitCode = 64;
    }
    return exitCode = action === "status" ? await showMove(context) : await endMove(context, giveUp);
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    return exitCode;
  } finally { await emitCommandRun("role-move-command.ts", started, exitCode, context.environment); }
}

const localTime = (time: string): string => new Date(time).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" });

function describe(run: ProgramRun): string[] {
  const { step, since, next, reason } = programRunProgress(run);
  const why = reason === null ? [] : [`Reason: ${reason}`];
  if (run.end !== null) return [`${run.id} ${run.end === "completed" ? "is done" : "went back"} since ${localTime(since)}.`, ...why];
  return [
    `${run.id} ${run.direction === "forward" ? "goes on" : "goes back"}: ${step ?? "last step"} since ${localTime(since)}.`,
    ...next === null ? [] : [`Next: ${next}.`],
    ...why,
  ];
}

async function showMove({ environment, print, warn, now = Date.now }: Context): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") {
    warn(`Can't read ${reading.path}: ${reading.cause}`);
    warn(await whyItMustStay(environment, now()) ?? "To remove it: cairn role-move end");
    return 1;
  }
  for (const line of reading.kind === "none" ? ["No move is running."] : describe(reading.run)) print(line);
  if (reading.kind === "run" && isStuck(reading.run) && await findHalfway(reading.run, environment) !== undefined) print(howToGiveUp(reading.run));
  return 0;
}

type Halfway = Readonly<{ entry: HostRecordEntry; does: "goes back" | "finishes" | "waits" }>;

const howToGiveUp = ({ id }: ProgramRun) => `To give it up: cairn role-move end --give-up ${id}`;

/** Whether the step the run is at has failed. A run that turned back has a reason too, but that one doesn't stop it. */
const isStuck = (run: ProgramRun) => run.steps.some(({ name, reason }) => reason !== null && name === programRunProgress(run).step);

/** A move whose old side may be stopped, or that a machine wasn't told of yet, although the record doesn't show it. */
async function findHalfway(run: ProgramRun, environment: ConfigEnvironment): Promise<Halfway | undefined> {
  const entry = (await readRecordEntries(environment)).find(({ role, number }) => `${role}-${String(number)}` === run.id);
  if (entry === undefined || run.end !== null) return undefined;
  const stateOf = (step: string) => run.steps.find(({ name }) => name === step)?.state;
  if (run.direction === "back") return (entry.outcome === "open" || entry.outcome === "went-back") && stateOf("start-old-again") !== "undone" ? { entry, does: "goes back" } : undefined;
  if (entry.outcome === "open" && isStuck(run)) return { entry, does: "waits" };
  return entry.outcome === "done" && stateOf("done") !== undefined && stateOf("done") !== "waiting" ? { entry, does: "finishes" } : undefined;
}

/** Throws away what nobody goes on with. Who may run is decided by the record alone, so a move that stands there stays. */
async function endMove({ environment, print, warn, now = Date.now }: Context, giveUp?: string): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  const halfway = reading.kind === "run" ? await findHalfway(reading.run, environment) : undefined;
  if (reading.kind === "run" && halfway !== undefined && giveUp !== reading.run.id) {
    for (const line of [`Can't end it: ${reading.run.id} still ${halfway.does}.`, ...describe(reading.run).slice(1), howToGiveUp(reading.run)]) warn(line);
    return 1;
  }
  const refusal = halfway === undefined ? await whyItMustStay(environment, now()) : await whoIsAtWork(environment, now());
  if (refusal !== undefined) {
    warn(refusal);
    return 1;
  }
  if (halfway?.entry.outcome === "open") await recordMoveOutcome(halfway.entry, "went-back", environment);
  if (reading.kind === "run") for (const line of describe(reading.run)) print(line);
  const yes = await removeMoveYes(environment);
  const plan = await removeHostMove(environment);
  // Last, so that an end that broke off still shows the move.
  const journal = await removeProgramRun(ROLE_MOVE_RUN, environment);
  print(yes || plan || journal ? "Ended." : "No move is running.");
  if (halfway !== undefined && halfway.does !== "finishes") print(`The old side was not started again. Check that ${halfway.entry.machine} doesn't run, then start it yourself.`);
  if (halfway !== undefined) print("A machine that wasn't told still says open and can't start. The next move corrects that.");
  return 0;
}

async function whyItMustStay(environment: ConfigEnvironment, now: number): Promise<string | undefined> {
  const recorded = await readRunningMove(environment);
  if (recorded !== undefined) return `Can't end it: moving ${recorded.role} to ${recorded.machine} (number ${String(recorded.number)}) is ${recorded.outcome}.`;
  return whoIsAtWork(environment, now);
}

async function whoIsAtWork(environment: ConfigEnvironment, now: number): Promise<string | undefined> {
  const seenAt = await programRunSeenAt(ROLE_MOVE_RUN, environment);
  if (seenAt === undefined || Math.abs(now - seenAt) >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS) return undefined;
  return `Can't end it: the move program was at work in the last ${String(PROGRAM_RUN_SILENT_AFTER_MILLISECONDS / 1_000)} seconds.`;
}
