import type { ConfigEnvironment } from "@cairn/contract/config";
import { MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS, readHostMove, removeHostMove, removeMoveYes } from "@cairn/contract/host-move";
import { readRecordEntries } from "@cairn/contract/host-record";
import { programRunProgress, readProgramRun, removeProgramRun, ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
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

async function showMove({ environment, print, warn }: Context): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") {
    warn(`Can't read ${reading.path}: ${reading.cause}. To remove it: cairn role-move end`);
    return 1;
  }
  for (const line of reading.kind === "none" ? ["No move is running."] : describe(reading.run)) print(line);
  return 0;
}

/** Throws away what nobody goes on with. Who may run is decided by the record alone, so a move that stands there stays. */
async function endMove({ environment, print, warn, now = Date.now }: Context): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "none" || (reading.kind === "run" && reading.run.end !== null)) {
    print("No move is running.");
    return 0;
  }
  const refusal = await whyItMustStay(environment, now());
  if (refusal !== undefined) {
    warn(refusal);
    return 1;
  }
  if (reading.kind === "run") for (const line of describe(reading.run)) print(line);
  await removeMoveYes(environment);
  await removeHostMove(environment);
  // Last, so that an end that broke off can be repeated.
  await removeProgramRun(ROLE_MOVE_RUN, environment);
  print("Ended.");
  return 0;
}

async function whyItMustStay(environment: ConfigEnvironment, now: number): Promise<string | undefined> {
  const recorded = (await readRecordEntries(environment)).find(({ outcome }) => outcome === "open" || outcome === "started");
  if (recorded !== undefined) return `Can't end it: moving ${recorded.role} to ${recorded.machine} (number ${String(recorded.number)}) is ${recorded.outcome}.`;
  const seenAt = (await readHostMove(environment))?.seenAt;
  return seenAt !== undefined && Math.abs(now - Date.parse(seenAt)) < MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS ? "Can't end it: the move program is still running." : undefined;
}
