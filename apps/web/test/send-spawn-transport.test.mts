import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSpawnManagedMessage } from "@cairn/contract";

import { LeaseStateStore, occurrenceLeaseKey } from "../src/features/lease/state.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { ChatTranscriptStore } from "../src/features/chat/transport.ts";
import {
  emptySpawnDraft,
  readStoredSpawnDraft,
  resolveSpawnParentNode,
  SpawnStateStore,
  writeSpawnDraft,
} from "../src/features/spawn/state.ts";
import { spawnErrorNotice } from "../src/features/spawn/statusCopy.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const leaseKey = {
  nodeId: "machine-a",
  sessionId: "session-parent",
} as const;

function createBridgeFixture(
  shouldMarkConnectionLost?: () => boolean,
): {
  bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  leaseStore: LeaseStateStore;
  sentPayloads: string[];
  sendStore: SendStateStore;
  keyboardStore: KeyboardStateStore;
  spawnStore: SpawnStateStore;
  source: LiveFleetSource;
  chatTranscriptStore: ChatTranscriptStore;
} {
  const sentPayloads: string[] = [];
  const source = new LiveFleetSource();
  const chatTranscriptStore = new ChatTranscriptStore();
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("operator");
  leaseStore.beginClaim(leaseKey, "claim-request");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-request",
    sessionId: leaseKey.sessionId,
    ownerId: "operator",
    epoch: 4,
    expiresAt: "2026-09-06T12:05:00.000Z",
  });
  const sendStore = new SendStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  const keyboardStore = new KeyboardStateStore();
  const spawnStore = new SpawnStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  const bridge = createLiveFleetSocketBridge(
    source,
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return true;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
    undefined,
    shouldMarkConnectionLost,
    undefined,
    sendStore,
    spawnStore,
    undefined,
    undefined,
    keyboardStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    chatTranscriptStore,
  );
  return { bridge, leaseStore, sentPayloads, sendStore, keyboardStore, spawnStore, source, chatTranscriptStore };
}

function deliverMessage(
  bridge: ReturnType<typeof createLiveFleetSocketBridge>,
  message: Record<string, unknown>,
): void {
  bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
}

