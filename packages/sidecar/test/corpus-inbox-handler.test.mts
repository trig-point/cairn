import { CorpusApprovalHandler } from "../src/corpus-approval/index.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { parseServerMessage, type ServerMessage } from "@cairn/contract";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
  CorpusInboxEntry,
  CorpusSecretScan,
  UplinkActionName,
} from "@cairn/contract/fleet";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import {
  CorpusInboxHandler,
  type CorpusInboxCaller,
  type CorpusInboxRequest,
} from "../src/corpus-inbox/index.ts";

const CANONICAL_NODE_ID = "office-mac";
const OTHER_NODE_ID = "jetliner";
const OPERATOR: CorpusInboxCaller = { ownerId: "operator@cairn.invalid", operatorAccess: { email: "operator@cairn.invalid", expiresAt: Number.POSITIVE_INFINITY, assertion: "signed" } };
const TOKEN_CLIENT: CorpusInboxCaller = { ownerId: "owner-token-1" };
const FRAME_WAIT_MS = 5_000;
const STAGED = "_inbox/_global/personal/cairn/notes.md";
const INBOX_ACTIONS = ["corpus.inbox", "corpus.promote", "corpus.discard"] as const;

// The inbox refusal reasons, written out here rather than read from the contract.
const inboxRefusals = [
  "entry-not-found",
  "outside-inbox",
  "collision",
  "wipe",
  "stale",
  "research-gate",
  "research-override-stale",
  "secret-detected",
  "secret-scan-failed",
] as const;

const secretScan: CorpusSecretScan = {
  findings: [
    { kind: "GitHub personal access token", where: "text", line: 7, column: null },
    { kind: "credential assignment", where: "frontmatter", line: 3, column: 1 },
    { kind: "GitHub personal access token", where: "path", line: null, column: null },
  ],
  topicProposal: false,
  destinationSha256: "d".repeat(64),
  destinationDisplay: "_global/personal/cairn/‹redacted:GitHub personal access token›.md",
};

function requestFor(action: (typeof INBOX_ACTIONS)[number], nodeId = CANONICAL_NODE_ID): CorpusInboxRequest {
  switch (action) {
    case "corpus.inbox":
      return { type: action, requestId: "inbox-1", nodeId };
    case "corpus.promote":
      return { type: action, requestId: "promote-1", nodeId, stagedRelativePath: STAGED };
    case "corpus.discard":
      return { type: action, requestId: "discard-1", nodeId, stagedRelativePath: STAGED };
  }
}

function world(options: Readonly<{
  capabilities?: readonly UplinkActionName[];
  connected?: boolean;
  maxPendingActions?: number;
  waitForAcknowledgement?: boolean;
  onFrame?: (frame: ConnectorActionRequestFrame) => void;
}> = {}) {
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const frameWaiters: Array<() => void> = [];
  const actionLeg = { nodeId: CANONICAL_NODE_ID, credentialGeneration: 1 };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => actionLeg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      options.onFrame?.(frame);
      frameWaiters.splice(0).forEach((wake) => wake());
      return { sent: true };
    },
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: options.maxPendingActions ?? 4,
  });
  dispatcher.controlAdmitted(actionLeg, [...INBOX_ACTIONS]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  const authorityLeg = {};
  authority.controlAdmitted(CANONICAL_NODE_ID, authorityLeg);
  const acknowledge = () => authority.fenceAcknowledged(CANONICAL_NODE_ID, authorityLeg, {
    type: "connector.fence.ack",
    fence: authority.inspect(CANONICAL_NODE_ID).fence,
    legId: "leg-1",
    daemonGeneration: 1,
  });
  if (!options.waitForAcknowledgement) acknowledge();
  const handler = new CorpusInboxHandler({
    authority,
    canonicalNodeId: CANONICAL_NODE_ID,
    capabilitiesFor: () => options.capabilities ?? INBOX_ACTIONS,
    isConnectedFor: (nodeId) => nodeId === CANONICAL_NODE_ID && (options.connected ?? true),
    callDeadlineMs: 5_000,
  });

  const nextFrame = async (): Promise<ConnectorActionRequestFrame> => {
    const deadline = Date.now() + FRAME_WAIT_MS;
    while (sentFrames.length === 0) {
      if (Date.now() > deadline) {
        throw new Error("no inbox frame was sent before the deadline");
      }
      await new Promise<void>((wake) => {
        frameWaiters.push(wake);
        setTimeout(wake, 50);
      });
    }
    return sentFrames.shift()!;
  };

  const answer = async (
    message: CorpusInboxRequest,
    reply: Partial<ConnectorActionReplyFrame>,
    caller: CorpusInboxCaller = OPERATOR,
  ): Promise<ServerMessage> => {
    const pending = handler.handle(message, caller);
    const frame = await nextFrame();
    dispatcher.replyReceived(actionLeg, {
      type: "connector.action.reply",
      requestId: frame.requestId,
      action: frame.action,
      ...reply,
    } as ConnectorActionReplyFrame);
    const response = await pending;
    assert.equal("researchGate" in response, false);
    return parseServerMessage(response);
  };

  return { answer, handler, nextFrame, sentFrames, dispatcher, actionLeg, authority, acknowledge };
}

