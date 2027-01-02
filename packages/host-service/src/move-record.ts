import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { pendingGatewayRolePlan } from "@cairn/contract/gateway-move-state";
import { followRecord, isSameMove, readRecordEntries, RecordMisfit, resolveHostRecordPaths, saveRecordCopy, withOutcome, type HostRecordEntry, type MoveReference, type OpenMove } from "@cairn/contract/host-record";
import { aheadIn, canStillStartASide, journalMatchesMove, MachineAhead, OPERATOR_GO_BACK_REASON, programRunProgress, readProgramRun, ROLE_MOVE_RUN, roleMoveStarted, saveProgramRun, type ProgramRun, type RoleMoveDecision } from "@cairn/contract/program-run";
import { continueProgramRun, RemovalNeedsVerification, whileShowingAlive, type ProgramRunOptions, type ProgramRunResult, type ProgramStep } from "./program-run.ts";
import { readRunningInstall, withMoveInstallLocks, withMoveRestartLocks } from "./running-install.ts";

export type { MoveReference } from "@cairn/contract/host-record";
export type MoveEntry = OpenMove & Required<Pick<OpenMove, "number" | "at">>;
type Outcome = HostRecordEntry["outcome"];
type Entries = readonly HostRecordEntry[];

/** A machine that gave no answer. Any other error is an answer, and a move never passes over it. */
export class MachineNotReached extends Error {}

/** One machine's own copy of the record. A machine that can't be reached throws MachineNotReached. */
export type RecordCopy = Readonly<{
  machine: string;
  /** Every entry there, of both roles. */
  read(): Promise<Entries>;
  /** Follows the host's entries (`followRecord`) in one write, and returns only once that machine confirmed it. */
  save(target: Entries, move: MoveReference): Promise<void>;
  /** What installs or updates Cairn there now, in words, or undefined. A throw means "can't tell". */
  installing(): Promise<string | undefined>;
  /** Runs a restart under this machine's setup and install locks. */
  withRestartLocks?(start: () => Promise<void>): Promise<void>;
  /** The newly started host will receive done with its closed journal. */
  deferHostOutcome?: true;
}>;

type HostRecordCopy = RecordCopy & Readonly<{ confirmDurable(): Promise<void> }>;

/** The copy on the machine the program runs on. */
export function localRecordCopy(machine: string, environment: ConfigEnvironment, operations?: ConfigWriteOperations): HostRecordCopy {
  return {
    machine,
    read: () => readRecordEntries(environment),
    confirmDurable: () => confirmConfigFileSurvives(resolveHostRecordPaths(environment).recordPath, operations),
    save: (target, move) => withMoveRecordSave(target, move, environment, () => saveRecordCopy(target, move, environment, operations), machine),
    installing: () => readRunningInstall(environment),
    withRestartLocks: start => withMoveRestartLocks(environment, start),
  };
}

/** The move run lock is already held. Gateway commands must finish before their local copy opens. */
export function withMoveRecordSave<Result>(target: Entries, move: MoveReference, environment: ConfigEnvironment, save: () => Promise<Result>, machine?: string): Promise<Result> {
  const own = findMove(target, move);
  if (own?.role !== "gateways" || own.outcome !== "open") return save();
  return withMoveInstallLocks(environment, "opening the gateway move", async () => {
    if (target.some(entry => entry !== own && isRunning(entry))) throw new Error("The host sent another running move.");
    const existing = findMove(await readRecordEntries(environment), move);
    if (existing?.outcome !== "open" || !isSameMove(existing, own)) {
      const pending = await pendingGatewayRolePlan(environment, machine);
      if (pending !== undefined) throw new Error(pending);
    }
    return save();
  });
}

/** `host` keeps the record that decides; in a move of the host it is the old machine. */
export type RecordCopies = Readonly<{ host: HostRecordCopy; old: RecordCopy; new: RecordCopy }>;

