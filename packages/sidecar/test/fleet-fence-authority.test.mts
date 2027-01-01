/**
 * The authority table's totality, plus the registry facts the cross-boundary controls reach through
 * the wire. Stryker generates no mutants inside a const-asserted object literal, so the table's rows
 * are written out here by hand rather than derived from the table they check.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import {
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_PROTOCOL_VERSION_MIN,
  UPLINK_ACTION_NAMES,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import {
  ACTION_AUTHORITY_TABLE,
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
  type AuthorityOutcome,
  type DispatchedSettlement,
  type LeaseTransition,
} from "../src/connector-uplink/machine-authority.ts";
import type { MutationLeaseAuthority } from "../src/connector-uplink/action-dispatcher.ts";
import {
  SPAWN_NODE_ID,
  SPAWN_REQUESTER,
  spawnHarness,
  type SpawnHarness,
} from "./fleet-spawn-harness.mts";

const NODE_ID = "node-table";

const EXPECTED_ROWS: ReadonlyArray<
  Readonly<{
    action: UplinkActionName;
    mutation: boolean;
    scope: "spawn" | "lease" | "view" | "read" | "operator";
    evidence: "workspace" | "readiness" | "none";
  }>
> = [
  { action: "workspace.create", mutation: true, scope: "spawn", evidence: "workspace" },
  { action: "agent.start", mutation: true, scope: "spawn", evidence: "none" },
  { action: "agent.start.attempt", mutation: true, scope: "spawn", evidence: "none" },
  { action: "app-agent.turn.start", mutation: true, scope: "spawn", evidence: "none" },
  { action: "app-agent.tool.result", mutation: true, scope: "spawn", evidence: "none" },
  { action: "app-agent.question.answer", mutation: true, scope: "spawn", evidence: "none" },
  { action: "app-agent.stop", mutation: true, scope: "spawn", evidence: "none" },
  { action: "app-agent.purge", mutation: true, scope: "spawn", evidence: "none" },
  { action: "bulk-move.hold", mutation: true, scope: "spawn", evidence: "none" },
  { action: "lane.copy", mutation: true, scope: "spawn", evidence: "none" },
  { action: "pane.occupancy", mutation: false, scope: "read", evidence: "none" },
  { action: "pane.readiness", mutation: false, scope: "read", evidence: "readiness" },
  { action: "pane.read", mutation: false, scope: "read", evidence: "none" },
  { action: "pane.input", mutation: true, scope: "lease", evidence: "none" },
  { action: "agent.prompt", mutation: true, scope: "lease", evidence: "none" },
  { action: "pane.keys", mutation: true, scope: "lease", evidence: "none" },
  { action: "pane.close", mutation: true, scope: "lease", evidence: "none" },
  { action: "pane.resize", mutation: true, scope: "view", evidence: "none" },
  { action: "agent.forget", mutation: true, scope: "spawn", evidence: "none" },
  { action: "review-round.write", mutation: true, scope: "spawn", evidence: "none" },
  { action: "review-round.checkpoint", mutation: false, scope: "read", evidence: "none" },
  { action: "corpus.write", mutation: true, scope: "spawn", evidence: "none" },
  { action: "corpus.inbox", mutation: false, scope: "spawn", evidence: "none" },
  { action: "corpus.approval.read", mutation: false, scope: "spawn", evidence: "none" },
  { action: "corpus.approval.save", mutation: true, scope: "spawn", evidence: "none" },
  { action: "corpus.promote", mutation: true, scope: "spawn", evidence: "none" },
  { action: "corpus.discard", mutation: true, scope: "spawn", evidence: "none" },
  { action: "directory.list", mutation: false, scope: "read", evidence: "none" },
  { action: "directory.resolve", mutation: false, scope: "read", evidence: "none" },
  { action: "cancel", mutation: false, scope: "read", evidence: "none" },
  { action: "pane.processes", mutation: false, scope: "read", evidence: "none" },
  { action: "process.status", mutation: false, scope: "read", evidence: "none" },
  { action: "transcript.read", mutation: false, scope: "read", evidence: "none" },
  { action: "transcript.item.read", mutation: false, scope: "read", evidence: "none" },
  { action: "terminal.open", mutation: true, scope: "operator", evidence: "none" },
  { action: "terminal.list", mutation: false, scope: "read", evidence: "none" },
  { action: "terminal.close", mutation: true, scope: "operator", evidence: "none" },
  { action: "terminal.run", mutation: true, scope: "operator", evidence: "none" },
  { action: "terminal.run.read", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.rename", mutation: true, scope: "lease", evidence: "none" },
  { action: "agent.parent.set", mutation: true, scope: "lease", evidence: "none" },
  { action: "agent.ticket.set", mutation: true, scope: "spawn", evidence: "none" },
  { action: "agent.sessions.list", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.sessions.tokens", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.restarts", mutation: false, scope: "read", evidence: "none" },
  { action: "lane.copies", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.switch", mutation: true, scope: "spawn", evidence: "none" },
  { action: "agent.harness.end", mutation: true, scope: "operator", evidence: "none" },
  { action: "agent.settings.read", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.paid-model.read", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.command.proof", mutation: false, scope: "read", evidence: "none" },
  { action: "agent.compact.proof", mutation: false, scope: "read", evidence: "none" },
  { action: "gateway.key.issue", mutation: false, scope: "read", evidence: "none" },
  { action: "gateway.key.store", mutation: false, scope: "read", evidence: "none" },
  { action: "gateway.keys.reconcile", mutation: false, scope: "read", evidence: "none" },
  { action: "balancer.accounts", mutation: false, scope: "read", evidence: "none" },
  { action: "balancer.gatewayEndpoints", mutation: false, scope: "read", evidence: "none" },
  { action: "balancer.providerKeys", mutation: false, scope: "read", evidence: "none" },
];

void test("the authority table covers every uplink action and nothing else", () => {
  assert.deepEqual(
    [...Object.keys(ACTION_AUTHORITY_TABLE)].sort(),
    [...EXPECTED_ROWS.map((row) => row.action)].sort(),
  );
  assert.deepEqual(
    [...UPLINK_ACTION_NAMES].sort(),
    [...EXPECTED_ROWS.map((row) => row.action)].sort(),
    "every action the wire can carry has a row",
  );
  for (const row of EXPECTED_ROWS) {
    assert.deepEqual(
      ACTION_AUTHORITY_TABLE[row.action],
      { mutation: row.mutation, scope: row.scope, evidence: row.evidence },
      `${row.action} is classified as written here`,
    );
  }
});

void test("parent assignment stays advertised while other mutations await the current machine fence", () => {
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  const leg = {};
  const advertisedCapabilities: readonly UplinkActionName[] = [
    "pane.read",
    "agent.prompt",
    "pane.keys",
    "agent.parent.set",
  ];

  authority.controlAdmitted(NODE_ID, leg);
  assert.deepEqual(
    authority.availableCapabilities(NODE_ID, advertisedCapabilities),
    ["pane.read", "agent.parent.set"],
  );
  authority.fenceAcknowledged(NODE_ID, leg, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "capability-leg",
    daemonGeneration: 1,
  });
  assert.deepEqual(
    authority.availableCapabilities(NODE_ID, advertisedCapabilities),
    advertisedCapabilities,
  );
  authority.credentialGenerationChanged([NODE_ID]);
  assert.deepEqual(
    authority.availableCapabilities(NODE_ID, advertisedCapabilities),
    ["pane.read", "agent.parent.set"],
  );
});

void test("a fence raised while waiting requires acknowledgement of the newer fence", async () => {
  const world = acknowledgedRegistry();
  world.authority.credentialGenerationChanged([NODE_ID]);
  const firstUnacknowledgedFence = world.authority.inspect(NODE_ID).fence;
  const fenceWait = world.authority.waitForCurrentFenceAcknowledgement(NODE_ID);
  assert.notEqual(fenceWait, undefined);
  if (fenceWait === undefined) {
    throw new Error("an unacknowledged control leg did not expose its fence readiness");
  }

  world.authority.credentialGenerationChanged([NODE_ID]);
  const newerFence = world.authority.inspect(NODE_ID).fence;
  assert.equal(fenceWait.currentFence(), newerFence);
  const staleAcknowledgement = world.authority.fenceAcknowledged(NODE_ID, world.leg, {
    type: "connector.fence.ack",
    fence: firstUnacknowledgedFence,
    legId: "old-fence-leg",
    daemonGeneration: 3,
  });
  assert.deepEqual(staleAcknowledgement, { accepted: false, rejection: "fence-mismatch" });

  let resolvedFence: number | undefined;
  void fenceWait.acknowledged.then((acknowledgedFence) => {
    resolvedFence = acknowledgedFence;
  });
  await Promise.resolve();
  assert.equal(resolvedFence, undefined, "an older acknowledgement leaves the readiness signal pending");

  const currentAcknowledgement = world.authority.fenceAcknowledged(NODE_ID, world.leg, {
    type: "connector.fence.ack",
    fence: newerFence,
    legId: "current-fence-leg",
    daemonGeneration: 3,
  });
  assert.deepEqual(currentAcknowledgement, {
    accepted: true,
    fence: newerFence,
    remoteGeneration: 3,
  });
  assert.equal(await fenceWait.acknowledged, newerFence);
  fenceWait.cancel();
});

type RecordedDispatch = Readonly<{ fence: number; daemonGeneration: number; mutation: boolean }>;

function recordingRegistry(captureSend?: (check: Parameters<AuthorityDispatcherPort["dispatch"]>[3]["beforeSend"]) => void): Readonly<{
  authority: MachineAuthorityRegistry;
  dispatches: RecordedDispatch[];
  resolved: Array<Readonly<{ fence: number; generation: number }>>;
  fenceFrames: number[];
}> {
  const dispatches: RecordedDispatch[] = [];
  const resolved: Array<Readonly<{ fence: number; generation: number }>> = [];
  const fenceFrames: number[] = [];
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, _payload, options) => {
      captureSend?.(options.beforeSend);
      dispatches.push({
        fence: options.fence,
        daemonGeneration: options.daemonGeneration,
        mutation: options.mutation,
      });
      return Promise.resolve({
        requestId: `request-${dispatches.length}`,
        action,
        outcome: "unknown",
        cause: "reply",
      } as DispatchedSettlement<typeof action>);
    },
    resolveMutations: (_nodeId, acknowledgedFence, acknowledgedGeneration) =>
      resolved.push({ fence: acknowledgedFence, generation: acknowledgedGeneration }),
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: (_nodeId, frame) => {
      fenceFrames.push(frame.fence);
      return true;
    },
  });
  return { authority, dispatches, resolved, fenceFrames };
}

function acknowledgedRegistry(captureSend?: Parameters<typeof recordingRegistry>[0]): ReturnType<typeof recordingRegistry> & Readonly<{ leg: object }> {
  const world = recordingRegistry(captureSend);
  const leg = {};
  world.authority.controlAdmitted(NODE_ID, leg);
  world.authority.fenceAcknowledged(NODE_ID, leg, {
    type: "connector.fence.ack",
    fence: world.authority.inspect(NODE_ID).fence,
    legId: "leg",
    daemonGeneration: 3,
  });
  return { ...world, leg };
}

void test("a caller that under-declares a mutation is still gated as one", () => {
  const world = acknowledgedRegistry();
  world.authority.credentialGenerationChanged([NODE_ID]);

  // pane.input is a mutation by the table, whatever the caller claims, so the unacknowledged raise
  // refuses it rather than letting it through on the caller's word.
  const underDeclared = world.authority.dispatch(
    NODE_ID,
    { sessionKey: { nodeId: NODE_ID, sessionId: "s" }, ownerId: "o", epoch: 1 },
    "pane.input",
    { paneId: "pane-1", text: "hi" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: false },
  );
  assert.equal(underDeclared.kind, "refused");
  assert.equal(underDeclared.kind === "refused" ? underDeclared.reason : undefined, "stale-fence");
  assert.equal(world.dispatches.length, 0, "nothing reached the dispatcher");
  const caller = { sessionKey: { nodeId: NODE_ID, sessionId: "attempt" }, ownerId: "owner", epoch: 1 };
  for (const revoke of [true, undefined, "false", false]) {
    const result = world.authority.dispatch(NODE_ID, caller, "agent.start.attempt",
      { attemptId: "attempt", revoke: revoke as boolean }, authorityMutationOptions(false));
    assert.equal(result.kind, revoke === false ? "dispatched" : "refused");
  }
  assert.deepEqual(world.dispatches.map(({ mutation }) => mutation), [false]);
});

type LeaseAuthorityWorld = Readonly<{
  world: ReturnType<typeof recordingRegistry>;
  emitLease: (event: LeaseTransition) => void;
  acknowledgeCurrentFence: () => void;
  write: (caller: AuthorityCaller) => AuthorityOutcome<"pane.input">;
}>;

/** One admitted machine with a control leg, its lease listeners, and a lease-scoped write. */
function admittedLeaseWorld(): LeaseAuthorityWorld {
  const world = recordingRegistry();
  const leg = {};
  const leaseListeners: Array<(event: LeaseTransition) => void> = [];
  world.authority.controlAdmitted(NODE_ID, leg);
  world.authority.observeLeases({
    onLeaseEvent: (listener) => {
      leaseListeners.push(listener);
      return () => undefined;
    },
  });
  return {
    world,
    emitLease: (event) => {
      for (const listener of leaseListeners) {
        listener(event);
      }
    },
    acknowledgeCurrentFence: () => {
      world.authority.fenceAcknowledged(NODE_ID, leg, {
        type: "connector.fence.ack",
        fence: world.authority.inspect(NODE_ID).fence,
        legId: "leg-a",
        daemonGeneration: 1,
      });
    },
    write: (caller) => world.authority.dispatch(
      NODE_ID,
      caller,
      "pane.input",
      { paneId: "pane-1", text: "hi" },
      { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
    ),
  };
}

void test("only the lease holder itself may dispatch a lease-scoped mutation on its own machine (negative: the holder comparison bypassed)", () => {
  const { world, emitLease, acknowledgeCurrentFence, write } = admittedLeaseWorld();
  const holder: AuthorityCaller = {
    sessionKey: { nodeId: NODE_ID, sessionId: "session-held" },
    ownerId: "owner",
    epoch: 4,
  };

  emitLease({ key: holder.sessionKey, kind: "granted", ownerId: "owner", epoch: 4 });
  acknowledgeCurrentFence();
  assert.equal(write(holder).kind, "dispatched", "the holder itself writes");
  assert.equal(world.dispatches.length, 1);

  // Each of the four fields identifying the holder, one at a time, on this same machine.
  const foreign: ReadonlyArray<Readonly<{ what: string; caller: AuthorityCaller }>> = [
    { what: "owner", caller: { ...holder, ownerId: "someone-else" } },
    { what: "epoch", caller: { ...holder, epoch: 5 } },
    {
      what: "session",
      caller: { ...holder, sessionKey: { nodeId: NODE_ID, sessionId: "session-other" } },
    },
  ];
  for (const attempt of foreign) {
    const outcome = write(attempt.caller);
    assert.equal(outcome.kind, "refused", `a foreign ${attempt.what} was dispatched`);
    assert.equal(
      outcome.kind === "refused" ? outcome.reason : undefined,
      "not-authorized",
      `a foreign ${attempt.what} was refused for the wrong reason`,
    );
    assert.equal(world.dispatches.length, 1, `a foreign ${attempt.what} reached the dispatcher`);
  }

  // Losing the lease leaves no holder at all, which is the fourth arm of the same comparison.
  emitLease({ key: holder.sessionKey, kind: "released", ownerId: "owner", epoch: 4, reason: "released" });
  acknowledgeCurrentFence();
  const unheld = write(holder);
  assert.equal(unheld.kind, "refused", "a machine nobody holds took a write");
  assert.equal(unheld.kind === "refused" ? unheld.reason : undefined, "not-authorized");
  assert.equal(world.dispatches.length, 1);
});

void test("a transferred lease moves the holder onto the destination key and the source key refuses", () => {
  const { world, emitLease, acknowledgeCurrentFence, write } = admittedLeaseWorld();
  const occurrenceKey = { nodeId: NODE_ID, sessionId: "occurrence/occurrence-moved" };
  const sessionKey = { nodeId: NODE_ID, sessionId: "session-moved" };

  emitLease({ key: occurrenceKey, kind: "granted", ownerId: "owner", epoch: 1 });
  const fenceBeforeTransfer = world.authority.inspect(NODE_ID).fence;
  emitLease({ fromKey: occurrenceKey, toKey: sessionKey, kind: "transferred", ownerId: "owner", epoch: 2 });
  assert.equal(
    world.authority.inspect(NODE_ID).fence,
    fenceBeforeTransfer,
    "a move with no write in flight leaves the fence",
  );
  acknowledgeCurrentFence();

  const onDestination = write({ sessionKey, ownerId: "owner", epoch: 2 });
  assert.equal(onDestination.kind, "dispatched", "the holder writes on the key the lease moved to");
  assert.equal(world.dispatches.length, 1);

  const onVacated = write({ sessionKey: occurrenceKey, ownerId: "owner", epoch: 1 });
  assert.equal(onVacated.kind, "refused", "the vacated key still took a write");
  assert.equal(onVacated.kind === "refused" ? onVacated.reason : undefined, "not-authorized");
  assert.equal(world.dispatches.length, 1);
});

void test("pane.close admits only the requester whose workspace.create evidence names that pane; red: any spawn requester closes it", async () => {
  const dispatches: UplinkActionName[] = [];
  let requestNumber = 0;
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, payload, options) => {
      void payload;
      void options;
      requestNumber += 1;
      dispatches.push(action);
      const common = { requestId: `spawn-${requestNumber}`, action, outcome: "ok" as const, cause: "reply" };
      if (action === "workspace.create") {
        return Promise.resolve({
          ...common,
          result: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
        }) as ReturnType<AuthorityDispatcherPort["dispatch"]>;
      }
      return Promise.resolve({ ...common, result: { accepted: true } }) as ReturnType<
        AuthorityDispatcherPort["dispatch"]
      >;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: () => true,
  });
  const leg = {};
  authority.controlAdmitted(NODE_ID, leg);
  authority.fenceAcknowledged(NODE_ID, leg, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "leg-spawn",
    daemonGeneration: 1,
  });
  const creator: AuthorityCaller = {
    sessionKey: { nodeId: NODE_ID, sessionId: "spawn:creator" },
    ownerId: "creator",
    epoch: 0,
  };
  const create = authority.dispatch(
    NODE_ID,
    creator,
    "workspace.create",
    { workingDirectory: "/repo", label: "marker" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(create.kind, "dispatched");
  if (create.kind === "dispatched") {
    await create.settled;
  }

  const creatorClose = authority.dispatch(
    NODE_ID,
    creator,
    "pane.close",
    { paneId: "pane-1" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(creatorClose.kind, "dispatched", "the creator reaches pane.close before a lease exists");

  const foreignClose = authority.dispatch(
    NODE_ID,
    { ...creator, ownerId: "different-spawn" },
    "pane.close",
    { paneId: "pane-1" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(foreignClose.kind, "refused");
  assert.equal(foreignClose.kind === "refused" ? foreignClose.reason : undefined, "not-authorized");

  const unprovenClose = authority.dispatch(
    NODE_ID,
    creator,
    "pane.close",
    { paneId: "pane-other" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(unprovenClose.kind, "refused");
  assert.deepEqual(dispatches, ["workspace.create", "pane.close"]);
});

void test("a session lease holder blocks the spawn caller close exception; red: evidence bypasses holder", async () => {
  const dispatches: UplinkActionName[] = [];
  let requestNumber = 0;
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action) => {
      requestNumber += 1;
      dispatches.push(action);
      const common = {
        requestId: `held-lease-${String(requestNumber)}`,
        action,
        outcome: "ok" as const,
        cause: "reply" as const,
      };
      if (action === "workspace.create") {
        return Promise.resolve({
          ...common,
          result: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
        }) as ReturnType<AuthorityDispatcherPort["dispatch"]>;
      }
      return Promise.resolve({ ...common, result: { accepted: true } }) as ReturnType<
        AuthorityDispatcherPort["dispatch"]
      >;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: () => true,
  });
  const leg = {};
  const listeners: Array<(event: LeaseTransition) => void> = [];
  authority.controlAdmitted(NODE_ID, leg);
  authority.observeLeases({
    onLeaseEvent: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
  });
  const acknowledge = (): void => {
    authority.fenceAcknowledged(NODE_ID, leg, {
      type: "connector.fence.ack",
      fence: authority.inspect(NODE_ID).fence,
      legId: "lease-close",
      daemonGeneration: 1,
    });
  };
  acknowledge();
  const creator: AuthorityCaller = {
    sessionKey: { nodeId: NODE_ID, sessionId: "spawn:creator:req" },
    ownerId: "creator",
    epoch: 0,
  };
  const create = authority.dispatch(
    NODE_ID,
    creator,
    "workspace.create",
    { workingDirectory: "/repo", label: "marker" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(create.kind, "dispatched");
  if (create.kind === "dispatched") {
    await create.settled;
  }
  assert.deepEqual(authority.evidenceForPane(NODE_ID, "pane-1")?.spawnCaller, creator);
  assert.deepEqual(dispatches, ["workspace.create"]);
  const holder: AuthorityCaller = {
    sessionKey: { nodeId: NODE_ID, sessionId: "live-session" },
    ownerId: "operator",
    epoch: 1,
  };
  for (const listener of listeners) {
    listener({ key: holder.sessionKey, kind: "granted", ownerId: holder.ownerId, epoch: holder.epoch });
  }
  acknowledge();
  const close = authority.dispatch(
    NODE_ID,
    creator,
    "pane.close",
    { paneId: "pane-1" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.deepEqual(close, {
    kind: "refused",
    reason: "not-authorized",
    diagnostic: "no lease holder for session spawn:creator:req",
  });
  assert.equal(dispatches.filter((action) => action === "pane.close").length, 0);
});

void test("15: a caller holding another machine's lease cannot dispatch here, before any send (negative: a gate that compares session id, owner and epoch but not node id)", () => {
  const world = recordingRegistry();
  const leg = {};
  world.authority.controlAdmitted("node-b", leg);
  world.authority.fenceAcknowledged("node-b", leg, {
    type: "connector.fence.ack",
    fence: world.authority.inspect("node-b").fence,
    legId: "leg-b",
    daemonGeneration: 1,
  });
  world.authority.observeLeases({
    onLeaseEvent: (listener) => {
      listener({
        key: { nodeId: "node-b", sessionId: "shared-session" },
        kind: "granted",
        ownerId: "owner",
        epoch: 1,
      });
      return () => undefined;
    },
  });
  world.authority.fenceAcknowledged("node-b", leg, {
    type: "connector.fence.ack",
    fence: world.authority.inspect("node-b").fence,
    legId: "leg-b",
    daemonGeneration: 1,
  });

  const sendsBefore = world.dispatches.length;
  // Same session id, same owner, same epoch, different machine. Only the node id separates them.
  const crossNode = world.authority.dispatch(
    "node-b",
    { sessionKey: { nodeId: "node-a", sessionId: "shared-session" }, ownerId: "owner", epoch: 1 },
    "pane.input",
    { paneId: "pane-1", text: "hi" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(crossNode.kind, "refused");
  assert.equal(crossNode.kind === "refused" ? crossNode.reason : undefined, "not-authorized");
  assert.equal(world.dispatches.length, sendsBefore, "nothing reached the dispatcher");

  // The same caller on its own machine is authorized, so the refusal is the node id and nothing else.
  const sameNode = world.authority.dispatch(
    "node-b",
    { sessionKey: { nodeId: "node-b", sessionId: "shared-session" }, ownerId: "owner", epoch: 1 },
    "pane.input",
    { paneId: "pane-1", text: "hi" },
    { deadline: Deadline.after(1_000, monotonicNowMs), mutation: true },
  );
  assert.equal(sameNode.kind, "dispatched");
  assert.equal(world.dispatches.length, sendsBefore + 1);
});

void test("17: the uplink server refuses a fence send onto a leg whose socket stopped accepting (negative: a send gated on the server's own closed flag alone)", async () => {
  const { ConnectorUplinkServer } = await import("../src/connector-uplink/server.ts");
  const { StaticMachineRegistry } = await import("../src/connector-uplink/registry.ts");
  type LegSocket = import("../src/connector-uplink/server.ts").UplinkLegSocket;

  // ws in CLOSING has readyState 2 and has fired no close event, so the server still holds the leg
  // while the transport silently drops everything handed to it. That is the state this pins, and the
  // in-memory transport cannot produce it because its open flag and its close fire together.
  const sent: string[] = [];
  let accepting = true;
  let deliverMessage: ((text: string) => void) | undefined;
  const legSocket: LegSocket = {
    isOpen: () => accepting,
    send: (text) => {
      // Silent on a transport that is going away, exactly as ws is: no throw, nothing delivered.
      if (accepting) {
        sent.push(text);
      }
    },
    close: () => undefined,
    terminate: () => undefined,
    onMessage: (listener) => {
      deliverMessage = listener;
    },
    onClose: () => undefined,
    onError: () => undefined,
  };

  const underTest = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([]),
    helloTimeoutMs: 5_000,
    transportFactory: async (options) => {
      // setImmediate, not a microtask: start() awaits this factory and assigns the server only
      // afterwards, so a microtask still lands inside that await and the dial is refused.
      setImmediate(() => options.admit("node-open", 0, legSocket));
      return await Promise.resolve({
        address: () => ({ host: "memory", port: 0 }),
        stopAdmitting: async () => await Promise.resolve(),
        whenQuiet: async () => await Promise.resolve(),
        terminate: () => undefined,
      });
    },
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.notEqual(deliverMessage, undefined, "the leg was admitted");
    deliverMessage?.(JSON.stringify({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf",
      daemonProtocolVersion: 20,
    }));
    deliverMessage?.(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));

    const openSends = sent.length;
    assert.equal(
      underTest.sendOnControlLeg("node-open", { type: "connector.fence", nodeId: "node-open", fence: 1 }),
      true,
      "an open leg takes the raise",
    );
    assert.equal(sent.length, openSends + 1, "and the frame actually went");

    // The transport stops accepting. The server has had no close, so leg.closed is still false.
    accepting = false;
    assert.equal(
      underTest.sendOnControlLeg("node-open", { type: "connector.fence", nodeId: "node-open", fence: 2 }),
      false,
      "a socket that would drop the frame is not acceptance",
    );
    assert.equal(sent.length, openSends + 1, "and nothing was handed to it");
  } finally {
    await underTest.close();
  }
});

void test("20: a machine whose credential rotated while it was disconnected still has its fence raised (negative: a raise derived only from revoked live legs)", async () => {
  const { ConnectorUplinkServer } = await import("../src/connector-uplink/server.ts");
  const { StaticMachineRegistry } = await import("../src/connector-uplink/registry.ts");
  const { memoryUplink } = await import("./connector-uplink-memory-transport.mts");

  const uplink = memoryUplink(() => undefined);
  const underTest = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([]),
    helloTimeoutMs: 5_000,
    transportFactory: uplink.transportFactory,
  });
  const world = recordingRegistry();
  underTest.useAuthority(world.authority);
  try {
    // No leg was ever admitted for node-away, so a sweep over live legs sees nothing to revoke.
    underTest.closeRevokedLegs(new Map([["node-away", 1]]));
    const afterFirstCommit = world.authority.inspect("node-away").fence;
    assert.equal(afterFirstCommit, 1, "the first commit is itself a generation this machine gained");

    underTest.closeRevokedLegs(new Map([["node-away", 1]]));
    assert.equal(
      world.authority.inspect("node-away").fence,
      afterFirstCommit,
      "a commit that changes nothing raises nothing",
    );

    underTest.closeRevokedLegs(new Map([["node-away", 2]]));
    assert.equal(
      world.authority.inspect("node-away").fence,
      afterFirstCommit + 1,
      "the rotation raised the fence with no leg anywhere in sight",
    );

    underTest.closeRevokedLegs(new Map());
    assert.equal(
      world.authority.inspect("node-away").fence,
      afterFirstCommit + 2,
      "a machine the commit dropped entirely is an authority transition too",
    );
  } finally {
    await underTest.close();
  }
});

function authorityMutationOptions(mutation = true): Readonly<{
  deadline: Deadline;
  mutation: boolean;
}> {
  return { deadline: Deadline.after(1_000, monotonicNowMs), mutation };
}

void test("a start reply observer that throws does not change the reply", async () => {
  const observed: string[] = [];
  const harness = spawnHarness(SPAWN_NODE_ID, {
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
    onStartReply: reply => {
      observed.push(reply.action);
      throw new Error("observer failed");
    },
  });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "revoked" } });
  assert.deepEqual((await harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt"))?.outcome, { kind: "revoked" });
  assert.deepEqual(observed, ["agent.start.attempt"]);
});

async function createdSpawnAuthority(): Promise<Readonly<{
  harness: SpawnHarness;
  pane: Awaited<ReturnType<SpawnHarness["port"]["createPane"]>>;
  caller: AuthorityCaller;
}>> {
  const harness = spawnHarness();
  const pane = await harness.port.createPane(harness.nodeId, "/repo", SPAWN_REQUESTER);
  const caller = harness.authority.evidenceForPane(harness.nodeId, pane.paneId)?.spawnCaller;
  assert.ok(caller);
  return { harness, pane, caller };
}

function grantLeaseAndAcknowledge(
  harness: SpawnHarness,
  caller: AuthorityCaller,
): (event: LeaseTransition) => void {
  let leaseListener: ((event: LeaseTransition) => void) | undefined;
  harness.authority.observeLeases({
    onLeaseEvent: (listener) => {
      leaseListener = listener;
      return () => undefined;
    },
  });
  assert.ok(leaseListener);
  leaseListener({
    kind: "granted",
    key: caller.sessionKey,
    ownerId: caller.ownerId,
    epoch: caller.epoch,
  });
  harness.authority.fenceAcknowledged(harness.nodeId, harness.currentLeg(), {
    type: "connector.fence.ack",
    fence: harness.authority.inspect(harness.nodeId).fence,
    legId: "survivor-control",
    daemonGeneration: 1,
  });
  return leaseListener;
}

void test("a lease holder can close an external pane without create evidence", async () => {
  const { harness, caller } = await createdSpawnAuthority();
  grantLeaseAndAcknowledge(harness, caller);
  const close = harness.authority.dispatch(
    harness.nodeId,
    caller,
    "pane.close",
    { paneId: "externally-created" },
    authorityMutationOptions(),
  );
  assert.equal(close.kind, "dispatched");
  if (close.kind !== "dispatched") {
    throw new Error("lease-holder close must dispatch");
  }
  await close.settled;
});

void test("every mutation that names a pane passes the terminal write check before it is sent", () => {
  // Written out so that a new mutation fails here until someone decides whether it names a pane.
  const namesPane: Readonly<Record<string, boolean>> = {
    "pane.input": true, "agent.prompt": true, "pane.keys": true, "pane.close": true, "pane.resize": true, "terminal.close": true, "terminal.run": true,
    "agent.start": true, "agent.forget": true, "agent.harness.end": true, "agent.rename": true, "agent.parent.set": true, "agent.ticket.set": true,
    "bulk-move.hold": false, "lane.copy": false, "agent.start.attempt": false, "agent.switch": false, "workspace.create": false, "review-round.write": false,
    "app-agent.turn.start": false,
    "app-agent.tool.result": false,
    "app-agent.question.answer": false,
    "app-agent.stop": false,
    "app-agent.purge": false,
    "corpus.write": false, "corpus.approval.save": false, "corpus.promote": false, "corpus.discard": false, "terminal.open": false,
  };
  assert.deepEqual(Object.entries(ACTION_AUTHORITY_TABLE).filter(([, row]) => row.mutation).map(([action]) => action).sort(),
    Object.keys(namesPane).sort());
  const world = acknowledgedRegistry();
  const asked: string[] = [];
  world.authority.usePaneWriteCheck((_nodeId, paneId, ownerId) => { asked.push(`${paneId} ${ownerId}`); return false; });
  const caller = { sessionKey: { nodeId: NODE_ID, sessionId: "s" }, ownerId: "lane-report", epoch: 1 };
  for (const [action, hasPane] of Object.entries(namesPane)) {
    if (!hasPane) continue;
    const outcome = world.authority.dispatch(NODE_ID, caller, action as "pane.input", { paneId: "pane-1", text: "" },
      authorityMutationOptions());
    assert.deepEqual([action, outcome.kind === "refused" && outcome.reason], [action, "not-authorized"]);
  }
  assert.equal(asked.length, Object.values(namesPane).filter(Boolean).length);
  assert.equal(world.dispatches.length, 0);
});

void test("a terminal open or close goes out only under its own operator grant", () => {
  const world = acknowledgedRegistry();
  const caller = { sessionKey: { nodeId: NODE_ID, sessionId: "terminal" }, ownerId: "owner", epoch: 0 };
  for (const action of ["terminal.open", "terminal.close", "terminal.run"] as const) {
    const send = (operatorGrant?: () => boolean) => world.authority.dispatch(NODE_ID, caller, action, { id: "one" } as never,
      { ...authorityMutationOptions(), ...(operatorGrant === undefined ? {} : { operatorGrant }) });
    for (const refused of [send(), send(() => false)]) {
      assert.deepEqual([action, refused.kind === "refused" && refused.reason], [action, "not-authorized"]);
    }
    assert.equal(send(() => true).kind, "dispatched", action);
  }
  assert.equal(world.dispatches.length, 3);
});

void test("a switch end requires the live operator at dispatch and at send", () => {
  let beforeSend: Parameters<AuthorityDispatcherPort["dispatch"]>[3]["beforeSend"];
  const world = acknowledgedRegistry((check) => { beforeSend = check; });
  const caller = { sessionKey: { nodeId: NODE_ID, sessionId: "switch" }, ownerId: "operator", epoch: 0 };
  const send = (operatorGrant?: () => boolean) => world.authority.dispatch(NODE_ID, caller, "agent.switch",
    { step: "end", switchId: "switch-one" }, { ...authorityMutationOptions(),
      ...(operatorGrant === undefined ? {} : { operatorGrant }) });
  for (const refused of [send(), send(() => false)]) {
    assert.equal(refused.kind === "refused" && refused.reason, "not-authorized");
  }
  let live = true;
  assert.equal(send(() => live).kind, "dispatched");
  live = false;
  assert.equal(beforeSend?.(() => undefined), "not-authorized");
});

void test("a lane's lease is granted while an open is unanswered", () => {
  const unresolved: { action: UplinkActionName; fence: number; leaseAuthority?: MutationLeaseAuthority }[] = [];
  let listener: ((event: LeaseTransition) => void) | undefined;
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_node, action, _payload, options) => {
      unresolved.push({ action, fence: options.fence, ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }) });
      return new Promise(() => undefined);
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => unresolved.map((entry, index) => ({ requestId: String(index), ...entry })),
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  const leg = {};
  authority.controlAdmitted(NODE_ID, leg);
  authority.observeLeases({ onLeaseEvent: (next) => { listener = next; return () => undefined; } });
  authority.fenceAcknowledged(NODE_ID, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE_ID).fence, legId: "leg", daemonGeneration: 1 });
  const open = authority.dispatch(NODE_ID, { sessionKey: { nodeId: NODE_ID, sessionId: "terminal" }, ownerId: "operator", epoch: 0 },
    "terminal.open", { id: "one", workingDirectory: "/repo" }, { ...authorityMutationOptions(), operatorGrant: () => true });
  assert.equal(open.kind, "dispatched");
  const fence = authority.inspect(NODE_ID).fence;
  listener!({ kind: "granted", key: { nodeId: NODE_ID, sessionId: "agent" }, ownerId: "lane", epoch: 1 });
  assert.equal(authority.inspect(NODE_ID).fence, fence);
});

void test("pane.input is lease-scoped without an operator grant and needs none but the grant with one", () => {
  const world = acknowledgedRegistry();
  const caller = { sessionKey: { nodeId: NODE_ID, sessionId: "terminal" }, ownerId: "owner", epoch: 0 };
  const send = (operatorGrant?: () => boolean) => world.authority.dispatch(NODE_ID, caller, "pane.input", { paneId: "p1", text: "a" },
    { ...authorityMutationOptions(), ...(operatorGrant === undefined ? {} : { operatorGrant }) });
  for (const refused of [send(), send(() => false)]) {
    assert.equal(refused.kind === "refused" && refused.reason, "not-authorized");
  }
  assert.equal(send(() => true).kind, "dispatched");
  assert.equal(world.dispatches.length, 1);
});
