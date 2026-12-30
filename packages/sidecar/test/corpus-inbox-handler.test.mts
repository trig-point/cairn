import { personCheckContentDigest, type PersonWriteCheck } from "../src/person-check-http.ts";
import { CorpusApprovalHandler } from "../src/corpus-approval/index.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createCorpusApprovalWriter, type CorpusApprovalPort } from "@cairn/connector/corpus-approval";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { PUBLISH_POLICY_FILENAME } from "@cairn/corpus-core";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { parseServerMessage, personCheckContent, PERSON_CHECK_REFUSED, SWITCH_CORPUS_APPROVAL, type CorpusApprovalMessage, type ServerMessage } from "@cairn/contract";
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
    trySend: (_leg, frame, beforeSend) => {
      const refusal = beforeSend?.();
      if (refusal !== undefined) return { sent: false, reason: refusal };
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

const localState = { outcome: "state", rootId: "a".repeat(64), approvalRequired: true } as const;
const localRead = {
  type: "corpus.approval", requestId: "read", nodeId: CANONICAL_NODE_ID, controlEpoch: "host-epoch", request: { op: "read" },
} as const;
const localCaller = () => ({
  ownerId: "local-sign-in", signal: new AbortController().signal,
  operatorAccess: { email: "local operator", expiresAt: Number.POSITIVE_INFINITY },
});

function localRoute(writer: CorpusApprovalPort, authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => assert.fail("unexpected dispatch") }), requirePerson = false) {
  let now = 0;
  const timers = new Set<() => void>();
  const diagnostics: unknown[] = [];
  const refusals: string[] = [];
  const route = new CorpusApprovalHandler({
    authority, canonicalNodeId: CANONICAL_NODE_ID,
    epochFor: (nodeId) => nodeId === CANONICAL_NODE_ID ? localRead.controlEpoch : undefined,
    callDeadlineMs: 100, local: { writer, requirePerson, onDiagnostic: (error) => diagnostics.push(error) },
    clock: () => now,
    timer(callback, delay) {
      assert.equal(delay, 100);
      timers.add(callback);
      return () => { timers.delete(callback); };
    },
    onRefusal: (event) => refusals.push(event),
  });
  const save = (rootId = localState.rootId): CorpusApprovalMessage => ({
    ...localRead, requestId: "save", request: { op: "save", saveId: randomUUID(), rootId, approvalRequired: false },
  });
  const expire = () => {
    now += 100;
    for (const callback of timers) callback();
  };
  return { route, save, diagnostics, refusals, timers, expire };
}

function refusalReason(event: string): string {
  const parsed: unknown = JSON.parse(event);
  assert.ok(typeof parsed === "object" && parsed !== null && "reason" in parsed && typeof parsed.reason === "string");
  return parsed.reason;
}

const readyWriter: CorpusApprovalPort = {
  read: (_payload, check) => Promise.resolve().then(() => {
    check();
    return localState;
  }),
  save: (payload, check, accept) => Promise.resolve().then(() => {
    check();
    accept();
    return { ...localState, approvalRequired: payload.approvalRequired };
  }),
};

void test("local approval saves without a connector", async () => {
  const { route, save, timers } = localRoute(readyWriter);
  assert.deepEqual((await route.handle(save(), localCaller())).result, { ...localState, approvalRequired: false });
  assert.equal(timers.size, 0);
});

void test("local approval bypasses a connector offering approval while its fence is pending", async () => {
  const { authority, dispatcher, actionLeg, sentFrames } = world({ waitForAcknowledgement: true });
  dispatcher.controlAdmitted(actionLeg, ["corpus.approval.save"]);
  const { route, save } = localRoute(readyWriter, authority);
  assert.deepEqual((await route.handle(save(), localCaller())).result, { ...localState, approvalRequired: false });
  assert.deepEqual(sentFrames, []);
});

void test("local approval rejects a passphrase alone, a different node, and a stale host epoch", async () => {
  const writer = { ...readyWriter, save: () => Promise.reject(new Error("Unexpected policy change")) };
  const { route, save, refusals } = localRoute(writer);
  const caller = localCaller();
  assert.equal((await route.handle(save(), { ownerId: caller.ownerId, signal: caller.signal })).result.outcome, "operator-session-required");
  assert.equal((await route.handle({ ...save(), nodeId: OTHER_NODE_ID }, caller)).result.outcome, "refused");
  assert.equal((await route.handle({ ...save(), controlEpoch: "previous-host" }, caller)).result.outcome, "refused");
  assert.deepEqual(refusals.map(refusalReason), ["operator-session-required", "not-canonical-machine", "route-unavailable"]);
});