void test("bridge serializes input, prompt, and spawn commands and correlates responses", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendInput(leaseKey, 4, "raw pane input"), true);
  assert.equal(fixture.bridge.sendPrompt(leaseKey, 4, "free-form request"), true);
  const spawnRequestId = fixture.bridge.spawnAgent({
    machine: "machine-a",
    name: "child-agent",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: "parent-agent",
    parentNodeId: null,
    model: "",
    effort: "",
  });
  assert.notEqual(spawnRequestId, null);

  const inputPayload = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  const promptPayload = JSON.parse(fixture.sentPayloads[1] ?? "null") as Record<string, unknown>;
  const spawnPayload = JSON.parse(fixture.sentPayloads[2] ?? "null") as Record<string, unknown>;
  assert.deepEqual(
    {
      type: inputPayload.type,
      nodeId: inputPayload.nodeId,
      sessionId: inputPayload.sessionId,
      epoch: inputPayload.epoch,
      data: inputPayload.data,
    },
    {
      type: "session.input",
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      epoch: 4,
      data: "raw pane input",
    },
  );
  assert.deepEqual(
    {
      type: promptPayload.type,
      nodeId: promptPayload.nodeId,
      sessionId: promptPayload.sessionId,
      epoch: promptPayload.epoch,
      prompt: promptPayload.prompt,
    },
    {
      type: "session.prompt",
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      epoch: 4,
      prompt: "free-form request",
    },
  );
  assert.deepEqual(
    {
      type: spawnPayload.type,
      requestId: spawnPayload.requestId,
      placement: spawnPayload.placement,
      name: spawnPayload.name,
      kind: spawnPayload.kind,
      workingDirectory: spawnPayload.workingDirectory,
      parentAgentId: spawnPayload.parentAgentId,
    },
    {
      type: "agent.spawn.managed",
      requestId: spawnRequestId,
      placement: { mode: "explicit", version: "1", nodeId: "machine-a", startId: fixture.spawnStore.get(spawnRequestId!)?.startId },
      name: "child-agent",
      kind: "codex",
      workingDirectory: "/workspace/project",
      parentAgentId: "parent-agent",
    },
  );
  deliverMessage(fixture.bridge, { type: "agent.spawn.placement", requestId: spawnRequestId, status: "reusable", message: "Machine load too high" });
  assert.equal(spawnErrorNotice(fixture.spawnStore.get(spawnRequestId!)!), "Machine load too high");
  const retryId = fixture.bridge.spawnAgent(emptySpawnDraft, spawnRequestId!);
  assert.equal(fixture.spawnStore.get(retryId!)?.startId, fixture.spawnStore.get(spawnRequestId!)?.startId);

  deliverMessage(fixture.bridge, {
    type: "prompt.accepted",
    requestId: promptPayload.requestId,
    sessionId: leaseKey.sessionId,
    epoch: 4,
    startedBy: "working",
  });
  deliverMessage(fixture.bridge, {
    type: "error",
    requestId: inputPayload.requestId,
    code: "delivery-unconfirmed",
    message: "could not tell",
  });
  deliverMessage(fixture.bridge, {
    type: "agent.spawned",
    requestId: retryId,
    nodeId: "machine-a",
    agentId: "child-agent-id",
    name: "child-agent",
    sessionId: "session-child",
    paneId: "pane-child",
    parentAgentId: "parent-agent",
    occurrenceId: "occurrence-child-agent-id",
  });

  // Test contract corrected because: prompt.accepted is now the prompt's started stage (CAI-2038).
  assert.equal(fixture.sendStore.get(String(promptPayload.requestId))?.status, "started");
  assert.equal(fixture.sendStore.get(String(inputPayload.requestId))?.status, "not-seen");
  assert.equal(fixture.spawnStore.get(retryId!)?.status, "acknowledged");
  assert.equal(fixture.source.snapshot().agents[0]?.liveness, "pending");
});

void test("a send refused for lack of the lease is not reclaimed or resent, and shows Not sent", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendInput(leaseKey, 4, "refused input"), true);
  const firstInput = JSON.parse(fixture.sentPayloads[0] ?? "null") as { requestId: string };
  deliverMessage(fixture.bridge, {
    type: "error",
    requestId: firstInput.requestId,
    code: "no-lease",
    message: "the lease expired before input admission",
  });

  assert.deepEqual(fixture.sentPayloads.map((payload) => (JSON.parse(payload) as { type: string }).type), ["session.input"]);
  assert.equal(fixture.sendStore.get(firstInput.requestId)?.status, "failed");
  assert.equal(fixture.keyboardStore.get(leaseKey), "Not sent");
});

void test("bridge routes printable terminal text through session.input and controls through session.keys", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendKeys(leaseKey, 4, "typed text"), true);
  assert.equal(fixture.bridge.sendKeys(leaseKey, 4, "\r"), true);

  const textPayload = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  const keyPayload = JSON.parse(fixture.sentPayloads[1] ?? "null") as Record<string, unknown>;
  assert.deepEqual(
    {
      type: textPayload.type,
      nodeId: textPayload.nodeId,
      sessionId: textPayload.sessionId,
      epoch: textPayload.epoch,
      data: textPayload.data,
    },
    {
      type: "session.input",
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      epoch: 4,
      data: "typed text",
    },
  );
  assert.deepEqual(
    {
      type: keyPayload.type,
      nodeId: keyPayload.nodeId,
      sessionId: keyPayload.sessionId,
      epoch: keyPayload.epoch,
      data: keyPayload.data,
    },
    {
      type: "session.keys",
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      epoch: 4,
      data: "\r",
    },
  );
});

