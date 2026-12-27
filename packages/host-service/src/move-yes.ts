import type { ProgramStep } from "./program-run.ts";

/** A plan and a yes hold this long, by the host's clock. */
const VALID_MILLISECONDS = 10 * 60_000;
/** A new plan is made this long before the shown one is over, so there is always one on the screen that counts. */
const RENEW_BEFORE_MILLISECONDS = 60_000;
const CHECK_EVERY_MILLISECONDS = 10_000;
const LOOK_EVERY_MILLISECONDS = 1_000;

export type ShownPlan<Plan> = Readonly<{
  plan: Plan;
  /** When the plan was last checked and still held. A yes counts only while this is recent. */
  seenAt: string;
  lastRefusal?: string;
}>;

/** Where the plan and the yes are kept, and how a plan is made. The kind of move decides what stands in a plan. */
export type YesPort<Plan extends Readonly<{ madeAt: string }>, Yes extends Readonly<{ digest: string; at: string }>> = Readonly<{
  /** Why this role may not move now, or undefined. */
  refusal(): Promise<string | undefined>;
  /** The plan as things are now, made at the given time. A throw says why there is none. */
  draft(madeAt: string): Promise<Plan>;
  /** The shown plan with only what a yes isn't bound to brought up to date, or undefined when anything else changed. */
  keep(shown: Plan, current: Plan): Plan | undefined;
  digest(plan: Plan): string;
  readShown(): Promise<ShownPlan<Plan> | undefined>;
  saveShown(shown: ShownPlan<Plan>): Promise<void>;
  readYes(): Promise<Yes | undefined>;
  removeYes(): Promise<void>;
  removeShown(): Promise<void>;
}>;

export type YesClock = Readonly<{ now(): number; wait(milliseconds: number): Promise<void> }>;

const systemClock: YesClock = { now: () => Date.now(), wait: (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }) };
const PLAN_CHANGED = "The plan changed.";
const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The step that shows the plan and waits for the operator's yes. It writes no record: that is the next step's work. */
export function waitForYesStep<Plan extends Readonly<{ madeAt: string }>, Yes extends Readonly<{ digest: string; at: string }>>(
  port: YesPort<Plan, Yes>, report: (line: string) => void, clock: YesClock = systemClock): ProgramStep {
  let isGiven = false;
  const at = () => new Date(clock.now()).toISOString();
  /** A time ahead of this clock counts as over too: the clock was set back, so its age is unknown. */
  const isOver = (time: string, limit = VALID_MILLISECONDS) => { const age = clock.now() - Date.parse(time); return !(age >= 0 && age <= limit); };

  /** The one place that asks whether the role may move: for a plan, while waiting, and once more after the yes. */
  async function check(): Promise<Plan> {
    const refusal = await port.refusal();
    if (refusal !== undefined) throw new Error(refusal);
    return port.draft(at());
  }

  /** The plan to show after a check: the shown one while it holds, else the new one. */
  function afterCheck(shown: ShownPlan<Plan>, current: Plan): ShownPlan<Plan> {
    const kept = isOver(shown.plan.madeAt, VALID_MILLISECONDS - RENEW_BEFORE_MILLISECONDS) ? undefined : port.keep(shown.plan, current);
    return kept === undefined ? { plan: current, seenAt: at() } : { ...shown, plan: kept, seenAt: at() };
  }

  /** Undefined when the yes holds, else the plan to show next with the reason. */
  async function judge(shown: ShownPlan<Plan>, yes: Yes): Promise<ShownPlan<Plan> | undefined> {
    let current: Plan;
    try { current = await check(); } catch (error) {
      report(`yes refused: ${text(error)}`);
      // Not seen again: without a check that worked, this plan must not take a yes.
      return { plan: { ...shown.plan, madeAt: at() }, seenAt: shown.seenAt, lastRefusal: text(error) };
    }
    const isBound = yes.digest === port.digest(shown.plan) && port.keep(shown.plan, current) !== undefined;
    if (isBound && !isOver(yes.at)) return undefined;
    const lastRefusal = isBound ? "The yes is more than 10 minutes old." : PLAN_CHANGED;
    report(`yes refused: ${lastRefusal}`);
    return { plan: current, seenAt: at(), lastRefusal };
  }

  return {
    name: "wait-for-yes",
    isDone: () => Promise.resolve(isGiven),
    async run() {
      let shown = await port.readShown() ?? { plan: await check(), seenAt: at() };
      await port.saveShown(shown);
      for (let checkedAt: number | undefined; ;) {
        const yes = await port.readYes();
        if (yes !== undefined) {
          const refused = await judge(shown, yes);
          if (refused === undefined) { isGiven = true; return; }
          shown = refused;
          await port.saveShown(shown);
          await port.removeYes();
        } else if (checkedAt === undefined || clock.now() - checkedAt >= CHECK_EVERY_MILLISECONDS) {
          checkedAt = clock.now();
          try {
            shown = afterCheck(shown, await check());
            await port.saveShown(shown);
          } catch (error) { report(`plan not checked: ${text(error)}`); }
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
