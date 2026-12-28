/**
 * CAI-2205: the browser keeps its hold alive by re-claiming it, which the lease store answers with
 * `granted` at the unchanged epoch. A clean release and the next fresh grant reuse the same fence.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Deadline } from "@cairn/herdr-client";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  ACTION_AUTHORITY_TABLE, MachineAuthorityRegistry, type AuthorityCaller, type AuthorityDispatcherPort, type LeaseTransition,
} from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseKey } from "../src/lease/index.ts";

const NODE_ID = "node-renewal";
const OCCURRENCE = occurrenceLeaseKey(NODE_ID, "pane").sessionId;
const SESSION: LeaseKey = { nodeId: NODE_ID, sessionId: "session-renewal" };

type RenewalWorld = Readonly<{
  authority: MachineAuthorityRegistry;
  leases: LeaseRegistry;
  leg: { nodeId: string; credentialGeneration: number };
  sentFences: number[];
}>;

function renewalWorld(): RenewalWorld {
  const sentFences: number[] = [];
  const authority = new MachineAuthorityRegistry({
    sendOnControlLeg: (_nodeId, frame) => {
      sentFences.push(frame.fence);
      return true;
    },
  });
  const leases = new LeaseRegistry({
    ttlMs: 60_000,
    schedule: () => () => undefined,
    onListenerError: () => undefined,
  });
  const leg = { nodeId: NODE_ID, credentialGeneration: 1 };
  authority.observeLeases(leases);
  authority.controlAdmitted(NODE_ID, leg);
  const acknowledgeCurrentFence = (): void => {
    const verdict = authority.fenceAcknowledged(NODE_ID, leg, {
      type: "connector.fence.ack",
      fence: authority.inspect(NODE_ID).fence,
      legId: "renewal-leg",
      daemonGeneration: 1,
    });
    assert.equal(verdict.accepted, true);
  };
  acknowledgeCurrentFence();
  sentFences.length = 0;
  return { authority, leases, leg, sentFences };
}

function grantedEpoch(leases: LeaseRegistry, ownerId: string, requestId: string): number {
  const reply = leases.claim(SESSION, ownerId, requestId);
  assert.equal(reply.type, "lease.granted", `${requestId} was granted`);
  return reply.type === "lease.granted" ? reply.epoch : Number.NaN;
}

void test("fresh grants and clean releases keep the acknowledged fence", () => {
  const world = renewalWorld();
  const fenceBefore = world.authority.inspect(NODE_ID).fence;

  const epochA = grantedEpoch(world.leases, "owner-a", "claim-a");
  assert.equal(world.leases.release(SESSION, "owner-a", epochA, "release-a").type, "lease.released");
  const epochB = grantedEpoch(world.leases, "owner-b", "claim-b");
  assert.equal(world.leases.release(SESSION, "owner-b", epochB, "release-b").type, "lease.released");
  const reclaimedEpoch = grantedEpoch(world.leases, "owner-b", "reclaim-b");

  assert.equal(reclaimedEpoch > epochB, true, "the holder's own claim after a release is a new epoch");
  assert.deepEqual(world.sentFences, []);
  assert.equal(world.authority.inspect(NODE_ID).fence, fenceBefore);
});

void test("an unheld view write raises only on a grant of a key it checked", async () => {
  const { authority, leases, leg, sentFences } = renewalWorld();
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, _frame, beforeSend) => {
      const reason = beforeSend?.();
      return reason === undefined ? { sent: true } : { sent: false, reason };
    },
    initialTransitAllowanceMs: 0,
    maxPendingActions: 4,
    now: () => 0,
    schedule: () => ({ cancel: () => undefined }),
  });
  authority.bindDispatcher(dispatcher);
  dispatcher.controlAdmitted(leg, ["pane.resize"]);
  const epoch = grantedEpoch(leases, "owner-a", "claim-a");
  const fence = authority.announcedFence(NODE_ID);
  const unheldSession = { nodeId: NODE_ID, sessionId: "unheld-session" };
  const resize = authority.dispatch(
    NODE_ID,
    { sessionKey: unheldSession, ownerId: "owner-resize", epoch: 0 },
    "pane.resize",
    { paneId: "pane-resize", rows: 24, columns: 80 },
    { deadline: Deadline.after(1_000, () => 0), mutation: true, holderKeys: [unheldSession.sessionId] },
  );
  assert.equal(resize.kind, "dispatched");
  const [write] = dispatcher.unresolvedMutations(NODE_ID);
  assert.ok(write);
  dispatcher.replyReceived(leg, {
    type: "connector.action.reply", requestId: write.requestId, action: "pane.resize", outcome: "unknown",
  });
  assert.equal((await resize.settled).settlement.outcome, "unknown");
  assert.equal(grantedEpoch(leases, "owner-a", "renew-a"), epoch);
  assert.deepEqual(sentFences, []);

  assert.equal(leases.release(SESSION, "owner-a", epoch, "release-a").type, "lease.released");
  assert.deepEqual(sentFences, []);
  assert.deepEqual(dispatcher.unresolvedMutations(NODE_ID), [write]);

  grantedEpoch(leases, "owner-b", "claim-b");
  assert.deepEqual(sentFences, [], "a grant of another key leaves the write alone");
  assert.equal(leases.claim(unheldSession, "owner-b", "claim-unheld").type, "lease.granted");
  assert.deepEqual(sentFences, [fence + 1]);
});

type Unresolved = ReturnType<AuthorityDispatcherPort["unresolvedMutations"]>[number];

/** A registry whose writes stay unresolved, or are refused by the fence, and whose lease events the case states. */
function writeWorld(refusal?: "stale-fence") {
  const writes: Unresolved[] = [];
  const lines: string[] = [];
  const listeners: Array<(event: LeaseTransition) => void> = [];
  let requests = 0;
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, _payload, options) => {
      const requestId = `request-${++requests}`;
      const common = { requestId, action, cause: "reply" };
      if (action === "workspace.create") {
        return Promise.resolve({ ...common, outcome: "ok", result: { workspaceId: "workspace", terminalId: "terminal", paneId: "pane" } }) as never;
      }
      writes.push({ requestId, action, fence: options.fence,
        ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }) });
      return Promise.resolve(refusal === undefined ? { ...common, outcome: "unknown" }
        : { ...common, outcome: "refused", reason: { code: refusal } }) as never;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => writes,
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true, onDiagnostic: line => lines.push(line) });
  authority.observeLeases({ onLeaseEvent: (listener) => { listeners.push(listener); return () => undefined; } });
  const leg = {};
  authority.controlAdmitted(NODE_ID, leg);
  const acknowledge = (): void => {
    authority.fenceAcknowledged(NODE_ID, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE_ID).fence, legId: "leg", daemonGeneration: 1 });
  };
  acknowledge();
  const emit = (event: LeaseTransition): void => { for (const listener of listeners) listener(event); };
  const key = (sessionId: string) => ({ nodeId: NODE_ID, sessionId });
  const grant = (sessionId: string, ownerId: string, epoch: number): void => emit({ key: key(sessionId), kind: "granted", ownerId, epoch });
  const release = (sessionId: string, ownerId: string, epoch: number, reason: "released" | "expired" = "released"): void =>
    emit({ key: key(sessionId), kind: "released", ownerId, epoch, reason });
  const raisedBy = (act: () => void): boolean => {
    const before = authority.inspect(NODE_ID).fence;
    act();
    return authority.inspect(NODE_ID).fence !== before;
  };
  const send = (caller: AuthorityCaller, action: keyof typeof ACTION_AUTHORITY_TABLE,
    options: Partial<Parameters<MachineAuthorityRegistry["dispatch"]>[4]> = {}) => {
    const outcome = authority.dispatch(NODE_ID, caller, action, { paneId: "pane" },
      { deadline: Deadline.after(1_000, () => 0), mutation: true, ...options });
    assert.equal(outcome.kind, "dispatched", `${action} went out`);
    return outcome;
  };
  const caller = (sessionId: string, ownerId = "writer", epoch = 1): AuthorityCaller => ({ sessionKey: key(sessionId), ownerId, epoch });
  return { authority, acknowledge, emit, key, grant, release, raisedBy, send, caller, lines, writes };
}

