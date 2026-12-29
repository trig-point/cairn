import type { ConfigEnvironment } from "@cairn/contract/config";
import { isMoveReplaced, removeHostMove, removeMoveAnswer, removeMoveQuestion, removeMoveYes } from "@cairn/contract/host-move";
import { readRecordEntries, readRunningMove, recordGuide, recordMoveOutcome, UnreadableHostFile, type HostRecordEntry } from "@cairn/contract/host-record";
import { canStillStartASide, endMoveByHand, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress, programRunSeenAt, readProgramRun, removeProgramRun, ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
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
    if (error instanceof UnreadableHostFile && args[0] === "status") context.warn(`See ${recordGuide("gateways")}`);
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
  for (const line of reading.kind === "none" ? [] : describe(reading.run)) print(line);
  if (reading.kind === "none" || reading.run.end !== null) for (const line of await withoutProgram(environment, reading.kind === "none")) print(line);
  if (reading.kind === "run" && isStuck(reading.run)) for (const line of await wayOut(reading.run, environment)) print(line);
  else if (reading.kind === "run" && reading.run.end === null && await whoIsAtWork(environment, now()) === undefined) {
    const entries = await readRecordEntries(environment);
    if (await whyNotEnd(reading.run, entries, undefined, environment, now()) === undefined) print("To end it: cairn role-move end");
  }
  return 0;
}

/** The record can hold a running move on a machine where no move program has an open journal. */
async function withoutProgram(environment: ConfigEnvironment, isAlone: boolean): Promise<string[]> {
  const move = await readRunningMove(environment);
  if (move === undefined) return isAlone ? ["No move is running.", "To clear leftover move files: cairn role-move end"] : [];
  return [`Moving ${move.role} to ${move.machine} (number ${String(move.number)}) is ${move.outcome}. No steps are saved here.`, endMoveByHand(environment)];
}

type Entries = readonly HostRecordEntry[];
const ownEntry = ({ id }: ProgramRun, entries: Entries) => entries.find(({ role, number }) => `${role}-${String(number)}` === id);
const isReplaced = ({ id }: ProgramRun, entries: Entries) => isMoveReplaced(id, entries);

/** Whether the step the run is at has failed. A run that turned back has a reason too, but that one doesn't stop it. */
const isStuck = (run: ProgramRun) => run.end === null && run.steps.some(({ name, reason }) => reason !== null && name === programRunProgress(run).step);

/** A machine's record is further than this host's: whoever ends or gives up the move here could start a second side. */
function whoIsAhead(run: ProgramRun, entries: Entries): string[] | undefined {
  const ahead = run.steps.find((step) => step.ahead !== undefined)?.ahead;
  if (ahead === undefined || run.end !== null) return undefined;
  const { machine, role, number, runsOn } = ahead;
  // The guide's entry: with it a person has said who runs the role, whichever role this run moves.
  if (entries.some((entry) => entry.role === role && entry.outcome === "done" && entry.number > number)) return undefined;
  return [...runsOn === null ? [] : [`${machine} says ${runsOn} ${role === "host" ? "is host" : "runs the gateways"}.`], `To correct the record: ${recordGuide(role)}`];
}

/** What a move that is stuck needs from a person. Nothing after "started": then only the machine it waits for helps. */
async function wayOut(run: ProgramRun, environment: ConfigEnvironment): Promise<string[]> {
  const entries = await readRecordEntries(environment);
  const ahead = whoIsAhead(run, entries);
  if (ahead !== undefined) return ahead;
  if (findHalfway(run, entries) !== undefined) return [`To give it up: cairn role-move end --give-up ${run.id}`];
  return await readRunningMove(environment) === undefined ? ["To end it: cairn role-move end"] : [];
}

type Halfway = "goes back" | "finishes" | "waits";

/** A move whose old side may be stopped, or that a machine wasn't told of yet, although the record doesn't show it. */
function findHalfway(run: ProgramRun, entries: Entries): Halfway | undefined {
  const outcome = ownEntry(run, entries)?.outcome;
  if (outcome === undefined || run.end !== null || isReplaced(run, entries)) return undefined;
  if (run.direction === "back") return (outcome === "open" || outcome === "went-back") && canStillStartASide(run) ? "goes back" : undefined;
  if (outcome === "open") return "waits";
  return outcome === "done" && !canStillStartASide(run) ? "finishes" : undefined;
}

