import type { RetryClock } from "@cairn/contract/connect-retry";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { MOVE_PLAN_VALID_MILLISECONDS, MOVE_PROGRAM_SEEN_EVERY_MILLISECONDS, movePlanDigest, hasTriedCodexImage, readHostGatewaySteps, readHostMove, readMoveYes, readSavedMoveView, removeHostMove, removeMoveView, removeMoveYes, saveMoveView, writeHostMove, type MoveYes } from "@cairn/contract/host-move";
import type { MovePlan } from "@cairn/contract/host-move-view";
import { isSameMove, readMoveRefusal, readRecordEntries } from "@cairn/contract/host-record";
import { readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { askReceiverKey } from "./move-record-remote.ts";
import type { MoveEntry, MovePreparationStep } from "./move-record.ts";
import { readReportedMachines } from "./reported-machines.ts";

/** A new plan is made this long before the shown one is over, so there is always one on the screen that counts. */
const RENEW_BEFORE_MILLISECONDS = 60_000;
const LOOK_EVERY_MILLISECONDS = 1_000;

export type ShownPlan<Plan> = Readonly<{
  plan: Plan;
  /** When the plan was last checked and still held. A yes counts only while this is recent. */
  seenAt: string;
  lastRefusal?: string | undefined;
  /** Why the last check failed. The plan then takes no yes, and the screen shows the reason. */
  checkFailed?: Readonly<{ reason: string; at: string }> | undefined;
}>;

/** Where the plan and the yes are kept, and how a plan is made. The kind of move decides what stands in a plan. */
export type YesPort<Plan extends Readonly<{ madeAt: string }>, Yes extends Readonly<{ digest: string; at: string }>> = Readonly<{
  /** The plan as things are now, made at the given time. A throw says why the role may not move, or why there is no plan. */
  draft(madeAt: string): Promise<Plan>;
  /** The shown plan with only what a yes isn't bound to brought up to date, or undefined when anything else changed. */
  keep(shown: Plan, current: Plan): Plan | undefined;
  digest(plan: Plan): string;
  readShown(): Promise<ShownPlan<Plan> | undefined>;
  saveShown(shown: ShownPlan<Plan>): Promise<void>;
  readYes(): Promise<Yes | undefined>;
  removeYes(): Promise<unknown>;
  removeViewOnRefusal?(): Promise<unknown>;
  saveAcceptedView?(plan: Plan, yes: Yes): Promise<void>;
  needsAcceptedView?(plan: Plan): boolean;
  removeShown(): Promise<unknown>;
}>;

export type YesClock = Readonly<{ now(): number; wait(milliseconds: number): Promise<void> }>;

const systemClock: YesClock = { now: () => Date.now(), wait: (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }) };
const PLAN_CHANGED = "The plan changed.";
const YES_TOO_OLD = "The yes is more than 10 minutes old.";
/** A time ahead of this clock counts as over too: the clock was set back, so its age is unknown. */
const isOlder = (time: string, limit: number, now: number) => { const age = now - Date.parse(time); return !(age >= 0 && age <= limit); };
const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The step that shows the plan and waits for the operator's yes. It writes no record: that is the next step's work. */
export function waitForYesStep<Plan extends Readonly<{ madeAt: string }>, Yes extends Readonly<{ digest: string; at: string }>>(
  port: YesPort<Plan, Yes>, report: (line: string) => void, clock: YesClock = systemClock): MovePreparationStep {
  let isGiven = false;
  const at = () => new Date(clock.now()).toISOString();
  const isOver = (time: string, limit = MOVE_PLAN_VALID_MILLISECONDS) => isOlder(time, limit, clock.now());

  /** The one place that asks whether the role may move: for a plan, while waiting, and once more after the yes. */
  const check = (): Promise<Plan> => port.draft(at());
  const clearView = async (): Promise<void> => {
    try { await port.removeViewOnRefusal?.(); } catch (error) { report(`can't remove move view: ${text(error)}`); }
  };

  /** The plan to show after a check: the shown one while it holds, else the new one. */
  function afterCheck(shown: ShownPlan<Plan>, current: Plan): ShownPlan<Plan> {
    const kept = isOver(shown.plan.madeAt, MOVE_PLAN_VALID_MILLISECONDS - RENEW_BEFORE_MILLISECONDS) ? undefined : port.keep(shown.plan, current);
    if (kept === undefined) return { plan: current, seenAt: at() };
    // The page looks every few seconds, so a refusal stays until a new plan is made or the next yes is judged.
    return { plan: kept, seenAt: at(), ...shown.lastRefusal === undefined ? {} : { lastRefusal: shown.lastRefusal } };
  }

  /** Undefined when the yes holds, else the plan to show next with the reason. */
  async function judge(shown: ShownPlan<Plan>, yes: Yes): Promise<ShownPlan<Plan> | undefined> {
    let current: Plan;
    try { current = await check(); } catch (error) {
      report(`yes refused: ${text(error)}`);
      // Not seen again: without a check that worked, this plan must not take a yes.
      return { plan: { ...shown.plan, madeAt: at() }, seenAt: shown.seenAt, lastRefusal: text(error), checkFailed: { reason: text(error), at: at() } };
    }
    const isBound = yes.digest === port.digest(shown.plan) && port.keep(shown.plan, current) !== undefined;
    if (isBound && !isOver(yes.at)) return undefined;
    const lastRefusal = isBound ? YES_TOO_OLD : PLAN_CHANGED;
    report(`yes refused: ${lastRefusal}`);
    return { plan: current, seenAt: at(), lastRefusal };
  }

  return {
    name: "wait-for-yes",
    isDone: () => Promise.resolve(isGiven),
    async run(checkGoingBack) {
      let shown = await port.readShown() ?? { plan: await check(), seenAt: at() };
      await port.saveShown(shown);
      await clearView();
      for (let checkedAt: number | undefined; ;) {
        await checkGoingBack?.();
        const yes = await port.readYes();
        if (yes !== undefined) {
          const refused = await judge(shown, yes);
          await checkGoingBack?.();
          if (refused === undefined) {
            try { await port.saveAcceptedView?.(shown.plan, yes); } catch (error) {
              if (port.needsAcceptedView?.(shown.plan)) throw error;
              report(`can't save move view: ${text(error)}`);
            }
            isGiven = true;
            return;
          }
          shown = refused;
          await port.saveShown(shown);
          await clearView();
          await port.removeYes();
        } else if (checkedAt === undefined || clock.now() - checkedAt >= MOVE_PROGRAM_SEEN_EVERY_MILLISECONDS) {
          checkedAt = clock.now();
          try { shown = afterCheck(shown, await check()); } catch (error) {
            report(`plan not checked: ${text(error)}`);
            shown = { ...shown, checkFailed: { reason: text(error), at: at() } };
          }
          await port.saveShown(shown);
        }
        await clock.wait(LOOK_EVERY_MILLISECONDS);
      }
    },
    async undo() {
      await port.removeYes();
      await port.removeShown();
    },
  };
}