// Which keys an action records: the caller's, the ones it checked, or none.
const RECORDS = {
  "bulk-move.hold": "none", "agent.start.attempt": "none", "lane.copy": "none", "workspace.create": "none", "agent.start": "none",
  "pane.input": "caller", "agent.prompt": "caller", "pane.keys": "caller", "pane.close": "close", "pane.resize": "view",
  "agent.forget": "none", "agent.switch": "none", "review-round.write": "none", "corpus.write": "none", "corpus.approval.save": "none",
  "corpus.promote": "none", "corpus.discard": "none", "terminal.open": "none", "terminal.close": "none", "terminal.run": "none",
  "agent.rename": "caller", "agent.parent.set": "caller", "agent.ticket.set": "none",
} as const;

const EVENTS = ["granted", "released", "expired", "mismatched", "moved away", "moved onto"] as const;
type LeaseEventCase = (typeof EVENTS)[number];

// Whether the event raises, in the order of EVENTS.
const ALWAYS = [true, true, true, true, true, true];
const NEVER = [false, false, false, false, false, false];
const OWN_CLOSE = [true, false, false, true, true, true];
const UNHELD_CLOSE = [true, false, false, false, true, true];

type ActionName = keyof typeof RECORDS;
type KeyCase = "own" | "other" | "unknown";

