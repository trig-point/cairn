import assert from "node:assert/strict";
import test from "node:test";
import type { MonotonicClock } from "@cairn/herdr-client";
import type { AgentForgetMessage, CorpusDiscardMessage, CorpusInboxMessage, CorpusPromoteMessage } from "@cairn/contract";
import type { ConnectorActionRequestFrame, UplinkActionName } from "@cairn/contract/fleet";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort, type LeaseEventSource } from "../src/connector-uplink/machine-authority.ts";
import { AgentForgetHandler } from "../src/forget/index.ts";
import { CorpusWriteHandler } from "../src/corpus-write/index.ts";
import { CorpusInboxHandler } from "../src/corpus-inbox/index.ts";
import type { FenceReadinessTimer } from "../src/connector-uplink/fence-readiness.ts";

const NODE_ID = "fence-corpus-node";
const AUTHORITY_LEG = {};
const CORPUS_WRITE_ACTION = "corpus.write" satisfies UplinkActionName;
const ACTIONS = ["agent.forget", CORPUS_WRITE_ACTION, "corpus.promote", "corpus.discard"] as const;
type TargetAction = typeof ACTIONS[number];

function leaseSource(): Readonly<{ source: LeaseEventSource; grant(): void }> {
  const listeners = new Set<Parameters<LeaseEventSource["onLeaseEvent"]>[0]>();
  let epoch = 0;
  return {
    source: { onLeaseEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    grant: () => {
      epoch += 1;
      for (const listener of listeners) {
        listener({ kind: "granted", key: { nodeId: NODE_ID, sessionId: "lease-session" }, ownerId: "browser", epoch });
      }
    },
  };
}

function testWorld(options: Readonly<{ callDeadlineMs?: number; clock?: MonotonicClock; timer?: FenceReadinessTimer }> = {}) {
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const fenceFrames: number[] = [];
  const frameWaiters: Array<() => void> = [];
  const fenceWaiters: Array<() => void> = [];
  const actionLeg = { nodeId: NODE_ID, credentialGeneration: 1 };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => actionLeg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      frameWaiters.splice(0).forEach((wake) => wake());
      return { sent: true };
    },
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: 8,
  });
  dispatcher.controlAdmitted(actionLeg, [...ACTIONS, "corpus.inbox"]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: (_nodeId, frame) => {
      fenceFrames.push(frame.fence);
      fenceWaiters.splice(0).forEach((wake) => wake());
      return true;
    },
  });
  authority.controlAdmitted(NODE_ID, AUTHORITY_LEG);
  authority.fenceAcknowledged(NODE_ID, AUTHORITY_LEG, {
    type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence,
    legId: "leg-1",
    daemonGeneration: 1,
  });
  fenceFrames.length = 0;
  let acknowledged = true;
  const capabilitiesFor = (): readonly UplinkActionName[] => acknowledged ? ACTIONS : ["corpus.inbox"];
  const lease = leaseSource();
  authority.observeLeases(lease.source);
  lease.grant();
  const timer = options.timer;
  // A loaded runner can exhaust a real deadline before the injected timer is armed.
  const clock = options.clock ?? (() => 0);
  const callDeadlineMs = options.callDeadlineMs ?? 5_000;
  const forget = new AgentForgetHandler({
    authority,
    feed: { lookupKillTarget: () => ({ occurrenceId: "occ-1", paneId: "pane-1", sessionId: undefined, stateChangeSeq: 3, generation: 1, announced: true, terminalId: "agent-1", agentStatus: "unknown" }) },
    capabilitiesFor,
    isConnectedFor: () => true,
    callDeadlineMs,
    clock,
    ...(timer === undefined ? {} : { timer }),
  });
  const write = new CorpusWriteHandler({
    authority,
    canonicalNodeId: NODE_ID,
    capabilitiesFor,
    isConnectedFor: () => true,
    callDeadlineMs,
    clock,
    ...(timer === undefined ? {} : { timer }),
  });
  const inbox = new CorpusInboxHandler({
    authority,
    canonicalNodeId: NODE_ID,
    capabilitiesFor,
    isConnectedFor: () => true,
    callDeadlineMs,
    clock,
    ...(timer === undefined ? {} : { timer }),
  });
  const requests: Record<TargetAction, () => Promise<unknown>> = {
    "agent.forget": () => forget.handle({ type: "agent.forget", requestId: "forget-1", nodeId: NODE_ID, agentId: "agent-1", occurrenceId: "occ-1", paneId: "pane-1" } satisfies AgentForgetMessage, "browser"),
    [CORPUS_WRITE_ACTION]: () => write.relay("member", {
      type: "connector.corpus.write", requestId: "write-1", operationId: "caller:operation-001", canonicalNodeId: NODE_ID,
      payload: { kind: "write", relativePath: "notes.md", content: "notes" },
    }),
    "corpus.promote": () => inbox.handle({ type: "corpus.promote", requestId: "promote-1", nodeId: NODE_ID, stagedRelativePath: "_inbox/notes.md" } satisfies CorpusPromoteMessage, { ownerId: "browser", operatorAccess: { email: "operator@example.invalid", expiresAt: Number.POSITIVE_INFINITY, assertion: "signed" } }),
    "corpus.discard": () => inbox.handle({ type: "corpus.discard", requestId: "discard-1", nodeId: NODE_ID, stagedRelativePath: "_inbox/notes.md" } satisfies CorpusDiscardMessage, { ownerId: "browser", operatorAccess: { email: "operator@example.invalid", expiresAt: Number.POSITIVE_INFINITY, assertion: "signed" } }),
  };
  const inboxRead = (): Promise<unknown> => inbox.handle({ type: "corpus.inbox", requestId: "inbox-1", nodeId: NODE_ID } satisfies CorpusInboxMessage, { ownerId: "browser", operatorAccess: { email: "operator@example.invalid", expiresAt: Number.POSITIVE_INFINITY, assertion: "signed" } });
  const waitFor = async (waiters: Array<() => void>, predicate: () => boolean): Promise<void> => {
    while (!predicate()) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const startLeaseChange = (): void => {
    acknowledged = false;
    authority.credentialGenerationChanged([NODE_ID]);
  };
  const acknowledgeCurrentFence = (): void => {
    acknowledged = true;
    authority.fenceAcknowledged(NODE_ID, AUTHORITY_LEG, {
      type: "connector.fence.ack",
      fence: authority.inspect(NODE_ID).fence,
      legId: "leg-1",
      daemonGeneration: 1,
    });
  };
  const nextFrame = async (): Promise<ConnectorActionRequestFrame> => {
    await waitFor(frameWaiters, () => sentFrames.length > 0);
    const frame = sentFrames.shift();
    assert.notEqual(frame, undefined);
    return frame;
  };
  const replyUnsupported = (frame: ConnectorActionRequestFrame): void => {
    dispatcher.replyReceived(actionLeg, {
      type: "connector.action.reply",
      requestId: frame.requestId,
      action: frame.action,
      outcome: "unsupported",
      reason: { code: "unsupported-action" },
    });
  };
  const nextFence = async (): Promise<number> => {
    await waitFor(fenceWaiters, () => fenceFrames.length > 0);
    const fence = fenceFrames.shift();
    assert.notEqual(fence, undefined);
    return fence;
  };
  return { acknowledgeCurrentFence, inboxRead, nextFence, nextFrame, requests, replyUnsupported, sentFrames, startLeaseChange };
}

for (const action of ACTIONS) {
  void test(`${action} waits for the current lease fence before checking capability and dispatch`, async () => {
    const target = testWorld();
    target.startLeaseChange();
    const pending = target.requests[action]();
    let didAnswer = false;
    void pending.then(() => { didAnswer = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(didAnswer, false);
    assert.deepEqual(target.sentFrames, []);
    target.acknowledgeCurrentFence();
    const frame = await target.nextFrame();
    assert.equal(frame.action, action);
    target.replyUnsupported(frame);
    const reply = await pending;
    assert.notEqual(reply && typeof reply === "object" && "code" in reply ? reply.code : undefined, "not-implemented");
  });
}