void test("a typed key is marked as one, and one onData event stays one write however many characters it holds", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendKeys(leaseKey, 4, "Q"), true);
  assert.equal(fixture.bridge.sendKeys(leaseKey, 4, "é日本"), true);
  assert.equal(fixture.bridge.sendKeys(leaseKey, 4, "ab\ncd"), true);
  assert.equal(fixture.bridge.sendInput(leaseKey, 4, "pasted text"), true);

  const payloads = fixture.sentPayloads.map((payload) => JSON.parse(payload) as Record<string, unknown>);
  assert.deepEqual(
    payloads.map((payload) => [payload.type, payload.data, payload.terminalKeystroke]),
    [
      ["session.input", "Q", true],
      ["session.input", "é日本", true],
      ["session.keys", "ab\ncd", undefined],
      ["session.input", "pasted text", undefined],
    ],
  );
});

void test("automatically claims the lease for an acknowledged spawn", () => {
  const fixture = createBridgeFixture();
  const spawnRequestId = fixture.bridge.spawnAgent({
    machine: "machine-a",
    name: "child-agent",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: "parent-agent",
    parentNodeId: null,
    model: "",
    effort: "",
  });
  assert.notEqual(spawnRequestId, null);

  deliverMessage(fixture.bridge, {
    type: "agent.spawned",
    requestId: spawnRequestId,
    nodeId: "machine-a",
    agentId: "child-agent-id",
    name: "child-agent",
    sessionId: "session-child",
    paneId: "pane-child",
    parentAgentId: "parent-agent",
    occurrenceId: "occurrence-child-agent-id",
  });

  const claimPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.equal(claimPayload.type, "lease.claim");
  assert.equal(claimPayload.nodeId, "machine-a");
  assert.equal(claimPayload.sessionId, "session-child");

  deliverMessage(fixture.bridge, {
    type: "lease.granted",
    requestId: claimPayload.requestId,
    nodeId: "machine-a",
    sessionId: "session-child",
    ownerId: "operator",
    epoch: 1,
    expiresAt: "2026-09-06T12:05:00.000Z",
  });

  assert.equal(
    fixture.leaseStore.get({ nodeId: "machine-a", sessionId: "session-child" }).kind,
    "yours",
  );
});

void test("automatically claims an acknowledged starting spawn by occurrence", () => {
  const fixture = createBridgeFixture();
  const spawnRequestId = fixture.bridge.spawnAgent({
    machine: "machine-a",
    name: "starting-agent",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: "parent-agent",
    parentNodeId: null,
    model: "",
    effort: "",
  });
  assert.notEqual(spawnRequestId, null);

  deliverMessage(fixture.bridge, {
    type: "agent.spawned",
    requestId: spawnRequestId,
    nodeId: "machine-a",
    agentId: "starting-agent-id",
    name: "starting-agent",
    sessionId: null,
    paneId: "pane-starting",
    parentAgentId: "parent-agent",
    occurrenceId: "occurrence-starting-agent",
  });

  const claimPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.deepEqual(
    {
      type: claimPayload.type,
      requestId: claimPayload.requestId,
      nodeId: claimPayload.nodeId,
      occurrenceId: claimPayload.occurrenceId,
      sessionId: claimPayload.sessionId,
    },
    {
      type: "lease.claim",
      requestId: claimPayload.requestId,
      nodeId: "machine-a",
      occurrenceId: "occurrence-starting-agent",
      sessionId: undefined,
    },
  );

  deliverMessage(fixture.bridge, {
    type: "lease.granted",
    requestId: claimPayload.requestId,
    nodeId: "machine-a",
    occurrenceId: "occurrence-starting-agent",
    ownerId: "operator",
    epoch: 1,
    expiresAt: "2026-09-06T12:05:00.000Z",
  });

  assert.equal(
    fixture.leaseStore.get(occurrenceLeaseKey("machine-a", "occurrence-starting-agent", "starting-agent-id")).kind,
    "yours",
  );
});