/** Sends one write of the action with the key case's record, then reports whether the event raised the fence. */
async function raisedAfterWrite(action: ActionName, which: KeyCase, event: LeaseEventCase): Promise<boolean> {
  const records: string = RECORDS[action];
  const world = writeWorld();
  const unheldClose = records === "close" && which === "unknown";
  const written = which === "unknown" && records !== "close" ? "" : "written";
  const changed = which === "own" ? written : "changed";
  if (changed !== written) world.grant(changed, "other", 1);
  const holder = changed === written ? "writer" : "other";
  if (!unheldClose) world.grant(written, "writer", 1);
  world.acknowledge();
  if (unheldClose) {
    const created = world.send(world.caller(written), "workspace.create");
    if (created.kind === "dispatched") await created.settled;
  }
  world.send(world.caller(written), action, {
    ...(records === "view" ? { holderKeys: [written] } : {}),
    ...(unheldClose ? { holderKeys: [] } : {}),
    ...(action.startsWith("terminal.") ? { operatorGrant: () => true } : {}),
  });
  const acts: Readonly<Record<LeaseEventCase, () => void>> = {
    granted: () => world.grant(changed, "taker", 2),
    released: () => world.release(changed, holder, 1),
    expired: () => world.release(changed, holder, 1, "expired"),
    mismatched: () => world.release(changed, "stranger", 9),
    "moved away": () => world.emit({ fromKey: world.key(changed), toKey: world.key("elsewhere"), kind: "transferred", ownerId: holder, epoch: 2 }),
    "moved onto": () => world.emit({ fromKey: world.key("elsewhere"), toKey: world.key(changed), kind: "transferred", ownerId: "taker", epoch: 2 }),
  };
  return world.raisedBy(acts[event]);
}

// A close that holds no lease of its own, the "unknown" case, depends on a grant or move of any key.
function expectedRaises(records: string, which: KeyCase): readonly boolean[] {
  if (records === "none" || which === "other") return NEVER;
  if (records !== "close") return ALWAYS;
  return which === "own" ? OWN_CLOSE : UNHELD_CLOSE;
}

void test("a lease event raises the fence only when an unresolved write depends on its key", async () => {
  assert.deepEqual(Object.keys(RECORDS).sort(),
    Object.entries(ACTION_AUTHORITY_TABLE).filter(([, rule]) => rule.mutation).map(([action]) => action).sort());
  const cases = Object.keys(RECORDS).flatMap(name => (["own", "other", "unknown"] as const)
    .map(which => [name as ActionName, which] as const));
  for (const [action, which] of cases) {
    const raised = await Promise.all(EVENTS.map(event => raisedAfterWrite(action, which, event)));
    assert.deepEqual(raised, expectedRaises(RECORDS[action], which), `${action}, ${which} key: ${EVENTS.join(", ")}`);
  }
});