/** The machines that haven't reported since the host's start, in the order of their names. Throws why the role may not move to `to` now. */
async function askMachines({ role, to }: Pick<MovePlan, "role" | "to">, statePath: string, environment: ConfigEnvironment): Promise<MovePlan["notReported"]> {
  const reading = await readReportedMachines(statePath);
  if (reading.kind === "unreadable") throw new Error(reading.reason);
  const target = reading.machines.find(({ nodeId }) => nodeId === to.nodeId);
  if (target === undefined) throw new Error(`${to.name} isn't one of this host's machines. Add it first.`);
  if (!target.hasReported) throw new Error(`${to.name} hasn't reported since Cairn started on the host. Check its connection.`);
  // Asked last: a number that a machine reports in between must still count.
  const refusal = await readMoveRefusal(role, statePath, environment);
  if (refusal !== undefined) throw new Error(refusal);
  return reading.machines.filter(({ hasReported }) => !hasReported).map(({ nodeId, name = nodeId }) => ({ nodeId, name }))
    .sort((one, other) => one.name === other.name ? one.nodeId.localeCompare(other.nodeId) : one.name < other.name ? -1 : 1);
}

/**
 * The plan and the yes in the host's files, where the web app shows the one and saves the other. `statePath` is the fleet
 * state file, whose place the Cairn config can set.
 */