function errorOf(message: ServerMessage): Extract<ServerMessage, { type: "error" }> {
  if (message.type !== "error") {
    assert.fail(`expected an error, got ${JSON.stringify(message)}`);
  }
  return message;
}

void test("a socket without an Access identity is refused operator-session-required and nothing is sent", async () => {
  for (const action of INBOX_ACTIONS) {
    const { handler, sentFrames } = world();
    const reply = errorOf(parseServerMessage(await handler.handle(requestFor(action), TOKEN_CLIENT)));
    assert.equal(reply.code, "operator-session-required", action);
    assert.doesNotMatch(reply.message, /lease|owner|epoch/iu);
    // Checked first: the refusal does not reveal whether the node is canonical or connected.
    const elsewhere = errorOf(parseServerMessage(await handler.handle(requestFor(action, OTHER_NODE_ID), TOKEN_CLIENT)));
    assert.equal(elsewhere.code, "operator-session-required", action);
    assert.deepEqual(sentFrames, [], action);
  }
});

void test("each inbox action is routed to the canonical node's connector and its answer crosses typed", async () => {
  const listingEntry: CorpusInboxEntry = {
    stagedRelativePath: STAGED,
    promotesTo: "_global/personal/cairn/notes.md",
    title: "Notes",
    op: "create",
    source: null,
    stagedAt: null,
    updatesPath: null,
    baseSha256: null,
    proposedTopics: [],
    proposedStatus: null,
    clearProposedStatus: false,
    modifiedAt: "2026-09-24T05:00:00.000Z",
    bytes: 7,
    contentSha256: "c".repeat(64),
    diff: null,
    stagedBody: "# Notes",
    stagedBodyTruncated: false,
  };
  const inboxWorld = world();
  assert.deepEqual(
    await inboxWorld.answer(requestFor("corpus.inbox"), { outcome: "ok", result: { outcome: "listed", entries: [listingEntry] } }),
    { type: "corpus.inbox.listing", requestId: "inbox-1", entries: [listingEntry] },
  );

  const promoted = { stagedRelativePath: STAGED, promotesTo: "_global/personal/cairn/notes.md", stagedCleanupFailed: false, lockReleaseFailed: true };
  assert.deepEqual(
    await world().answer(requestFor("corpus.promote"), { outcome: "ok", result: { outcome: "promoted", promoted } }),
    { type: "corpus.promoted", requestId: "promote-1", ...promoted },
  );
  assert.deepEqual(
    await world().answer(requestFor("corpus.discard"), { outcome: "ok", result: { outcome: "discarded", stagedRelativePath: STAGED } }),
    { type: "corpus.discarded", requestId: "discard-1", stagedRelativePath: STAGED },
  );
});

void test("an inbox action aimed at a node that is not canonical is refused typed and nothing is sent", async () => {
  for (const action of INBOX_ACTIONS) {
    const { handler, sentFrames } = world();
    const reply = errorOf(parseServerMessage(await handler.handle(requestFor(action, OTHER_NODE_ID), OPERATOR)));
    assert.equal(reply.code, "not-canonical-machine", action);
    assert.deepEqual(sentFrames, [], action);
  }
});

void test("every inbox refusal keeps its reason and only secret-detected carries findings", async () => {
  for (const refusal of inboxRefusals) {
    const scan = refusal === "secret-detected" ? secretScan : null;
    const reply = errorOf(await world().answer(requestFor("corpus.promote"), {
      outcome: "ok",
      result: { outcome: "inbox-refused", refusal, detail: `refused: ${refusal}`, secretScan: scan },
    }));
    assert.equal(reply.code, "corpus-inbox-refused", refusal);
    assert.equal(reply.corpusInboxRefusal, refusal);
    assert.equal(reply.message, `refused: ${refusal}`);
    assert.equal("researchGate" in reply, false, refusal);
    assert.deepEqual(reply.secretScan, scan ?? undefined, refusal);
  }
});

void test("a write-guard refusal of an inbox action crosses as corpus-write-refused with the guard's reason", async () => {
  const reply = errorOf(await world().answer(requestFor("corpus.discard"), {
    outcome: "ok",
    result: { outcome: "guard-refused", refusal: "root-is-snapshot" },
  }));
  assert.equal(reply.code, "corpus-write-refused");
  assert.equal(reply.corpusWriteRefusal, "root-is-snapshot");
});

void test("a promote or discard the machine never confirmed is delivery-unconfirmed; an unanswered listing is internal", async () => {
  for (const action of INBOX_ACTIONS) {
    const reply = errorOf(await world().answer(requestFor(action), { outcome: "unknown" }));
    assert.equal(reply.code, action === "corpus.inbox" ? "internal" : "delivery-unconfirmed", action);
  }
});