void test("local approval refuses an expired sign-in before and inside the writer", async () => {
  const caller = localCaller();
  const { route, save, refusals } = localRoute({
    ...readyWriter,
    save: (_payload, check) => Promise.resolve().then(() => {
      caller.operatorAccess.expiresAt = 0;
      check();
      assert.fail("expired sign-in reached the write");
    }),
  });
  assert.equal((await route.handle(save(), caller)).result.outcome, "operator-session-required");
  assert.equal((await route.handle(save(), caller)).result.outcome, "operator-session-required");
  assert.equal(refusals.length, 2);
});

void test("local approval maps a refused or audit-failed save to sign-in required after expiry", async () => {
  for (const outcome of ["refused", "audit-failed"] as const) {
    const caller = localCaller();
    const { route, save, refusals } = localRoute({
      ...readyWriter,
      save: (_payload, check) => Promise.resolve().then(() => {
        check();
        caller.operatorAccess.expiresAt = 0;
        return { outcome };
      }),
    });
    assert.deepEqual((await route.handle(save(), caller)).result, { outcome: "operator-session-required" });
    assert.equal(refusals.length, 1);
  }
});

void test("local approval audits an audit-failed save with a live sign-in", async () => {
  const { route, save, refusals } = localRoute({
    ...readyWriter,
    save: () => Promise.resolve({ outcome: "audit-failed" }),
  });
  assert.deepEqual((await route.handle(save(), localCaller())).result, { outcome: "audit-failed" });
  assert.deepEqual(refusals.map(refusalReason), ["audit-failed"]);
});

void test("local approval checks the connection again inside a save", async () => {
  const connection = new AbortController();
  const { route, save } = localRoute({
    ...readyWriter,
    save: (_payload, check) => Promise.resolve().then(() => {
      connection.abort();
      check();
      assert.fail("disconnected browser reached the write");
    }),
  });
  assert.deepEqual((await route.handle(save(), { ...localCaller(), signal: connection.signal })).result,
    { outcome: "refused", reason: "Approval request is no longer current" });
});

void test("local approval preserves completed and unknown saves after sign-in expiry", async () => {
  for (const expected of [localState, { outcome: "unknown" } as const]) {
    const caller = localCaller();
    const { route, save } = localRoute({
      ...readyWriter,
      save: (_payload, check, accept) => Promise.resolve().then(() => {
        check();
        accept();
        caller.operatorAccess.expiresAt = 0;
        return expected;
      }),
    });
    assert.deepEqual((await route.handle(save(), caller)).result, expected);
  }
});

void test("an accepted corpus save keeps its unknown outcome after person authorization expires", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-approval-guard-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const staged = join(directory, "policy.tmp");
  const target = join(directory, PUBLISH_POLICY_FILENAME);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  for (const writerThrows of [true, false]) {
    let attempts = 0;
    const windows = createWindowsConfigWriteOperations(args => {
      const script = readFileSync(args.at(-1)!, "utf8");
      if (script.includes("# cairn-operation: native-file-replace")) {
        attempts += 1;
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "Unexpected policy move" });
      }
      return Promise.resolve({ exitCode: 0, stdout: 'cairn-private-publication:{"status":"secured","identity":"1:2:3"}\n', stderr: "" });
    });
    await windows.writeNewFile(staged, "new policy");
    let live = true;
    let failure: unknown;
    const { route, save } = localRoute({
      ...readyWriter,
      async save(_payload, check, accept) {
        check();
        accept();
        live = false;
        Object.defineProperty(process, "platform", { value: "win32" });
        try { await windows.commitWithoutReplacing(staged, target); }
        catch (error) {
          failure = error;
          if (writerThrows) throw error;
          return { outcome: "unknown" };
        } finally {
          Object.defineProperty(process, "platform", platform);
        }
        return assert.fail("expired answer reached the policy write");
      },
    }, undefined, true);
    const message = save();
    assert.equal(message.request.op, "save");
    const { nodeId, controlEpoch, request: { saveId, rootId, approvalRequired } } = message;
    let intent: { action: string; content: string } | undefined;
    const caller: Parameters<CorpusApprovalHandler["handle"]>[1] = {
      ...localCaller(),
      personWriteCheck: async (action, content, _proof, write) => {
        intent = { action, content };
        await write(() => live);
        return { outcome: "verified" };
      },
    };
    assert.deepEqual((await route.handle(message, caller)).result, { outcome: "unknown" });
    assert.deepEqual(intent, {
      action: SWITCH_CORPUS_APPROVAL,
      content: createHash("sha256").update(personCheckContent({ nodeId, controlEpoch, saveId, rootId, approvalRequired })).digest("hex"),
    });
    assert.equal(attempts, 0);
    assert.ok(failure instanceof Error && failure.message.includes(PERSON_CHECK_REFUSED));
  }
});

