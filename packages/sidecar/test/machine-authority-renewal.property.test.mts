/**
 * Without unresolved writes or takeovers, only transfer and expiry raise the fence.
 *
 * The oracle is a model written from that law alone: it knows who holds each session and when each
 * hold lapses, and counts. It never reads the authority or the lease store to decide a count. The
 * lease store runs for real on a clock the test steps, so expiries come from its own timers.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry, type LeaseKey } from "../src/lease/index.ts";

const NODE_ID = "node-renewal-law";
const TTL_MS = 1_000;
const OWNERS = ["owner-a", "owner-b"] as const;
const SESSIONS = ["session-a", "session-b"] as const;

type Owner = (typeof OWNERS)[number];
type Session = (typeof SESSIONS)[number];

type Step =
  | Readonly<{ kind: "claim"; owner: Owner; session: Session }>
  | Readonly<{ kind: "release"; owner: Owner; session: Session }>
  | Readonly<{ kind: "transfer"; owner: Owner; from: Session; to: Session }>
  | Readonly<{ kind: "disconnect"; owner: Owner }>
  | Readonly<{ kind: "advance"; milliseconds: number }>;

/** Timers that fire only when the test moves the clock past them, in the order they fall due. */
class SteppedClock {
  public now = 0;
  private nextTimerId = 0;
  private readonly timers = new Map<number, Readonly<{ dueAt: number; callback: () => void }>>();

  public schedule = (delayMs: number, callback: () => void): (() => void) => {
    const timerId = this.nextTimerId;
    this.nextTimerId += 1;
    this.timers.set(timerId, { dueAt: this.now + delayMs, callback });
    return () => {
      this.timers.delete(timerId);
    };
  };

  public advance(milliseconds: number): void {
    const target = this.now + milliseconds;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort(([leftId, left], [rightId, right]) => left.dueAt - right.dueAt || leftId - rightId)[0];
      if (due === undefined) {
        break;
      }
      const [timerId, timer] = due;
      this.timers.delete(timerId);
      this.now = timer.dueAt;
      timer.callback();
    }
    this.now = target;
  }
}

type ModelHold = { owner: Owner; lapsesAt: number };

/** Who holds each session, as the law sees it, and how many raises the law allows so far. */
class LawModel {
  public raises = 0;
  public now = 0;
  private readonly holds = new Map<Session, ModelHold>();

  public claim(owner: Owner, session: Session): boolean {
    const hold = this.holds.get(session);
    if (hold === undefined) {
      this.holds.set(session, { owner, lapsesAt: this.now + TTL_MS });
      return false;
    }
    if (hold.owner !== owner) return false;
    hold.lapsesAt = this.now + TTL_MS;
    return true;
  }

  public release(owner: Owner, session: Session): void {
    if (this.holds.get(session)?.owner !== owner) {
      return;
    }
    this.holds.delete(session);
  }

  /** The source always changes hands; the destination is taken only if free or already the mover's. */
  public transfer(owner: Owner, from: Session, to: Session): void {
    if (this.holds.get(from)?.owner !== owner) {
      return;
    }
    this.holds.delete(from);
    const destination = this.holds.get(to);
    if (destination === undefined || destination.owner === owner) {
      this.holds.set(to, { owner, lapsesAt: this.now + TTL_MS });
    }
    this.raises += 1;
  }

  public disconnect(owner: Owner): void {
    for (const [session, hold] of [...this.holds]) {
      if (hold.owner === owner) this.holds.delete(session);
    }
  }

  public advance(milliseconds: number): void {
    this.now += milliseconds;
    for (const [session, hold] of [...this.holds]) {
      if (hold.lapsesAt <= this.now) {
        this.holds.delete(session);
        this.raises += 1;
      }
    }
  }
}

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("claim" as const), owner: fc.constantFrom(...OWNERS), session: fc.constantFrom(...SESSIONS) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("release" as const), owner: fc.constantFrom(...OWNERS), session: fc.constantFrom(...SESSIONS) }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("transfer" as const), owner: fc.constantFrom(...OWNERS), from: fc.constantFrom(...SESSIONS) })
      .map((step) => ({ ...step, to: step.from === "session-a" ? "session-b" as const : "session-a" as const })),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("disconnect" as const), owner: fc.constantFrom(...OWNERS) }) },
  // Most steps land inside a hold's lifetime, so renewals are common; some cross it, so holds lapse.
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("advance" as const), milliseconds: fc.integer({ min: 1, max: 1_500 }) }) },
);

type TraceTally = Readonly<{ observed: number; expected: number; renewals: number; changes: number }>;

function runTrace(steps: readonly Step[]): TraceTally {
  const clock = new SteppedClock();
  const leases = new LeaseRegistry({
    ttlMs: TTL_MS,
    clock: () => clock.now,
    schedule: clock.schedule,
    onListenerError: (error) => {
      throw error;
    },
  });
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  authority.observeLeases(leases);
  const model = new LawModel();
  const startingFence = authority.inspect(NODE_ID).fence;
  // The driver's own note of the epoch each session was last granted at, which a release or transfer
  // must present. It feeds the lease store's inputs, never the model's count.
  const lastEpoch = new Map<Session, number>();
  let renewals = 0;
  const key = (session: Session): LeaseKey => ({ nodeId: NODE_ID, sessionId: session });

  steps.forEach((step, index) => {
    const requestId = `step-${String(index)}`;
    switch (step.kind) {
      case "claim": {
        const renewed = model.claim(step.owner, step.session);
        const reply = leases.claim(key(step.session), step.owner, requestId);
        if (reply.type === "lease.granted") {
          renewals += Number(renewed);
          lastEpoch.set(step.session, reply.epoch);
        }
        return;
      }
      case "release":
        model.release(step.owner, step.session);
        leases.release(key(step.session), step.owner, lastEpoch.get(step.session) ?? 0, requestId);
        return;
      case "transfer": {
        model.transfer(step.owner, step.from, step.to);
        const moved = leases.transfer(key(step.from), key(step.to), step.owner, lastEpoch.get(step.from) ?? 0);
        if (moved.outcome !== "source-not-held") {
          lastEpoch.set(step.to, moved.epoch);
        }
        return;
      }
      case "disconnect":
        model.disconnect(step.owner);
        leases.disconnect(step.owner);
        return;
      case "advance":
        model.advance(step.milliseconds);
        clock.advance(step.milliseconds);
        return;
    }
  });
  return {
    observed: authority.inspect(NODE_ID).fence - startingFence,
    expected: model.raises,
    renewals,
    changes: model.raises,
  };
}

void test("without writes in flight, generated releases and renewals keep the fence while transfers and expiries raise it", () => {
  let renewalsSeen = 0;
  let changesSeen = 0;
  fc.assert(
    fc.property(fc.array(stepArbitrary, { minLength: 1, maxLength: 40 }), (steps) => {
      const tally = runTrace(steps);
      renewalsSeen += tally.renewals;
      changesSeen += tally.changes;
      assert.equal(tally.observed, tally.expected, `fence rose ${String(tally.observed)} times, the law allows ${String(tally.expected)}`);
    }),
    { numRuns: 300 },
  );
  // A sample with no renewals, or no raises, would satisfy the law by never testing one side of it.
  assert.equal(renewalsSeen > 0, true, "the sample renewed at least one hold");
  assert.equal(changesSeen > 0, true, "the sample transferred or expired at least one holder");
});