void test("bridge sends occurrence.keys only after the occurrence lease is held", () => {
  const fixture = createBridgeFixture();
  const occurrenceKey = occurrenceLeaseKey(
    "machine-a",
    "occurrence-starting",
    "agent-starting",
  );
  fixture.source.receive({
    type: "agent.feed.status",
    nodeId: occurrenceKey.nodeId,
    status: "feed-available",
    actionCapabilities: ["pane.keys"],
  });
  assert.equal(fixture.bridge.sendKeys(occurrenceKey, 1, "before-claim"), false);

  assert.equal(fixture.bridge.claimLease(occurrenceKey), true);
  const claimPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  deliverMessage(fixture.bridge, {
    type: "lease.granted",
    requestId: claimPayload.requestId,
    nodeId: occurrenceKey.nodeId,
    occurrenceId: occurrenceKey.occurrenceId,
    ownerId: "operator",
    epoch: 1,
    expiresAt: "2026-09-06T12:05:00.000Z",
  });

  assert.equal(fixture.bridge.sendKeys(occurrenceKey, 1, "\x1b[B"), true);
  const keysPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.deepEqual({
    type: keysPayload.type,
    nodeId: keysPayload.nodeId,
    agentId: keysPayload.agentId,
    occurrenceId: keysPayload.occurrenceId,
    sessionId: keysPayload.sessionId,
    epoch: keysPayload.epoch,
    data: keysPayload.data,
  }, {
    type: "occurrence.keys",
    nodeId: "machine-a",
    agentId: "agent-starting",
    occurrenceId: "occurrence-starting",
    sessionId: undefined,
    epoch: 1,
    data: "\x1b[B",
  });
});