void test("a restart's start on a released session is left alone when another session is granted", () => {
  const world = writeWorld();
  world.send(world.caller("restarted"), "agent.start", { restartRelaunch: true });
  assert.equal(world.raisedBy(() => world.grant("director", "delivery", 1)), false);
});

void test("a restart's start is voided when its own session is granted to somebody else", () => {
  const world = writeWorld();
  world.send(world.caller("restarted"), "agent.start", { restartRelaunch: true });
  assert.equal(world.raisedBy(() => world.grant("restarted", "taker", 2)), true);
});

void test("kill's close, which names no pane keys, is left alone by its own release and by other sessions", () => {
  const world = writeWorld();
  world.grant("killed", "writer", 1);
  world.acknowledge();
  world.send(world.caller("killed"), "pane.close");
  assert.equal(world.raisedBy(() => world.grant(OCCURRENCE, "delivery", 1)), false, "the caller still holds its lease");
  assert.equal(world.raisedBy(() => world.release("killed", "writer", 1)), false);
  assert.equal(world.raisedBy(() => world.grant("killed", "taker", 2)), true);
  assert.match(world.lines.at(-1) ?? "", /lease-granted .*write=pane\.close request=request-1$/u);
});

void test("kill's close is voided by a grant on a new occurrence key once its own lease is gone", () => {
  for (const reason of ["released", "expired", "disconnected"] as const) {
    const world = writeWorld();
    world.grant("killed", "writer", 1);
    world.acknowledge();
    world.send(world.caller("killed"), "pane.close");
    assert.equal(world.raisedBy(() => world.emit({ key: world.key("killed"), kind: "released", ownerId: "writer", epoch: 1, reason })), false, reason);
    assert.equal(world.raisedBy(() => world.grant(OCCURRENCE, "taker", 1)), true, reason);
  }
});

void test("a spawn cleanup's close is voided when a key of its pane is granted", async () => {
  const world = writeWorld();
  const spawner = world.caller("spawn:cleanup", "spawner", 0);
  const created = world.send(spawner, "workspace.create");
  if (created.kind === "dispatched") await created.settled;
  world.grant("director", "delivery", 1);
  world.send(spawner, "pane.close", { holderKeys: [OCCURRENCE, "session-of-pane"] });
  assert.equal(world.raisedBy(() => world.release("director", "delivery", 1)), false);
  assert.equal(world.raisedBy(() => world.grant("session-of-pane", "taker", 1)), true);
});

void test("a spawn cleanup's close is voided when its pane's session changes and the new one is taken", async () => {
  const world = writeWorld();
  const spawner = world.caller("spawn:cleanup", "spawner", 0);
  const created = world.send(spawner, "workspace.create");
  if (created.kind === "dispatched") await created.settled;
  world.send(spawner, "pane.close", { holderKeys: [OCCURRENCE, "session-before-clear"] });
  assert.equal(world.raisedBy(() => world.grant("session-after-clear", "taker", 1)), true);
});

void test("a close under an occurrence key is voided when its pane is taken under a session key", () => {
  const world = writeWorld();
  world.grant(OCCURRENCE, "writer", 1);
  world.acknowledge();
  world.send(world.caller(OCCURRENCE), "pane.close");
  assert.equal(world.raisedBy(() => world.release(OCCURRENCE, "writer", 1)), false);
  assert.equal(world.raisedBy(() => world.grant("session-of-pane", "taker", 1)), true);
});

void test("a start the fence refuses is logged with its request ID", async () => {
  const world = writeWorld("stale-fence");
  const started = world.send(world.caller("restarted"), "agent.start");
  if (started.kind === "dispatched") await started.settled;
  assert.match(world.lines.at(-1) ?? "", /agent\.start refused: stale-fence request=request-1$/u);
  world.authority.credentialGenerationChanged([NODE_ID]);
  const early = world.authority.dispatch(NODE_ID, world.caller("restarted"), "agent.start", { paneId: "pane" } as never,
    { deadline: Deadline.after(1_000, () => 0), mutation: true });
  assert.equal(early.kind, "refused");
  assert.match(world.lines.at(-1) ?? "", /agent\.start refused: stale-fence request=-$/u);
});
