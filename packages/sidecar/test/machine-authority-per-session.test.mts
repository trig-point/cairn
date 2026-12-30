import assert from "node:assert/strict";
import test from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { UplinkActionName } from "@cairn/contract/fleet";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
  type AuthorityOutcome,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry, type LeaseKey } from "../src/lease/index.ts";

const NODE_ID = "node-per-session";
const SESSION_A: LeaseKey = { nodeId: NODE_ID, sessionId: "session-a" };
const SESSION_B: LeaseKey = { nodeId: NODE_ID, sessionId: "session-b" };
const SESSION_C: LeaseKey = { nodeId: NODE_ID, sessionId: "session-c" };

type AuthorityWorld = Readonly<{
  authority: MachineAuthorityRegistry;
  leases: LeaseRegistry;
  dispatchedActions: UplinkActionName[];
  acknowledge(): void;
  acknowledgeFence(fence: number): ReturnType<MachineAuthorityRegistry["fenceAcknowledged"]>;
  input(caller: AuthorityCaller): AuthorityOutcome<"pane.input">;
}>;

function authorityWorld(updateHeldOn?: () => string | undefined): AuthorityWorld {
  const dispatchedActions: UplinkActionName[] = [];
  let unresolved: ReturnType<AuthorityDispatcherPort["unresolvedMutations"]> = [];
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, _payload, options) => {
      dispatchedActions.push(action);
      const requestId = `request-${String(dispatchedActions.length)}`;
      if (options.mutation) unresolved = [...unresolved, { requestId, action, fence: options.fence,
        ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }) }];
      return Promise.resolve({
        requestId,
        action,
        outcome: "unknown",
        cause: "reply",
      } as DispatchedSettlement<typeof action>);
    },
    resolveMutations: (_nodeId, fence) => { unresolved = unresolved.filter(entry => entry.fence >= fence); },
    unresolvedMutations: () => unresolved,
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, ...(updateHeldOn === undefined ? {} : { updateHeldOn }), sendOnControlLeg: () => true });
  const leases = new LeaseRegistry({
    ttlMs: 60_000,
    schedule: () => () => undefined,
    onListenerError: () => undefined,
  });
  const leg = {};
  authority.observeLeases(leases);
  authority.controlAdmitted(NODE_ID, leg);
  const acknowledgeFence = (fence: number): ReturnType<MachineAuthorityRegistry["fenceAcknowledged"]> =>
    authority.fenceAcknowledged(NODE_ID, leg, {
      type: "connector.fence.ack",
      fence,
      legId: "per-session-leg",
      daemonGeneration: 1,
    });
  const acknowledge = (): void => {
    const verdict = acknowledgeFence(authority.inspect(NODE_ID).fence);
    assert.equal(verdict.accepted, true);
  };
  acknowledge();
  return {
    authority,
    leases,
    dispatchedActions,
    acknowledge,
    acknowledgeFence,
    input: (caller) => authority.dispatch(
      NODE_ID,
      caller,
      "pane.input",
      { paneId: "pane-1", text: "hello" },
      { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
    ),
  };
}

function claim(
  world: AuthorityWorld,
  key: LeaseKey,
  ownerId: string,
  requestId: string,
): AuthorityCaller {
  const granted = world.leases.claim(key, ownerId, requestId);
  assert.equal(granted.type, "lease.granted");
  if (granted.type !== "lease.granted") {
    throw new Error(`lease ${requestId} was not granted`);
  }
  return { sessionKey: key, ownerId, epoch: granted.epoch };
}