export type RoleMoveParts = Readonly<{
  copies: RecordCopies;
  reference: MoveReference;
  /** The entry of this move, from its plan and the yes; the same at every call. */
  entry(): Promise<MoveEntry>;
  /** Everything up to the yes, the wait for it included. Nothing stops here. */
  prepare: readonly MovePreparationStep[];
  /** Whether all of the old side runs. A throw means "can't tell", and the way back then waits. */
  isOldRunning(): Promise<boolean>;
  /** Lets the old side start again. Called on the way back only, after every record says "went back", and only if it doesn't run. */
  startOldAgain(): Promise<void>;
  /** From the first stop to the last check before the new machine may start. */
  move: readonly ProgramStep[];
  /** Verifies source removal for this gateway move. Safe to call again after the removal. */
  removeSource?(started: HostRecordEntry): Promise<boolean>;
  /** The new side's start and everything after it. Only forward. */
  start: readonly ProgramStep[];
  /** Whether the operator said not to wait for the old machine any more. Its entry then stays as it is, and it can't start. */
  isOldGivenUp(): Promise<boolean>;
  /** Removes the plan and the yes. */
  forgetPlan(): Promise<void>;
  report: (line: string) => void;
}>;

export type MovePreparationStep = Omit<ProgramStep, "run"> & Readonly<{
  run(checkGoingBack?: () => Promise<void>): Promise<void>;
}>;

type RoleMoveControl = Readonly<{
  environment: ConfigEnvironment;
  decision(recordAt?: string): Promise<RoleMoveDecision | undefined>;
  writeUnlessGoingBack(write: () => Promise<void>): Promise<void>;
  withDecision?<Result>(work: (decision: RoleMoveDecision | undefined) => Promise<Result>): Promise<Result>;
}>;

const text = (error: unknown): string => error instanceof Error ? error.message : String(error);
const once = (copies: readonly RecordCopy[]): RecordCopy[] => copies.filter(({ machine }, index) => copies.findIndex((other) => other.machine === machine) === index);
const nothingToUndo = () => Promise.resolve();
const isRunning = ({ outcome }: HostRecordEntry) => outcome === "open" || outcome === "started";
const nameOf = ({ role, number }: MoveReference) => `${role} ${String(number)}`;

/** Every question to a machine goes through here, so that a move that stops names the machine. */
async function ask<Value>({ machine }: RecordCopy, work: () => Promise<Value>): Promise<Value> {
  try { return await work(); } catch (error) {
    const reason = `Waiting for ${machine}: ${text(error)}`;
    if (error instanceof MachineNotReached) throw new MachineNotReached(reason, { cause: error });
    if (error instanceof RecordMisfit) throw new MachineAhead(reason, { machine, role: error.role, number: error.number, runsOn: error.runsOn }, { cause: error });
    throw new Error(reason, { cause: error });
  }
}

/**
 * Asks every copy whether it fits, before anything is written, copied or started. Only `silent` may give no answer: the
 * side that stays off, whose entry can't start it. The host decides, so it always answers. Returns the copies that did.
 */
async function askAll({ copies, reference, report }: RoleMoveParts, target: Entries, silent?: RecordCopy): Promise<RecordCopy[]> {
  const answered: RecordCopy[] = [];
  for (const copy of once([copies.host, copies.old, copies.new])) {
    try {
      await ask(copy, async () => { followRecord(await copy.read(), target, reference); });
      answered.push(copy);
    } catch (error) {
      if (!(error instanceof MachineNotReached) || copy.machine !== silent?.machine || copy.machine === copies.host.machine) throw error;
      report(`Going on without ${copy.machine}: ${text(error)}`);
    }
  }
  return answered;
}

async function requireNoInstall(asked: readonly RecordCopy[]): Promise<void> {
  for (const copy of once(asked)) {
    let running: string | undefined;
    try { running = await copy.installing(); } catch (error) { throw new Error(`Can't tell whether Cairn is being installed on ${copy.machine}: ${text(error)}`, { cause: error }); }
    if (running !== undefined) throw new Error(`${running} is running on ${copy.machine}.`);
  }
}

const followHost = (copy: RecordCopy, decided: Entries, reference: MoveReference, skipStarted = false) => ask(copy, async () => {
  const current = await copy.read();
  followRecord(current, decided, reference);
  if (skipStarted && findMove(current, reference)?.outcome === "started") return;
  await copy.save(decided, reference);
});

