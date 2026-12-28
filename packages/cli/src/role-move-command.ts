import type { ConfigEnvironment } from "@cairn/contract/config";
import { removeHostMove, removeMoveYes } from "@cairn/contract/host-move";
import { NO_MOVE_GUIDE, readRunningMove, UnreadableHostFile } from "@cairn/contract/host-record";
import { PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress, programRunSeenAt, readProgramRun, removeProgramRun, ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
import { emitCommandRun } from "./command-telemetry.ts";
import type { Output } from "./tracked-work-rollback.ts";

export const ROLE_MOVE_USAGE = "  cairn role-move <status|end> (a move of the host or the gateways on this machine)";

type Context = Output & Readonly<{ environment: NodeJS.ProcessEnv; now?: () => number }>;

export async function runRoleMoveCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [action] = args;
    if (args.length !== 1 || (action !== "status" && action !== "end")) {
      context.warn(ROLE_MOVE_USAGE);
      return exitCode = 64;
    }
    return exitCode = action === "status" ? await showMove(context) : await endMove(context);
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    if (error instanceof UnreadableHostFile && args[0] === "status") context.warn(`See ${NO_MOVE_GUIDE}`);
    return exitCode;
  } finally { await emitCommandRun("role-move-command.ts", started, exitCode, context.environment); }
}

const localTime = (time: string): string => new Date(time).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" });

function describe(run: ProgramRun): string[] {
  const { step, since, next, reason } = programRunProgress(run);
  if (run.end !== null) return [`${run.id} ${run.end === "completed" ? "is done" : "went back"} since ${localTime(since)}.`];
  return [
    `${run.id} ${run.direction === "forward" ? "goes on" : "goes back"}: ${step ?? "last step"} since ${localTime(since)}.`,
    ...next === null ? [] : [`Next: ${next}.`],
    ...reason === null ? [] : [`Reason: ${reason}`],
  ];
}

async function showMove({ environment, print, warn, now = Date.now }: Context): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") {
    warn(`Can't read ${reading.path}: ${reading.cause}`);
    warn(await whyItMustStay(environment, now()) ?? "To remove it: cairn role-move end");
    return 1;
  }
  for (const line of reading.kind === "none" ? [await withoutProgram(environment)] : describe(reading.run)) print(line);
  return 0;
}

/** The record can hold an open move on a machine where no move program has a journal. */
async function withoutProgram(environment: ConfigEnvironment): Promise<string> {
  const move = await readRunningMove(environment);
  return move === undefined ? "No move is running." : `Moving ${move.role} to ${move.machine} (number ${String(move.number)}) is ${move.outcome}. No steps are saved here.`;
}

/** Throws away what nobody goes on with. Who may run is decided by the record alone, so a move that stands there stays. */
async function endMove({ environment, print, warn, now = Date.now }: Context): Promise<number> {
  const refusal = await whyItMustStay(environment, now());
  if (refusal !== undefined) {
    warn(refusal);
    return 1;
  }
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "run") for (const line of describe(reading.run)) print(line);
  const yes = await removeMoveYes(environment);
  const plan = await removeHostMove(environment);
  // Last, so that an end that broke off still shows the move.
  const journal = await removeProgramRun(ROLE_MOVE_RUN, environment);
  print(yes || plan || journal ? "Ended." : "No move is running.");
  return 0;
}

async function whyItMustStay(environment: ConfigEnvironment, now: number): Promise<string | undefined> {
  const recorded = await readRunningMove(environment);
  if (recorded !== undefined) return `Can't end it: moving ${recorded.role} to ${recorded.machine} (number ${String(recorded.number)}) is ${recorded.outcome}.`;
  const seenAt = await programRunSeenAt(ROLE_MOVE_RUN, environment);
  if (seenAt === undefined || Math.abs(now - seenAt) >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS) return undefined;
  return `Can't end it: the move program was at work in the last ${String(PROGRAM_RUN_SILENT_AFTER_MILLISECONDS / 1_000)} seconds.`;
}