void test("local approval catches errors and passes refusal reasons through", async () => {
  const failure = new Error("Policy folder is unsafe");
  const { route, save, diagnostics, refusals } = localRoute({
    read: () => Promise.reject(failure),
    save: (payload, _check, accept) => Promise.resolve().then(() => {
      if (payload.rootId === "b".repeat(64)) {
        accept();
        throw failure;
      }
      if (payload.rootId === "c".repeat(64)) return { outcome: "refused", reason: "Policy file is unsafe" };
      throw failure;
    }),
  });
  const caller = localCaller();
  const refused = { outcome: "refused", reason: failure.message };
  assert.deepEqual((await route.handle(localRead, caller)).result, refused);
  assert.deepEqual((await route.handle(save(), caller)).result, refused);
  assert.deepEqual((await route.handle(save("b".repeat(64)), caller)).result, { outcome: "unknown" });
  assert.deepEqual((await route.handle(save("c".repeat(64)), caller)).result, { outcome: "refused", reason: "Policy file is unsafe" });
  assert.deepEqual(diagnostics, [failure, failure, failure]);
  assert.deepEqual(refusals.map(refusalReason), [failure.message, "Policy file is unsafe"]);
});

void test("local approval rechecks sign-in before answering a read", async () => {
  const caller = localCaller();
  const { route } = localRoute({ ...readyWriter, read: () => {
    caller.operatorAccess.expiresAt = 0;
    return Promise.resolve(localState);
  } });
  assert.equal((await route.handle(localRead, caller)).result.outcome, "operator-session-required");
});

void test("local approval deadlines free the page and still handle a late failure", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const release = Promise.withResolvers<void>();
  const lateFailure = new Error("Late policy failure");
  let reads = 0;
  const { route, save, timers, expire, diagnostics } = localRoute({
    async read(_payload, check) {
      if (++reads === 1) await release.promise;
      check();
      return localState;
    },
    async save(_payload, _check, accept) { accept(); await release.promise; throw lateFailure; },
  });
  const caller = localCaller();
  const read = route.handle(localRead, caller);
  const write = route.handle(save(), caller);
  expire();
  assert.equal((await read).result.outcome, "refused");
  assert.equal((await write).result.outcome, "unknown");
  assert.equal(timers.size, 0);
  assert.deepEqual((await route.handle({ ...localRead, requestId: "next" }, caller)).result, localState);
  release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(diagnostics.includes(lateFailure));
});

async function localFiles(context: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-local-approval-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "corpus");
  const environment = { HOME: directory, AIDB_CORPUS_CONFIG: join(directory, "publisher.json") };
  const managed = resolveConfigFilePath(environment);
  await mkdir(root);
  await mkdir(dirname(managed), { recursive: true });
  await writeFile(environment.AIDB_CORPUS_CONFIG, JSON.stringify({
    corpusHome: join(directory, "snapshots"), canonical: { host: shortHostname(), authoringRoot: root },
    fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
  }), { mode: 0o600 });
  const installed = buildInstallConfig({ role: "host", nodeId: CANONICAL_NODE_ID, environment,
    browserOrigin: "http://localhost:8787", tunnelName: "fixture" });
  const config = { ...installed, corpus: { canonicalNodeId: CANONICAL_NODE_ID, authoringRoot: root } };
  await writeFile(managed, JSON.stringify(config), { mode: 0o600 });
  const writer = createCorpusApprovalWriter({ environment, logPrefix: "[test]", stillAllowed(current) {
    if (current.sidecar.access !== undefined) throw new Error("Access is configured");
  } });
  return { ...localRoute(writer), directory, path: join(directory, PUBLISH_POLICY_FILENAME), config, managed };
}