void test("CAI-1863 repro: a stored parent hidden by the none option is not submitted", () => {
  const fixture = createBridgeFixture();
  const storage = {
    value: null as string | null,
    getItem: () => storage.value,
    setItem: (_key: string, value: string): void => {
      storage.value = value;
    },
    removeItem: (): void => {
      storage.value = null;
    },
  };
  const storedDraft = {
    ...emptySpawnDraft,
    machine: "machine-a",
    name: "child-agent",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: "stale-parent",
    parentNodeId: null,
    model: "",
    effort: "",
  };
  writeSpawnDraft(storedDraft, storage);
  const restoredDraft = { ...emptySpawnDraft, ...readStoredSpawnDraft(storage) };
  const currentSnapshot: FleetSnapshot = {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
  const resolvedParent = resolveSpawnParentNode(restoredDraft, currentSnapshot);
  if (resolvedParent.kind !== "none") {
    throw new Error(`Expected a stale parent to resolve to none, got ${resolvedParent.kind}`);
  }

  const requestId = fixture.bridge.spawnAgent(resolvedParent.draft);
  assert.notEqual(requestId, null);
  const payload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;

  assert.equal(payload.parentAgentId, null);
  assert.equal(payload.parentNodeId, undefined);
});

void test("CAI-1863: a resolved parent machine travels on the spawn request", () => {
  const fixture = createBridgeFixture();
  const draft = {
    ...emptySpawnDraft,
    machine: "jetliner",
    name: "cross-machine-child",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: "term_mac_orch",
    parentNodeId: "mac",
    model: "",
    effort: "",
  };
  const requestId = fixture.bridge.spawnAgent(draft);
  assert.notEqual(requestId, null);
  const payload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;

  assert.deepEqual(
    {
      type: payload.type,
      nodeId: (payload.placement as AgentSpawnManagedMessage["placement"] & { nodeId: string }).nodeId,
      parentAgentId: payload.parentAgentId,
      parentNodeId: payload.parentNodeId,
    },
    {
      type: "agent.spawn.managed",
      nodeId: "jetliner",
      parentAgentId: "term_mac_orch",
      parentNodeId: "mac",
    },
  );
});

void test("automatic spawn confirms changed routes and retries a lost result under the same start ID", () => {
  const { bridge, source, spawnStore, sentPayloads } = createBridgeFixture();
  const draft = { ...emptySpawnDraft, name: "placed-lane", kind: "codex", workingDirectory: "project" };
  const latest = () => JSON.parse(sentPayloads.at(-1)!) as AgentSpawnManagedMessage;
  bridge.spawnAgent(draft);
  const preview = latest();
  assert.deepEqual(preview.placement, { mode: "automatic", version: "1", startId: preview.placement.startId });
  const respond = (requestId: string, facts: object) => deliverMessage(bridge, { type: "agent.spawn.placement", requestId, ...facts });
  const offer = { nodeId: "machine-a", startId: preview.placement.startId, kind: draft.kind, route: { label: "Own login", revision: "a".repeat(64) } };
  respond(preview.requestId, { status: "confirm", offer });
  assert.equal(sentPayloads.length, 1);
  bridge.spawnAgent(draft, preview.requestId);
  const confirmed = latest();
  assert.deepEqual(confirmed.placement.confirmation, offer);
  const changed = { ...offer, route: { label: "New account", revision: "b".repeat(64) } };
  respond(confirmed.requestId, { status: "confirm", offer: changed });
  assert.equal(sentPayloads.length, 2);
  bridge.spawnAgent(draft, confirmed.requestId);
  const dispatched = latest();
  assert.deepEqual(dispatched.placement.confirmation, changed);
  spawnStore.markConnectionLost();
  bridge.spawnAgent({ ...draft, workingDirectory: "other" }, dispatched.requestId);
  const retry = latest();
  assert.notEqual(retry.requestId, dispatched.requestId);
  assert.deepEqual(retry, { ...dispatched, requestId: retry.requestId });
  const result = { nodeId: offer.nodeId, agentId: "agent", name: draft.name, sessionId: null, paneId: "pane", occurrenceId: "occurrence", parentAgentId: null };
  respond(retry.requestId, { status: "replay", nodeId: result.nodeId, result });
  assert.equal(spawnStore.get(retry.requestId)?.spawnedAgent?.occurrenceId, result.occurrenceId);
  assert.ok(source.snapshot().agents.some((agent) => agent.occurrenceId === result.occurrenceId));
  assert.equal((JSON.parse(sentPayloads.at(-1)!) as { type: string }).type, "lease.claim");
});

void test("only settled placement replies release the current start ID", () => {
  const { bridge, spawnStore, sentPayloads } = createBridgeFixture();
  const draft = { ...emptySpawnDraft, machine: "machine-a", name: "placed-lane", kind: "codex", workingDirectory: "project" };
  const respond = (requestId: string, facts: object) => deliverMessage(bridge, { type: "agent.spawn.placement", requestId, ...facts });
  const firstId = bridge.spawnAgent(draft)!;
  const startId = spawnStore.get(firstId)!.startId!;
  const offer = { nodeId: draft.machine, startId, kind: draft.kind, route: { label: "Own login", revision: "a".repeat(64) } };
  assert.equal(bridge.spawnAgent(draft), null);
  assert.equal(bridge.spawnAgent(draft, firstId), null);
  respond(firstId, { status: "confirm", offer: { ...offer, nodeId: "other-node" } });
  assert.equal(spawnStore.get(firstId)?.status, "unknown");
  assert.equal(spawnStore.discardPreview(firstId), false);
  const previewId = bridge.spawnAgent(draft, firstId)!;
  respond(previewId, { status: "confirm", offer });
  const dispatchId = bridge.spawnAgent(draft, previewId)!;
  respond(dispatchId, { status: "consumed", message: "workspace.create is unresolved" });
  assert.equal(spawnStore.get(dispatchId)?.status, "unknown");
  assert.equal(
    spawnErrorNotice(spawnStore.get(dispatchId)!),
    "workspace.create is unresolved. Couldn't confirm the start. Check the fleet list before trying again.",
  );
  assert.equal(bridge.spawnAgent(draft), null);
  const replayId = bridge.spawnAgent(draft, dispatchId)!;
  const wrongResult = { nodeId: "other-node", name: draft.name, agentId: "agent", sessionId: null, paneId: "pane", occurrenceId: "occurrence", parentAgentId: null };
  respond(replayId, { status: "replay", nodeId: wrongResult.nodeId, result: wrongResult });
  assert.equal(spawnStore.get(replayId)?.status, "unknown");
  const settledId = bridge.spawnAgent(draft, replayId)!;
  respond(settledId, { status: "replay", nodeId: draft.machine, message: "Start no longer pending" });
  assert.equal(spawnStore.get(settledId)?.status, "unknown");
  assert.equal(bridge.spawnAgent(draft), null);
  const releasedId = bridge.spawnAgent(draft, settledId)!;
  assert.equal(spawnStore.get(releasedId)?.startId, startId);
  respond(releasedId, { status: "reusable", nodeId: draft.machine, message: "Previous start released" });
  assert.equal(spawnErrorNotice(spawnStore.get(releasedId)!), "Previous start released");
  assert.equal(spawnStore.discardPreview(releasedId), true);
  const nextId = bridge.spawnAgent(draft)!;
  assert.notEqual(spawnStore.get(nextId)?.startId, startId);
  assert.equal(sentPayloads.length, 7);
  spawnStore.reset();
  assert.equal(spawnStore.activeRequestId, null);
});

void test("bridge holds occurrence.keys until the machine fence capability is acknowledged", () => {
  const fixture = createBridgeFixture();
  const occurrenceKey = occurrenceLeaseKey("machine-a", "occurrence-held", "agent-held");
  fixture.source.receive({
    type: "agent.feed.status",
    nodeId: occurrenceKey.nodeId,
    status: "feed-available",
    actionCapabilities: ["pane.read"],
  });
  assert.equal(fixture.bridge.claimLease(occurrenceKey), true);
  const claimPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  deliverMessage(fixture.bridge, {
    type: "lease.granted",
    requestId: claimPayload.requestId,
    nodeId: occurrenceKey.nodeId,
    occurrenceId: occurrenceKey.occurrenceId,
    ownerId: "operator",
    epoch: 1,
    expiresAt: "2026-09-06T12:05:00.000Z",
  });
  const sentBeforePrompt = fixture.sentPayloads.length;

  assert.equal(fixture.bridge.sendKeys(occurrenceKey, 1, "held prompt\r"), true);
  assert.equal(fixture.sentPayloads.length, sentBeforePrompt);

  fixture.source.receive({
    type: "agent.feed.status",
    nodeId: occurrenceKey.nodeId,
    status: "feed-available",
    actionCapabilities: ["pane.read", "pane.keys"],
  });

  assert.equal(fixture.sentPayloads.length, sentBeforePrompt + 1);
  const deliveredPayload = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.deepEqual({
    type: deliveredPayload.type,
    nodeId: deliveredPayload.nodeId,
    occurrenceId: deliveredPayload.occurrenceId,
    data: deliveredPayload.data,
  }, {
    type: "occurrence.keys",
    nodeId: occurrenceKey.nodeId,
    occurrenceId: occurrenceKey.occurrenceId,
    data: "held prompt\r",
  });
  deliverMessage(fixture.bridge, {
    type: "keys.accepted",
    requestId: deliveredPayload.requestId,
    nodeId: occurrenceKey.nodeId,
    occurrenceId: occurrenceKey.occurrenceId,
    deliveryNote: "Prompt accepted; submission confirmation was skipped: pane unavailable",
  });
  assert.deepEqual(fixture.sendStore.list(occurrenceKey.nodeId, occurrenceKey.sessionId), [{
    id: deliveredPayload.requestId,
    requestId: deliveredPayload.requestId,
    kind: "prompt",
    nodeId: occurrenceKey.nodeId,
    sessionId: occurrenceKey.sessionId,
    occurrenceId: occurrenceKey.occurrenceId,
    text: "held prompt",
    sentAt: "2026-09-06T12:00:00.000Z",
    // Test contract corrected because: keys.accepted is the delivered stage of a starting agent's
    // prompt, not a sighting of it (CAI-2038).
    status: "delivered",
    deliveryNote: "Prompt accepted; submission confirmation was skipped: pane unavailable",
  }]);
});

void test("bridge refuses input and prompt commands without the current lease", () => {
  const fixture = createBridgeFixture();
  const unleasedKey = { nodeId: "machine-a", sessionId: "session-other" };

  assert.equal(fixture.bridge.sendInput(unleasedKey, 4, "raw pane input"), false);
  assert.equal(fixture.bridge.sendPrompt(unleasedKey, 4, "free-form request"), false);
  assert.equal(fixture.sentPayloads.length, 0);
  assert.equal(fixture.sendStore.list(unleasedKey.nodeId, unleasedKey.sessionId).length, 0);
});

void test("returns a tracked spawn request id when the local send fails", () => {
  const source = new LiveFleetSource();
  const spawnStore = new SpawnStateStore({ now: () => "2026-09-06T12:00:00.000Z" });
  const bridge = createLiveFleetSocketBridge(
    source,
    {
      sendRef: { current: (): boolean => false },
      closeForReconnectRef: { current: (): void => undefined },
    },
    new LeaseStateStore(),
    undefined,
    undefined,
    undefined,
    new SendStateStore(),
    spawnStore,
  );

  const requestId = bridge.spawnAgent({
    machine: "machine-a",
    name: "child-agent",
    kind: "codex",
    workingDirectory: "/workspace/project",
    parentAgentId: null,
    parentNodeId: null,
    model: "",
    effort: "",
  });

  assert.notEqual(requestId, null);
  assert.equal(spawnStore.get(requestId ?? "")?.status, "unknown");
});

void test("each tab and each reload gives a prompt its own delivery ID, and a transcript page received by the socket settles it with no chat open", () => {
  const texts = ["same text", "same text"];
  const tabs = [createBridgeFixture(), createBridgeFixture(), createBridgeFixture()];
  const ids = tabs.flatMap(({ bridge, sentPayloads }) => {
    for (const text of texts) assert.equal(bridge.sendPrompt(leaseKey, 4, text), true);
    return sentPayloads.map((payload) => (JSON.parse(payload) as { requestId: string }).requestId);
  });
  assert.equal(new Set(ids).size, 6);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/u);
  const [first, second] = ids as [string, string];
  for (const { bridge } of tabs) {
    deliverMessage(bridge, { type: "transcript.page", requestId: "read-elsewhere", ...leaseKey, cursor: "c1", reachedEnd: true, items: [
      { kind: "you", itemId: "record", revision: 1, recordedAt: null, text: "same text", clip: { clipped: false }, abandoned: false, sends: [second] },
    ] });
  }
  assert.deepEqual(tabs.map(({ sendStore }) => sendStore.list(leaseKey.nodeId, leaseKey.sessionId).map(({ id, status }) => [id === first || id === second, status])),
    [[[true, "sent"], [true, "seen"]], [[false, "sent"], [false, "sent"]], [[false, "sent"], [false, "sent"]]]);
});