/**
 * Writes the key of a new transfer attempt into the open entry. Gateway moves give the destination the same key. It replaces the key of an earlier attempt, which ends a pipe with that one within 5 seconds.
 */
export async function recordReceiverKey({ copies: { host, old, new: destination }, reference, entry }: Pick<RoleMoveParts, "copies" | "reference" | "entry">, receiverKey: string): Promise<void> {
  const entries = await ask(host, host.read);
  const own = findMove(entries, reference);
  if (own === undefined || !isSameMove(own, await entry())) throw new Error(`The host's record has no entry for ${nameOf(reference)}.`);
  if (own.outcome !== "open") throw new Error(`${nameOf(reference)} is ${own.outcome}, so it takes no key.`);
  const decided = entries.map((one) => one === own ? { ...one, receiverKey } : one);
  for (const copy of once(reference.role === "gateways" ? [host, old, destination] : [host, old])) await followHost(copy, decided, reference);
}

/** The steps of one move in the order the record needs; the parts say what is moved. */
export function roleMoveSteps(parts: RoleMoveParts, control?: RoleMoveControl): ProgramStep[] {
  const { copies, reference, entry, isOldGivenUp, prepare, isOldRunning, startOldAgain, move, start, forgetPlan } = parts;
  const { host, old, new: destination } = copies;
  const deferHostOutcome = reference.role === "host" && copies.new.deferHostOutcome;
  const checkGoingBack = async () => {
    if (await control?.decision() === "go-back") throw new Error(OPERATOR_GO_BACK_REASON);
  };

  /** The host's entries of both roles, with this move's own word as it is to be. */
  async function target(outcome: Outcome): Promise<Entries> {
    const entries = await ask(host, host.read);
    const own = findMove(entries, reference);
    if (own !== undefined) {
      if (!isSameMove(own, await entry())) throw new Error(`The host's record has another move as ${nameOf(reference)}.`);
      return entries.map((one) => one === own ? withOutcome(one, outcome) : one);
    }
    // The host is written first, so without its entry no copy may have one either.
    if (outcome === "went-back") return entries;
    if (outcome !== "open") throw new Error(`The host's record has no entry for ${nameOf(reference)}.`);
    const running = entries.find(isRunning);
    if (running !== undefined) throw new Error(`Moving ${running.role} to ${running.machine} (number ${String(running.number)}).`);
    return [...entries, { ...await entry(), outcome }];
  }
  const follow = (copy: RecordCopy, decided: Entries) => followHost(copy, decided, reference);
  async function confirmHostOutcome(own: HostRecordEntry): Promise<void> {
    await ask(host, host.confirmDurable);
    const confirmed = findMove(await ask(host, host.read), reference);
    if (confirmed === undefined || !isSameMove(own, confirmed) || confirmed.outcome !== own.outcome) {
      throw new Error("The host record changed during confirmation.");
    }
  }

  let isAnyAhead = false;
  const openEverywhere: ProgramStep = {
    ...repeatable("open", async (bindRecord) => {
      await checkGoingBack();
      const open = await target("open");
      const opening = findMove(open, reference);
      if (opening === undefined) throw new Error(`The host's record has no entry for ${nameOf(reference)}.`);
      await bindRecord?.(opening.at);
      try {
        for (const copy of await askAll(parts, open)) {
          if (copy === host && control !== undefined) await control.writeUnlessGoingBack(() => follow(copy, open));
          else await follow(copy, open);
        }
      } catch (error) {
        isAnyAhead = aheadIn(error) !== undefined;
        throw error;
      }
    }),
    async undo() {
      const back = await target("went-back");
      const operatorBack = await control?.decision() === "go-back";
      const asked = await askAll(parts, back, operatorBack || isAnyAhead ? undefined : destination);
      if (operatorBack || reference.role === "gateways") {
        for (const { machine } of once([destination, host, old])) {
          const copy = asked.find((answer) => answer.machine === machine);
          if (copy !== undefined) await follow(copy, back);
        }
      } else {
        for (const copy of asked) await follow(copy, back);
      }
    },
  };

  /** Recheck for installs after all copies have opened. */
  const nothingInstalls = (name: string, asked: readonly RecordCopy[]): ProgramStep => repeatable(name, () => requireNoInstall(asked));

  const { removeSource } = parts;
  // Callers that supply removal get the extra step when opening and resuming the journal.
  const removal = reference.role !== "gateways" || removeSource === undefined ? [] : [
    repeatable("remove-source", async (_bindRecord, journal) => {
      const entries = await ask(host, host.read);
      const started = entries.findLast(({ role }) => role === reference.role);
      if (journal === undefined || started?.outcome !== "started" || started.number !== reference.number || !isSameMove(started, await entry())
        || journal.recordAt !== started.at || !journalMatchesMove(journal, started) || !roleMoveStarted(journal)) {
        throw new Error("Source removal needs the host's started record for this move.");
      }
      await confirmHostOutcome(started);
      try {
        if (old.machine !== host.machine) await followHost(old, entries, reference, true);
        await verifySourceRemoval(old, () => removeSource(started));
      } catch (error) {
        const needsVerification = journal.steps.some(({ name, removalNeedsVerification }) => name === "remove-source" && removalNeedsVerification);
        if (!(error instanceof MachineNotReached) || old.machine === host.machine || needsVerification || !journal.steps.some(
          ({ name, state, at, reason }) => name === "hold-source" && state === "finished" && at !== null && reason === null,
        )) throw error;
        return { summary: { oldCopyKept: true }, report: `${old.machine}: source removal is owed. ${error.message}` };
      }
      return { summary: { oldCopyKept: false } };
    }),
  ];

  return [
    // Only the host: another machine is asked through the plan or the entry, and there is neither yet.
    nothingInstalls("check-host-installs", [host]),
    ...prepare.map((step) => ({ ...step, run: async () => {
      await checkGoingBack();
      await step.run(checkGoingBack);
    } })),
    // Before "open", so that on the way back its undo comes after every record says "went back".
    { name: "start-old-again", isDone: () => Promise.resolve(true), run: nothingToUndo,
      // The way back can begin before anything stopped, and a restart would stop a side that runs.
      undo: async () => {
        if (await ask(copies.old, isOldRunning)) return;
        const { withRestartLocks } = copies.old;
        if (withRestartLocks !== undefined) {
          await ask(copies.old, () => withRestartLocks(startOldAgain));
        } else {
          await requireNoInstall([copies.old]);
          await ask(copies.old, startOldAgain);
        }
      } },
    openEverywhere,
    nothingInstalls("check-installs", [host, copies.old, copies.new]),
    ...move.map<ProgramStep>((step) => ({ ...step, run: async (bindRecord, journal) => {
      // The decision lock is released before invoking the step. A request arriving after that check may let one step finish.
      await checkGoingBack();
      return step.run(bindRecord, journal);
    } })),
    {
      name: "started",
      async isDone() {
        const own = findMove(await ask(host, host.read), reference);
        if (own?.outcome === "started" || own?.outcome === "done") {
          await confirmHostOutcome(own);
          return true;
        }
        if (await control?.decision() === "go-back") return false;
        // Asked here and not in "run": an error here makes the move wait, one in "run" would turn it back.
        await askAll(parts, await target("open"));
        return false;
      },
      run: async () => {
        const write = async () => { await follow(host, await target("started")); };
        await (control === undefined ? write() : control.writeUnlessGoingBack(write));
      },
      undo: nothingToUndo,
      noWayBack: true,
    },
    repeatable("started-new", async () => {
      const started = await target("started");
      await follow(destination, started);
      if (reference.role !== "gateways" || old.machine === host.machine || old.machine === destination.machine) return;
      try {
        await follow(old, started);
      } catch (error) {
        if (!(error instanceof MachineNotReached)) throw error;
        parts.report(`Going on without ${old.machine}: ${error.message}`);
      }
    }),
    ...removal,
    ...start,
    repeatable("done", async () => {
      const done = await target("done");
      const isOldHost = copies.old.machine === host.machine;
      for (const copy of once(isOldHost ? [copies.new, host] : [host, copies.new, copies.old])) {
        if (deferHostOutcome && copy === copies.new) continue;
        const remoteOld = !isOldHost && copy.machine === copies.old.machine;
        if (remoteOld && await isOldGivenUp()) continue;
        try { await follow(copy, done); } catch (error) {
          if (!remoteOld || !(error instanceof MachineNotReached) || control === undefined || await control.decision(findMove(done, reference)?.at) !== "end-wait") throw error;
          const reading = await readProgramRun(ROLE_MOVE_RUN, control.environment);
          if (reading.kind !== "run" || reading.run.steps.some(({ ahead }) => ahead?.machine === copy.machine)) throw error;
          parts.report(`Going on without ${copy.machine}. ${error.message}`);
        }
      }
    }),
    repeatable("forget-plan", () => deferHostOutcome ? Promise.resolve() : forgetPlan()),
  ];
}