/** What the end of a move that wasn't over leaves behind: which machine, what its record says and what to do. */
function leftBehind(run: ProgramRun, entries: Entries): string[] {
  const opened = run.steps.findIndex(({ name }) => name === "open");
  if (run.end !== null || isReplaced(run, entries) || opened < 0 || run.steps[opened]!.state === "waiting") return [];
  const own = ownEntry(run, entries);
  // Without an entry nothing was opened, so only a later step can have stopped the old side.
  if (own === undefined && run.steps.slice(opened + 1).every(({ state }) => state === "waiting")) return [];
  const old = own?.previousMachine ?? "the old machine", next = own?.machine ?? "the new machine";
  // This machine's own record is right already. A move of the host is run by the old host.
  const here = own?.role === "host" ? old : entries.findLast(({ role, outcome }) => role === "host" && outcome === "done")?.machine;
  const mayStillSay = (machine: string, effect: string, word: string) => machine === here ? [] : [`The record on ${machine} may still say ${word}. ${effect} The next move corrects that.`];
  const cannotStart = "It can't start then.";
  if (own?.outcome === "done") return run.steps.some(({ name, state }) => name === "done" && state === "finished") ? [] : [...mayStillSay(next, "It runs with that.", "started"), ...mayStillSay(old, cannotStart, "open")];
  const correctOld = old === here ? "" : `If host-record.json on ${old} still says open, change it to went-back and remove receiverKey from that entry. `;
  return [
    ...run.direction === "back" && !canStillStartASide(run) ? [] : [`${correctOld}Check that ${next} doesn't run, then start ${old} if it isn't running.`],
    ...mayStillSay(next, cannotStart, "open"),
  ];
}

/** Why `end` leaves everything as it is, line by line, or undefined. */
async function whyNotEnd(run: ProgramRun | undefined, entries: Entries, giveUp: string | undefined, environment: ConfigEnvironment, now: number): Promise<string[] | undefined> {
  const halfway = run === undefined ? undefined : findHalfway(run, entries);
  const isAhead = run !== undefined && whoIsAhead(run, entries) !== undefined;
  if (run !== undefined && (isAhead || (halfway !== undefined && giveUp !== run.id))) {
    const why = isAhead ? "a machine is ahead" : `${run.id} still ${halfway ?? "waits"}`;
    return [`Can't end it: ${why}.`, ...describe(run).slice(1), ...await wayOut(run, environment)];
  }
  const refusal = halfway === undefined ? await whyItMustStay(environment, now) : await whoIsAtWork(environment, now);
  return refusal === undefined ? undefined : [refusal];
}

/** Throws away what nobody goes on with. Who may run is decided by the record alone, so a move that stands there stays. */
async function endMove({ environment, print, warn, now = Date.now }: Context, giveUp?: string): Promise<number> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  const run = reading.kind === "run" ? reading.run : undefined;
  const entries = await readRecordEntries(environment);
  const refusal = await whyNotEnd(run, entries, giveUp, environment, now());
  if (refusal !== undefined) {
    for (const line of refusal) warn(line);
    return 1;
  }
  const own = run === undefined ? undefined : ownEntry(run, entries);
  if (own?.outcome === "open") await recordMoveOutcome(own, "went-back", environment);
  if (run !== undefined) for (const line of describe(run)) print(line);
  const yes = await removeMoveYes(environment);
  const plan = await removeHostMove(environment);
  // A program that died while it asked leaves its question, which the next move would serve.
  await removeMoveQuestion(environment);
  await removeMoveAnswer(environment);
  // Last, so that an end that broke off still shows the move.
  const journal = await removeProgramRun(ROLE_MOVE_RUN, environment);
  print(yes || plan || journal ? "Ended." : "No move is running.");
  if (run !== undefined) for (const line of leftBehind(run, entries)) print(line);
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