void test("an abandoned transcript page does not mark a sent prompt as seen", () => {
  const { bridge, sendStore, sentPayloads, chatTranscriptStore } = createBridgeFixture();
  assert.equal(bridge.sendPrompt(leaseKey, 4, "hello"), true);
  const sendId = (JSON.parse(sentPayloads[0] ?? "null") as { requestId: string }).requestId;
  chatTranscriptStore.begin("read-lost", { ...leaseKey, vendor: "claude", direction: "after", limit: 50 }, () => undefined);
  chatTranscriptStore.abandon("read-lost", true);
  const latePage = (requestId: string) => ({ type: "transcript.page", requestId, ...leaseKey, cursor: "c1", reachedEnd: true, items: [
    { kind: "you", itemId: "rec-1", revision: 1, recordedAt: null, text: "hello", clip: { clipped: false }, abandoned: false, sends: [sendId] },
  ] });
  deliverMessage(bridge, latePage("read-lost"));
  assert.equal(sendStore.list(leaseKey.nodeId, leaseKey.sessionId)[0]?.status, "sent");
  chatTranscriptStore.begin("read-left", { ...leaseKey, vendor: "claude", direction: "after", limit: 50 }, () => undefined);
  chatTranscriptStore.abandon("read-left");
  deliverMessage(bridge, latePage("read-left"));
  assert.equal(sendStore.list(leaseKey.nodeId, leaseKey.sessionId)[0]?.status, "seen");
});