void test("policy saves refused before dispatch have a redacted refusal audit", async () => {
  const refusals: string[] = [];
  const route = new CorpusApprovalHandler({
    authority: new MachineAuthorityRegistry({ sendOnControlLeg: () => assert.fail("unexpected dispatch") }),
    canonicalNodeId: CANONICAL_NODE_ID, epochFor: () => "active", callDeadlineMs: 1_000,
    onRefusal: (event) => refusals.push(event),
  });
  const save = {
    type: "corpus.approval", requestId: "save", nodeId: CANONICAL_NODE_ID, controlEpoch: "stale",
    request: { op: "save", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8", rootId: "a".repeat(64), approvalRequired: false },
  } as const;
  const caller = { ownerId: "owner", signal: new AbortController().signal };
  assert.equal((await route.handle(save, caller)).result.outcome, "operator-session-required");
  assert.equal((await route.handle(save, { ...caller, operatorAccess: OPERATOR.operatorAccess! })).result.outcome, "refused");
  assert.deepEqual(refusals.map((value) => JSON.parse(value) as unknown), [
    { action: "corpus-approval-save-refused", reason: "operator-session-required", nodeId: CANONICAL_NODE_ID, saveId: save.request.saveId, accessIdentity: null },
    { action: "corpus-approval-save-refused", reason: "route-unavailable", nodeId: CANONICAL_NODE_ID, saveId: save.request.saveId, accessIdentity: "operator@cairn.invalid" },
  ]);
});

void test("a full policy queue audits a refused save and still cancels the sent save", async () => {
  const { authority, dispatcher, actionLeg, sentFrames } = world({ maxPendingActions: 1 });
  dispatcher.controlAdmitted(actionLeg, ["corpus.approval.save", "cancel"]);
  const refusals: string[] = [];
  const route = new CorpusApprovalHandler({
    authority, canonicalNodeId: CANONICAL_NODE_ID, epochFor: () => "active", callDeadlineMs: 5_000,
    onRefusal: (event) => refusals.push(event),
  });
  const save = {
    type: "corpus.approval", requestId: "save", nodeId: CANONICAL_NODE_ID, controlEpoch: "active",
    request: { op: "save", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8", rootId: "a".repeat(64), approvalRequired: false },
  } as const;
  const browser = new AbortController();
  const caller = { ...OPERATOR, signal: browser.signal };
  const first = route.handle(save, caller);
  assert.equal((await route.handle({ ...save, requestId: "second" }, caller)).result.outcome, "refused");
  assert.deepEqual(refusals.map((event) => (JSON.parse(event) as { reason: string }).reason), ["pending-set-full"]);
  const sent = sentFrames[0]!;
  browser.abort();
  const cancel = sentFrames[1];
  assert.ok(cancel?.action === "cancel");
  assert.equal(cancel.payload.targetRequestId, sent.requestId);
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", action: "cancel", requestId: cancel.requestId,
    outcome: "ok", result: { targetRequestId: sent.requestId, cancelled: true } });
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", action: "corpus.approval.save", requestId: sent.requestId,
    outcome: "refused", reason: { code: "cancelled" } });
  assert.equal((await first).result.outcome, "refused");
  assert.deepEqual(refusals.map((event) => (JSON.parse(event) as { reason: string }).reason), ["pending-set-full", "cancelled"]);
});

void test("an approval read waits for the connector's first acknowledgement", async () => {
  const sent = Promise.withResolvers<ConnectorActionRequestFrame>();
  const { authority, dispatcher, actionLeg, acknowledge, sentFrames } = world({ waitForAcknowledgement: true, onFrame: sent.resolve });
  dispatcher.controlAdmitted(actionLeg, ["corpus.approval.read"]);
  const route = new CorpusApprovalHandler({
    authority, canonicalNodeId: CANONICAL_NODE_ID, epochFor: () => "active", callDeadlineMs: 5_000, onRefusal: assert.fail,
  });
  const pending = route.handle({ type: "corpus.approval", nodeId: CANONICAL_NODE_ID,
    requestId: "read", controlEpoch: "active", request: { op: "read" } },
  { ...OPERATOR, signal: new AbortController().signal });
  assert.deepEqual(sentFrames, []);
  acknowledge();
  const frame = await Promise.race([sent.promise, pending.then(() => undefined)]);
  assert.ok(frame?.action === "corpus.approval.read");
  const state = { outcome: "state", rootId: "a".repeat(64), approvalRequired: true } as const;
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", requestId: frame.requestId,
    action: "corpus.approval.read", outcome: "ok", result: state });
  assert.deepEqual((await pending).result, state);
});

void test("a local sign-in, which has no assertion, promotes and discards", async () => {
  const local: CorpusInboxCaller = { ownerId: "local-sign-in", operatorAccess: { email: "local operator", expiresAt: Number.POSITIVE_INFINITY } };
  const promoted = { stagedRelativePath: STAGED, promotesTo: "_global/personal/cairn/notes.md", stagedCleanupFailed: false, lockReleaseFailed: false };
  assert.equal((await world().answer(requestFor("corpus.promote"), { outcome: "ok", result: { outcome: "promoted", promoted } }, local)).type, "corpus.promoted");
  assert.equal((await world().answer(requestFor("corpus.discard"), { outcome: "ok", result: { outcome: "discarded", stagedRelativePath: STAGED } }, local)).type, "corpus.discarded");
});