const findMove = (entries: Entries, { role, number }: MoveReference) => entries.find((entry) => entry.role === role && entry.number === number);

async function verifySourceRemoval(old: RecordCopy, remove: () => Promise<boolean>): Promise<void> {
  let verified: boolean;
  try {
    verified = await ask(old, remove);
  } catch (error) {
    if (error instanceof MachineNotReached) throw error;
    throw new RemovalNeedsVerification(text(error), { cause: error });
  }
  if (verified !== true) throw new RemovalNeedsVerification(`Removal on ${old.machine} was not verified.`);
}

/** Safe to repeat, so it runs at every try and counts as done once it worked. */
function repeatable(name: string, work: ProgramStep["run"]): ProgramStep {
  let isDone = false;
  return { name, isDone: () => Promise.resolve(isDone), run: async (bindRecord, journal) => {
    const completion = await work(bindRecord, journal);
    isDone = true;
    return completion;
  }, undo: nothingToUndo };
}

/** Goes on with the open move, unless its journal doesn't fit the records: then it stops, and a person ends it. */
export async function continueRoleMove(parts: RoleMoveParts, options: Pick<ProgramRunOptions, "environment" | "operations" | "clock" | "reportAlive">, control?: RoleMoveControl): Promise<ProgramRunResult> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, options.environment);
  if (reading.kind === "run" && reading.run.end === null) {
    const { run } = reading;
    /** A person can end the move while a machine is asked, and an ended move must not come back. */
    const saveIfStillThere = async (next: ProgramRun) => {
      const now = await readProgramRun(ROLE_MOVE_RUN, options.environment);
      if (now.kind !== "run" || now.run.end !== null || now.run.id !== run.id
        || now.run.recordAt !== run.recordAt || now.run.startedAt !== run.startedAt) return false;
      await saveProgramRun(next, options.environment, options.operations);
      return true;
    };
    let checked: Awaited<ReturnType<typeof checkJournal>>;
    let turnBack = false;
    try {
      checked = await whileShowingAlive({ ...options, run: ROLE_MOVE_RUN, report: parts.report }, async () => {
        const operatorBack = await control?.decision() === "go-back";
        turnBack = operatorBack && run.direction === "forward" && !roleMoveStarted(run);
        return checkJournal(turnBack ? { ...run, direction: "back" } : run, parts, operatorBack);
      });
    } catch (error) {
      const reason = text(error);
      parts.report(`${run.id} waits: ${reason}`);
      const { step } = programRunProgress(run);
      // A machine that is ahead stays so while it, or another one, gives no answer.
      await saveIfStillThere({ ...run, steps: run.steps.map((one) => one.name === step ? { ...one, reason, ahead: aheadIn(error) ?? one.ahead } : one) });
      return "again";
    }
    const clearAhead = checked.wereAsked && run.steps.some(({ ahead }) => ahead !== undefined);
    if (turnBack || checked.recordAt !== run.recordAt || clearAhead) {
      const steps = clearAhead ? run.steps.map(one => ({ ...one, ahead: undefined })) : run.steps;
      const direction = turnBack ? { direction: "back" as const, directionAt: new Date().toISOString(), reason: OPERATOR_GO_BACK_REASON } : {};
      if (!await saveIfStillThere({ ...run, ...direction, steps, ...(checked.recordAt === undefined ? {} : { recordAt: checked.recordAt }) })) return "again";
    }
  }
  return continueProgramRun({ ...options, run: ROLE_MOVE_RUN, steps: roleMoveSteps(parts, control), report: parts.report,
    turnBack: async (run, saveDirection) => {
      const saveUnlessStopped = async (decision: RoleMoveDecision | undefined) => {
        if (decision === "go-back") return false;
        await saveDirection();
        return true;
      };
      const saved = control?.withDecision === undefined ? await saveUnlessStopped(await control?.decision())
        : await control.withDecision(saveUnlessStopped);
      if (saved) return;
      await checkJournal({ ...run, direction: "back" }, parts, true);
      await saveDirection(OPERATOR_GO_BACK_REASON);
    },
  });
}