export function hostYesPort({ statePath, draft, environment, clock }: Readonly<{ statePath: string; environment: ConfigEnvironment;
  draft(madeAt: string): Promise<Omit<MovePlan, "notReported">>; clock?: RetryClock }>): YesPort<MovePlan, MoveYes> {
  return {
    async draft(madeAt) {
      let plan = await draft(madeAt);
      if (plan.role === "gateways") {
        const run = await readProgramRun(ROLE_MOVE_RUN, environment);
        if (run.kind === "run" && run.run.end === null) {
          const prepared = (await readHostGatewaySteps(environment))?.steps.findLast(({ machine, request }) =>
            machine === plan.from.nodeId && request.step === "prepare-source" && request.runStartedAt === run.run.startedAt
            && `gateways-${request.number}` === run.run.id && request.old === plan.from.nodeId && request.destination === plan.to.nodeId);
          const facts = prepared?.finished?.prepareFacts?.facts;
          if (prepared?.action === "dispatch" && facts?.step === "prepare-source") {
            const id = facts.containers.find(container => container.kind === "codex")?.customImageId;
            plan = { ...plan, customCodexImage: id };
          }
        }
      }
      return { ...plan, notReported: await askMachines(plan, statePath, environment) };
    },
    keep(shown, current) {
      const { madeAt, copyCheckedAt, away: { measuredAt } } = shown;
      const kept = { ...current, madeAt, copyCheckedAt, away: { ...current.away, measuredAt } };
      return movePlanDigest(kept) === movePlanDigest(shown) ? kept : undefined;
    },
    digest: movePlanDigest,
    readShown: () => readHostMove(environment),
    saveShown: (shown) => writeHostMove(shown, environment),
    readYes: () => readMoveYes(environment),
    removeYes: () => removeMoveYes(environment),
    async removeViewOnRefusal() {
      const [saved, journal] = await Promise.all([readSavedMoveView(environment), readProgramRun(ROLE_MOVE_RUN, environment)]);
      if (saved !== undefined && journal.kind === "run" && saved.runId === journal.run.id) await removeMoveView(environment);
    },
    needsAcceptedView: plan => plan.role === "gateways" && plan.customCodexImage !== undefined,
    async saveAcceptedView(plan, yes) {
      const journal = await readProgramRun(ROLE_MOVE_RUN, environment);
      if (journal.kind !== "run" || journal.run.end !== null || !journal.run.id.startsWith(`${plan.role}-`)) throw new Error("The move journal cannot identify this yes.");
      const imageReceiverKey = plan.role === "gateways" && plan.customCodexImage !== undefined
        ? await askReceiverKey(plan.to.nodeId, environment, clock) : undefined;
      await saveMoveView({ plan, at: yes.at, runId: journal.run.id, accepted: true, imageReceiverKey }, environment);
    },
    removeShown: () => removeHostMove(environment),
  };
}

/**
 * The entry of the move that was agreed to. Both files stay until the move is over, so it is the same after a break. Until
 * the host's record has it, a break may have lasted for hours, so the yes has to hold once more.
 */
export async function agreedEntry(number: number, { statePath, environment, now = Date.now }: Readonly<{ statePath: string; environment: ConfigEnvironment; now?: () => number }>): Promise<MoveEntry> {
  const [shown, yes] = await Promise.all([readHostMove(environment), readMoveYes(environment)]);
  if (shown === undefined || yes?.digest !== movePlanDigest(shown.plan)) throw new Error("There is no yes for this plan.");
  const { role, from, to } = shown.plan;
  const entry: MoveEntry = { role, number, machine: to.nodeId, previousMachine: from.nodeId, at: yes.at, by: yes.by, how: yes.how };
  if ((await readRecordEntries(environment)).some((recorded) => isSameMove(recorded, entry))) return entry;
  if (isOlder(yes.at, MOVE_PLAN_VALID_MILLISECONDS, now())) throw new Error(YES_TOO_OLD);
  if (role === "gateways" && shown.plan.customCodexImage !== undefined) {
    const [view, run] = await Promise.all([readSavedMoveView(environment), readProgramRun(ROLE_MOVE_RUN, environment)]);
    if (view?.accepted !== true || view.at !== yes.at || movePlanDigest(view.plan) !== yes.digest
      || run.kind !== "run" || run.run.end !== null || run.run.id !== `gateways-${number}` || view.runId !== run.run.id
      || !await hasTriedCodexImage(environment, run.run.startedAt, number, view)) {
      throw new Error("codex-lb's approved image has not passed its trial. Nothing was stopped.");
    }
  }
  // By node id: two machines can carry the same name.
  const listed = new Set(shown.plan.notReported.map(({ nodeId }) => nodeId));
  const unseen = (await askMachines(shown.plan, statePath, environment)).filter(({ nodeId }) => !listed.has(nodeId));
  if (unseen.length > 0) throw new Error(`Not heard from since the yes: ${unseen.map(({ name }) => name).join(", ")}.`);
  return entry;
}