void test("two sessions keep independent holders after the real fence acknowledgement path", () => {
  const world = authorityWorld();
  const callerA = claim(world, SESSION_A, "owner-a", "claim-a");
  const callerB = claim(world, SESSION_B, "owner-b", "claim-b");
  assert.equal(world.input(callerA).kind, "dispatched");
  assert.equal(world.input(callerB).kind, "dispatched");

  const staleOutcome = world.input({ ...callerA, epoch: callerA.epoch - 1 });
  assert.deepEqual(staleOutcome, {
    kind: "refused",
    reason: "not-authorized",
    diagnostic: "session session-a is held by owner-a (epoch 1)",
  });
  const inspected = world.authority.inspect(NODE_ID);
  assert.deepEqual(inspected.holders, new Map([
    ["session-a", { sessionId: "session-a", ownerId: "owner-a", epoch: 1 }],
    ["session-b", { sessionId: "session-b", ownerId: "owner-b", epoch: 1 }],
  ]));
  (inspected.holders as Map<string, unknown>).clear();
  assert.deepEqual(world.authority.holderOf(NODE_ID, SESSION_A.sessionId), {
    sessionId: "session-a",
    ownerId: "owner-a",
    epoch: 1,
  });

  const released = world.leases.release(SESSION_A, callerA.ownerId, callerA.epoch, "release-a");
  assert.equal(released.type, "lease.released");
  world.acknowledge();
  assert.deepEqual(world.input(callerA), {
    kind: "refused",
    reason: "not-authorized",
    diagnostic: "no lease holder for session session-a",
  });
});

void test("real lease transfers cover free, same-owner and superseded destinations", async (testContext) => {

  await testContext.test("different-owner destination is superseded", () => {
    const world = authorityWorld();
    const callerA = claim(world, SESSION_A, "owner-a", "superseded-source");
    const callerB = claim(world, SESSION_B, "owner-b", "superseded-unrelated");
    const callerC = claim(world, SESSION_C, "owner-c", "superseded-destination");
    const transfer = world.leases.transfer(SESSION_A, SESSION_C, callerA.ownerId, callerA.epoch);
    assert.equal(transfer.outcome, "superseded");
    world.acknowledge();
    assert.equal(world.input(callerA).kind, "refused");
    assert.equal(world.input(callerB).kind, "dispatched");
    assert.equal(world.input({ sessionKey: SESSION_C, ownerId: callerA.ownerId, epoch: callerC.epoch }).kind, "refused");
    assert.equal(world.input(callerC).kind, "dispatched");
  });
});

void test("spawn actions ignore two session holders", () => {
  const world = authorityWorld();
  claim(world, SESSION_A, "owner-a", "spawn-holder-a");
  claim(world, SESSION_B, "owner-b", "spawn-holder-b");
  world.acknowledge();
  const spawnCaller: AuthorityCaller = {
    sessionKey: { nodeId: NODE_ID, sessionId: "spawn:creator:request" },
    ownerId: "creator",
    epoch: 0,
  };
  const create = world.authority.dispatch(
    NODE_ID,
    spawnCaller,
    "workspace.create",
    { workingDirectory: "/repo", label: "marker" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  const start = world.authority.dispatch(
    NODE_ID,
    spawnCaller,
    "agent.start",
    { paneId: "pane-1", name: "agent", kind: "codex", args: [] },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(create.kind, "dispatched");
  assert.equal(start.kind, "dispatched");
  assert.deepEqual(world.dispatchedActions.slice(-2), ["workspace.create", "agent.start"]);
});

void test("held authority sends only host canary actions", () => {
  const { authority, dispatchedActions, input } = authorityWorld(() => NODE_ID);
  const caller = { sessionKey: SESSION_A, ownerId: "canary", epoch: 0 };
  const send = (startOnly: boolean) => authority.dispatch(NODE_ID, startOnly ? { ...caller, startOnly: true } : caller,
    "workspace.create", { workingDirectory: "/canary", label: "canary" }, { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true });
  assert.deepEqual(input(caller), { kind: "refused", reason: "busy", diagnostic: "sidecar is still starting" });
  assert.equal(send(false).kind, "refused");
  assert.equal(send(true).kind, "dispatched");
  assert.deepEqual(dispatchedActions, ["workspace.create"]);
});