const journalStepState = (run: ProgramRun, step: string) => run.steps.find(({ name }) => name === step)?.state;

function checkHostProgress(run: ProgramRun, host: RecordCopy, reference: MoveReference, own: HostRecordEntry | undefined, operatorBack: boolean): boolean {
  const isPastStarted = own?.outcome === "started" || own?.outcome === "done";
  if (own === undefined) {
    if (journalStepState(run, "open") === "finished") throw new Error(`The host's record has no entry for ${nameOf(reference)}.`);
    return false;
  }
  const reason = `The host's record says ${own.outcome}, but this journal hasn't come that far.`;
  if (roleMoveStarted(run) && !isPastStarted) throw new Error(`The journal says ${nameOf(reference)} started, but the host record says ${own.outcome}. Check the host record before continuing.`);
  if (isPastStarted && (journalStepState(run, "started") === "waiting" || (operatorBack && run.direction === "back"))) {
    throw new MachineAhead(reason, { machine: host.machine, role: own.role, number: own.number, runsOn: own.machine });
  }
  if (own.outcome === "went-back" ? run.direction === "forward" : journalStepState(run, own.outcome) === "waiting") throw new Error(reason);
  return isPastStarted;
}

async function checkJournal(run: ProgramRun, parts: RoleMoveParts, operatorBack: boolean): Promise<{ wereAsked: boolean; recordAt: string | undefined }> {
  const { copies, reference } = parts;
  const { host } = copies;
  const entries = await ask(host, host.read);
  const newest = entries.findLast(({ role }) => role === reference.role);
  if (newest !== undefined && newest.number > reference.number) throw new Error(`The host's record has a newer ${reference.role} entry (number ${String(newest.number)}).`);
  const own = findMove(entries, reference);
  const isPastStarted = checkHostProgress(run, host, reference, own, operatorBack);
  const recordAt = own === undefined ? run.recordAt : await checkedRecordAt(run, own, parts.entry);
  const strictBack = run.direction === "back" && operatorBack;
  // A strict rollback checks the peers whenever it could restart the old side, even before open.
  if (!canStillStartASide(run) || (!strictBack && journalStepState(run, "open") === "waiting")) return { wereAsked: false, recordAt };
  const staysOff = run.direction === "back" && !strictBack ? copies.new : isPastStarted ? copies.old : undefined;
  // One that is known to be ahead may run by now, so its silence is no yes.
  const isKnownAhead = run.steps.some(({ ahead }) => ahead !== undefined && ahead.machine === staysOff?.machine);
  // A gateway rollback can reach the destination before the host.
  const closingBack = run.direction === "back" && (strictBack || reference.role === "gateways");
  const target = closingBack && own?.outcome === "open" ? entries.map((entry) => entry === own ? withOutcome(entry, "went-back") : entry) : entries;
  await askAll(parts, target, isKnownAhead ? undefined : staysOff);
  return { wereAsked: true, recordAt };
}

async function checkedRecordAt(run: ProgramRun, own: HostRecordEntry, entry: RoleMoveParts["entry"]): Promise<string | undefined> {
  if (run.recordAt === undefined && run.steps.some(step => step.name === "open" && step.state === "waiting")) return undefined;
  if (!journalMatchesMove(run, own) || (run.recordAt === undefined && !isSameMove(own, await entry()))) {
    throw new Error("The journal belongs to another recorded yes.");
  }
  return own.at;
}