void test("a sign-in ending inside a local save leaves the policy file untouched", { skip: process.platform === "win32" }, async (context) => {
  const { route, path, save, directory, refusals } = await localFiles(context);
  const reading = (await route.handle(localRead, localCaller())).result;
  assert.equal(reading.outcome, "state");
  const message = save(reading.rootId);
  assert.equal(message.request.op, "save");
  const intent = join(directory, `approval-${message.request.saveId}.intent.json`);
  const caller = localCaller();
  const access = caller.operatorAccess;
  Object.defineProperty(caller, "operatorAccess", { get: () => existsSync(intent) ? { ...access, expiresAt: 0 } : access });
  assert.equal((await route.handle(message, caller)).result.outcome, "operator-session-required");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(refusalReason(refusals[0]!), "operator-session-required");
});

void test("a managed config change during a local save prevents publication", { skip: process.platform === "win32" }, async (context) => {
  const { route, path, save, config, managed } = await localFiles(context);
  const caller = localCaller();
  const reading = (await route.handle(localRead, caller)).result;
  assert.equal(reading.outcome, "state");
  const access = caller.operatorAccess;
  let checks = 0;
  Object.defineProperty(caller, "operatorAccess", { get: () => {
    if (++checks === 4) writeFileSync(managed, JSON.stringify({ ...config, sidecar: {
      ...config.sidecar, access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG },
    } }));
    return access;
  } });
  assert.equal((await route.handle(save(reading.rootId), caller)).result.outcome, "audit-failed");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.deepEqual((await route.handle(localRead, caller)).result, { outcome: "refused", reason: "Access is configured" });
});

void test("web document approval checks the exact save before relaying it", async () => {
  const { authority, dispatcher, actionLeg, sentFrames, nextFrame } = world();
  dispatcher.controlAdmitted(actionLeg, ["corpus.approval.save"]);
  const route = new CorpusApprovalHandler({ authority, canonicalNodeId: CANONICAL_NODE_ID,
    epochFor: () => "active", callDeadlineMs: 5_000, onRefusal: () => undefined });
  const fields = { nodeId: CANONICAL_NODE_ID, controlEpoch: "active", saveId: "02b50986-2eb6-4bac-af29-d4b3906948c8",
    rootId: "a".repeat(64), approvalRequired: false };
  const { nodeId, controlEpoch, ...request } = fields;
  const save = { type: "corpus.approval", requestId: "save", nodeId, controlEpoch, request: { op: "save", ...request } } as const;
  let checksBeforeDispatch = 0;
  let live = false;
  const personWriteCheck: PersonWriteCheck = async (action, digest, proof, write) => {
    if (action !== SWITCH_CORPUS_APPROVAL || digest !== personCheckContentDigest(fields) || proof?.id !== "answer") {
      return { outcome: "required" };
    }
    await write(() => live && ++checksBeforeDispatch === 1);
    return { outcome: "verified" };
  };
  const caller = { ...OPERATOR, personWriteCheck, signal: new AbortController().signal };
  assert.deepEqual((await route.handle(save, caller)).result, { outcome: "refused", reason: PERSON_CHECK_REFUSED });
  const checked = { ...save, request: { ...save.request, personProof: JSON.stringify({ id: "answer", response: {} }) } };
  assert.deepEqual((await route.handle(checked, caller)).result, { outcome: "refused", reason: PERSON_CHECK_REFUSED });
  assert.deepEqual(sentFrames, []);
  live = true;
  const denied = await route.handle(checked, caller);
  assert.equal(denied.result.outcome, "refused");
  assert.equal(sentFrames.length, 0);
  const pending = route.handle(checked, { ...caller, personWriteCheck: async (_action, _digest, _proof, write) => {
    await write(() => true);
    return { outcome: "verified" };
  } });
  const frame = await nextFrame();
  assert.ok(frame.action === "corpus.approval.save");
  const result = { outcome: "state", rootId: request.rootId, approvalRequired: false } as const;
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", action: frame.action, requestId: frame.requestId, outcome: "ok", result });
  assert.deepEqual((await pending).result, result);
});
