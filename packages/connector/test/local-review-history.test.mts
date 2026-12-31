import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, createServer } from "node:net";
import { once } from "node:events";
import { hkdfSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { HOST_UPDATE_HOLD_FILE_NAME, hostUpdateDecisionPath, readHostUpdateHold } from "@cairn/contract/host-state-list";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  CONNECTOR_PROTOCOL_VERSION, encodeReviewHistoryReply, reviewHistoryDeliveryFailure, ReviewHistorySender, isReviewHistoryPart, parseReviewHistoryControl, MAX_LOCAL_JUDGE_REPLY_BYTES, MAX_REVIEW_HISTORY_FRAME_BYTES, serializeFrame,
  parseLocalReviewJudgeReply, parseReviewHistoryConnectorFrame, reviewHistoryOperationId, ReviewHistoryTransfer,
  type LocalReviewJudgeReply, type LocalReviewJudgeRequest, type ReviewHistoryOperation, type ReviewHistoryResult,
} from "@cairn/contract/fleet";
import { JudgeSeatFailure, ReviewCapacityUnavailable, type SubscriptionRound } from "@cairn/critic-harness/judge-execution";
import { subscriptionJudgeIdentities, subscriptionJudgeIdentity } from "@cairn/critic-harness/judge-identity-node";
import { openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, readJudgePreflight } from "@cairn/review-store";
import { recoverSubscriptionJudgeRound, runReviewJudgeRound, type JudgeHistoryCall } from "@cairn/review-store/judge-round";
import type { ReviewRoundInput } from "@cairn/review-store/round";
import { requestLocalReviewHistory, startLocalReviewHistoryListener, type LocalReviewHistoryResult } from "../src/index.ts";
import { allowsPaidJudgeOperation } from "../src/connector.ts";
import { localReviewAuthDomain, localReviewSocketPath } from "../src/local-review-history.ts";
import { openReviewFrame, reviewHistoryDomain, sealReviewFrame } from "../src/local-review-frame.ts";
import { LocalJudgeRefusal, LocalReviewJudge, paidJudgeResponseMs } from "../src/local-review-judge.ts";
import { createPaidJudge, runPaidJudgeRound } from "../src/paid-judge.ts";
import { createSubscriptionJudge } from "../src/subscription-judge.ts";
import { authenticateLocalServer, readLocalLine } from "../src/local-socket.ts";
import { ReviewHistoryClient } from "../src/uplink/review-history.ts";
import { OwnedSocket } from "../src/uplink/socket.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { makePrivateFixtureDirectory, privateFixtureTest, setFixturePrivacy } from "./support/native-private-fixture.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { shutdownFixture } from "./support/shutdown-fixture.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const credential = { nodeId: "member", secret: "a-test-secret-with-enough-bytes" };
const query = { name: "review_query", arguments: { roundKey: "round" } } satisfies ReviewHistoryOperation;
const record = { name: "review_record", arguments: { repo: "example/repo" }, operationId: "record-1" } satisfies ReviewHistoryOperation;

void privateFixtureTest("cancelled requests do not inspect a missing socket", { ...options, skip: process.platform === "win32" }, async context => {
  const paths = await fixture(context);
  assert.deepEqual(await requestLocalReviewHistory(paths, query, AbortSignal.abort()),
    { kind: "local-unavailable", reason: "auth" });
});

void privateFixtureTest("equivalent Windows roots name the same review pipe", options, () => {
  assert.equal(localReviewSocketPath("c:/Cairn/state/other/../", "win32"), localReviewSocketPath("C:\\Cairn\\state", "win32"));
});

async function fixture(context: TestContext) {
  const stateRoot = await makePrivateFixtureDirectory("rhist-");
  const closeBeforeRemove: Array<() => void> = [];
  context.after(async () => {
    for (const close of closeBeforeRemove) close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  const credentialPath = join(stateRoot, "credential.json");
  await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  return { stateRoot, credentialPath, closeBeforeRemove };
}

void privateFixtureTest("local review history preserves fleet read and record replies, and turns away a fifth client as busy", options, async context => {
  const paths = await fixture(context);
  const seen: ReviewHistoryOperation[] = [];
  const recorded = { outcome: "tool-result", result: {
    content: [{ type: "text", text: "recorded" }],
    structuredContent: { ["__proto__"]: { source: "fixture" }, nullable: null },
  } } satisfies ReviewHistoryResult;
  const operationWithMetadata = { ...record, arguments: { ...record.arguments, ["__proto__"]: "fixture", nullable: null } };
  const read = { outcome: "tool-result", result: { content: [{ type: "text", text: "review" }] } } satisfies ReviewHistoryResult;
  const listener = await startLocalReviewHistoryListener(paths, credential, operation => {
    seen.push(operation);
    return Promise.resolve(operation.name === "review_record" ? recorded : read);
  });
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, operationWithMetadata), { kind: "fleet", result: recorded });
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "fleet", result: read });
    assert.deepEqual(seen, [operationWithMetadata, query]);
  } finally { await listener.close(); }
  const stopped: LocalReviewHistoryResult = { kind: "local-unavailable", reason: "stopped" };
  assert.deepEqual(await requestLocalReviewHistory(paths, query), stopped);
  await exerciseHostUpdateHold(paths);

  // A fresh listener, so no earlier request can still be holding one of its four places.
  const full = await startLocalReviewHistoryListener(paths, credential, () => assert.fail("unexpected dispatch"));
  const held: Array<ReturnType<typeof connect>> = [];
  context.after(async () => {
    for (const raw of held) raw.destroy();
    await full.close();
  });
  const path = localReviewSocketPath(paths.stateRoot);
  const domain = localReviewAuthDomain(path, credential.nodeId);
  for (let count = 0; count < 4; count++) {
    const raw = connect(path);
    held.push(raw);
    raw.write(`${domain} client ${randomBytes(32).toString("hex")}\n`);
    assert.match(await readLocalLine(raw, 1024), / server /u);
  }
  assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "local-unavailable", reason: "busy" });
});

void privateFixtureTest("the local exchange refuses non-finite numbers in requests and replies", options, async context => {
  const paths = await fixture(context);
  let calls = 0;
  const listener = await startLocalReviewHistoryListener(paths, credential, () => {
    calls++;
    return Promise.resolve({ outcome: "tool-result", result: { content: [], structuredContent: { score: Infinity } } });
  });
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, { ...record, arguments: { score: NaN } }),
      { kind: "local-unavailable", reason: "invalid-request" });
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "delivery-unconfirmed", operationId: record.operationId });
    assert.equal(calls, 1);
  } finally { await listener.close(); }
});

void privateFixtureTest("a pending chmod admits no client and a failed chmod finishes", {
  ...options, skip: process.platform === "win32",
}, async context => {
  const paths = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const started = startLocalReviewHistoryListener(paths, credential, () => assert.fail("unexpected dispatch"), {
    async chmodSocket(path, mode) {
      await chmod(path, mode);
      entered.resolve();
      await finish.promise;
      throw new Error("fixture chmod failure");
    },
  });
  let raw: ReturnType<typeof connect> | undefined;
  try {
    await Promise.race([entered.promise, started.then(() => assert.fail("bound before chmod"))]);
    const path = localReviewSocketPath(paths.stateRoot);
    raw = connect(path);
    raw.write(`${localReviewAuthDomain(path, credential.nodeId)} client ${randomBytes(32).toString("hex")}\n`);
    await assert.rejects(readLocalLine(raw, 1024), /local-socket-(ended|failed)/u);
  } finally {
    raw?.destroy();
    finish.resolve();
    await assert.rejects(started, /fixture chmod failure/u);
  }
  assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "local-unavailable", reason: "stopped" });
});

void privateFixtureTest("a wrong local credential never dispatches a history operation", options, async context => {
  const paths = await fixture(context);
  let dispatched = false;
  const listener = await startLocalReviewHistoryListener(paths, credential, () => {
    dispatched = true;
    return Promise.resolve({ outcome: "delivery-unconfirmed" });
  });
  try {
    const path = localReviewSocketPath(paths.stateRoot);
    const raw = connect(path);
    try {
      await once(raw, "connect");
      const domain = localReviewAuthDomain(path, credential.nodeId);
      raw.write(`${domain} client ${randomBytes(32).toString("hex")}\n`);
      assert.match(await readLocalLine(raw, 1024), / server /u);
      raw.write(`client-proof ${"0".repeat(64)}\n`);
      await assert.rejects(readLocalLine(raw, 1024), /local-socket-ended/u);
    } finally { raw.destroy(); }
    await writeFile(paths.credentialPath, JSON.stringify({ ...credential, secret: "different-test-secret-material" }));
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "local-unavailable", reason: "auth" });
    assert.equal(dispatched, false);
  } finally { await listener.close(); }
  await assert.rejects(startLocalReviewHistoryListener(paths, credential, () => Promise.resolve({ outcome: "delivery-unconfirmed" })),
    /credential mismatch/u);
});

void test("a line read on an already closed socket rejects", options, async context => {
  const server = createServer(client => client.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const raw = connect(address.port, "127.0.0.1");
  context.after(() => { raw.destroy(); server.close(); });
  await once(raw, "close");
  // A signal that never aborts, so only the reader's own look at the socket can settle it.
  await assert.rejects(readLocalLine(raw, 1024, new AbortController().signal), /local-socket-ended/u);
});

void privateFixtureTest("a lost local write reply remains unconfirmed and leaves the fleet slot occupied", options, async context => {
  const paths = await fixture(context);
  let reportDispatch!: (operation: ReviewHistoryOperation) => void;
  let finishCall!: (result: ReviewHistoryResult) => void;
  const dispatched = new Promise<ReviewHistoryOperation>(resolve => { reportDispatch = resolve; });
  const pending = new Promise<ReviewHistoryResult>(resolve => { finishCall = resolve; });
  const cancellation = new AbortController();
  const listener = await startLocalReviewHistoryListener(paths, credential, operation => {
    reportDispatch(operation);
    return pending;
  });
  try {
    const response = requestLocalReviewHistory(paths, record, cancellation.signal);
    assert.deepEqual(await dispatched, record);
    cancellation.abort();
    assert.deepEqual(await response, { kind: "delivery-unconfirmed", operationId: record.operationId });
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "local-unavailable", reason: "busy" });
  } finally {
    finishCall({ outcome: "delivery-unconfirmed" });
    await listener.close();
  }
});

void privateFixtureTest("local review history accepts the full fleet reply size", options, async context => {
  const paths = await fixture(context);
  const empty = { outcome: "tool-result", result: { content: [{ type: "text", text: "" }] } } satisfies ReviewHistoryResult;
  const fleetReplyLimit = 8 * 1024 * 1024;
  const padding = fleetReplyLimit - Buffer.byteLength(JSON.stringify(empty));
  const result = { ...empty, result: { content: [{ type: "text", text: "p".repeat(padding) }] } };
  const listener = await startLocalReviewHistoryListener(paths, credential, () => Promise.resolve(result));
  try {
    assert.equal(Buffer.byteLength(JSON.stringify(result)), fleetReplyLimit);
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "fleet", result });
  } finally { await listener.close(); }
});

void privateFixtureTest("local review history names a too-large query answer and leaves a too-large write unconfirmed", options, async context => {
  const paths = await fixture(context);
  const result = { outcome: "tool-result", result: { content: [{ type: "text", text: "p".repeat(8 * 1024 * 1024) }] } } satisfies ReviewHistoryResult;
  const listener = await startLocalReviewHistoryListener(paths, credential, () => Promise.resolve(result));
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "fleet", result: { outcome: "unavailable", reason: "reply-too-large" } });
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "delivery-unconfirmed", operationId: record.operationId });
  } finally { await listener.close(); }
});

const judgeRequest = { name: "review_judge_round", invocationId: " judge-1 ", arguments: {
  repoRoot: "/fixture", roundKey: "round", skip: false,
} } satisfies LocalReviewJudgeRequest;
const refusal = { ok: false, status: "failed", judgeRunId: null, code: "JUDGE_CLAIM_UNAVAILABLE", message: "Claims unavailable",
  costUsd: 0, costStatus: "known" } as const;
const judgeReply = { kind: "judge", invocationId: judgeRequest.invocationId, result: refusal } as const;
const skipped = { ok: false, status: "skipped", reason: "operator_requested", message: "Judge skipped",
  judgeRunId: "claimed-run", costUsd: 0, costStatus: "known" } as const;
const judgeUnavailable = (reason: string, invocationId = judgeRequest.invocationId) => ({ kind: "judge-unavailable", invocationId, reason });

async function exerciseHostUpdateHold(paths: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const database = new DatabaseSync(join(paths.stateRoot, "reviews.db"));
  database.exec("CREATE TABLE writes (value TEXT)");
  const digest = "a".repeat(64), build = "b".repeat(40), journalPath = join(paths.stateRoot, "journal.json");
  await writeFile(join(paths.stateRoot, HOST_UPDATE_HOLD_FILE_NAME), JSON.stringify({ digest, journalPath, targetSha: build, nodeId: credential.nodeId }));
  await writeFile(journalPath, JSON.stringify({ version: 1, run: "host-update", id: digest, startedAt: "2026-12-30T00:00:00.000Z", reason: null, direction: "forward",
    steps: [{ name: "start", state: "waiting", at: null, reason: null }], end: null }));
  let judges = 0;
  let holdFailure = false;
  const result = { outcome: "tool-result", result: { content: [] } } satisfies ReviewHistoryResult;
  const listener = await startLocalReviewHistoryListener(paths, credential, operation => {
    if (operation.name !== "review_query") database.exec("INSERT INTO writes VALUES ('recorded')");
    return Promise.resolve(result);
  }, { updateHeld: async () => {
    if (holdFailure) throw new Error("hold read failed");
    return (await readHostUpdateHold(paths.stateRoot, build, credential.nodeId)).kind === "hold";
  }, judge: () => { judges++; return Promise.resolve(judgeReply); } });
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "fleet", result });
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "local-unavailable", reason: "busy" });
    assert.deepEqual(await requestLocalReviewHistory(paths, judgeRequest), { kind: "local-unavailable", reason: "busy" });
    assert.equal(database.prepare("SELECT count(*) AS count FROM writes").get()?.count, 0);
    assert.equal(judges, 0);
    holdFailure = true;
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "local-unavailable", reason: "busy" });
    assert.deepEqual(await requestLocalReviewHistory(paths, judgeRequest), { kind: "local-unavailable", reason: "busy" });
    holdFailure = false;
    await writeFile(hostUpdateDecisionPath(journalPath), JSON.stringify({ word: "open" }));
    assert.deepEqual(await requestLocalReviewHistory(paths, record), { kind: "fleet", result });
    assert.deepEqual(await requestLocalReviewHistory(paths, judgeRequest), judgeReply);
    assert.equal(database.prepare("SELECT count(*) AS count FROM writes").get()?.count, 1);
    assert.equal(judges, 1);
  } finally { await listener.close(); database.close(); }
  const stopping = new AbortController();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  let dispatched = 0;
  const closing = await startLocalReviewHistoryListener(paths, credential, () => { dispatched++; return Promise.resolve(result); }, {
    signal: stopping.signal, updateHeld: () => { entered.resolve(); return release.promise; },
  });
  const pending = requestLocalReviewHistory(paths, record);
  await entered.promise;
  stopping.abort();
  release.resolve(false);
  await nextTurn();
  await closing.close();
  assert.equal((await pending).kind, "delivery-unconfirmed");
  assert.equal(dispatched, 0);
}
const testControl = new OwnedSocket(fakeSocket(), "review control", {
  closeGraceMs: 1_000, onDiagnostic: () => undefined, onLeaked: () => undefined,
});

void privateFixtureTest("local judge retries share one execution and reject a conflicting request", options, async context => {
  const paths = await fixture(context);
  const entered = Promise.withResolvers<void>();
  const detached = Promise.withResolvers<unknown>();
  const receipted = { result: skipped, receipt: { ok: true, status: "skipped",
    operationId: "skip", judgeRunId: skipped.judgeRunId, roundKey: "round" } } as const;
  const finish = Promise.withResolvers<typeof receipted>();
  const disconnect = new AbortController();
  const room = MAX_REVIEW_HISTORY_FRAME_BYTES + 54 - Buffer.byteLength(JSON.stringify({
    ...judgeRequest, readReceipt: true, arguments: { ...judgeRequest.arguments, skip: true },
  }));
  const largeJudgeRequest = { ...judgeRequest, arguments: { ...judgeRequest.arguments, skip: true, repoRoot: "/fixture" + "x".repeat(room) } };
  let calls = 0;
  const judge = new LocalReviewJudge(() => testControl, () => false, request => {
    assert.deepEqual(request, largeJudgeRequest);
    calls++; entered.resolve(); return finish.promise;
  });
  const listener = await startLocalReviewHistoryListener(paths, credential, () => assert.fail("judge reached generic dispatch"), {
    historyBusy: () => calls > 0,
    judge: (request, waiter) => {
      const reply = judge.request(request, waiter);
      if (calls === 0) void reply.then(detached.resolve);
      return reply;
    },
  });
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, { ...largeJudgeRequest, readReceipt: true, arguments: {
      ...largeJudgeRequest.arguments, repoRoot: largeJudgeRequest.arguments.repoRoot + "x",
    } }), { kind: "local-unavailable", reason: "request-too-large" });
    const original = requestLocalReviewHistory(paths, largeJudgeRequest, disconnect.signal);
    await Promise.race([entered.promise, original.then(reply => assert.fail(JSON.stringify(reply)))]);
    assert.deepEqual(await requestLocalReviewHistory(paths, query), { kind: "local-unavailable", reason: "busy" });
    assert.deepEqual(await requestLocalReviewHistory(paths, { ...judgeRequest, arguments: { ...judgeRequest.arguments, skip: true, roundKey: "other" } }),
      judgeUnavailable("conflict"));
    assert.deepEqual(await requestLocalReviewHistory(paths, { ...largeJudgeRequest, invocationId: "next-judge" }),
      judgeUnavailable("busy", "next-judge"));
    disconnect.abort();
    assert.deepEqual(await original, { kind: "delivery-unconfirmed", invocationId: judgeRequest.invocationId });
    assert.equal(await detached.promise, undefined);
    finish.resolve(receipted);
    assert.deepEqual(await requestLocalReviewHistory(paths, largeJudgeRequest), { ...judgeReply, result: skipped });
    assert.deepEqual(await requestLocalReviewHistory(paths, { ...largeJudgeRequest, readReceipt: true }), { ...judgeReply, ...receipted });
    assert.equal(calls, 1);
  } finally { finish.resolve(receipted); await listener.close(); }
  assert.deepEqual(await requestLocalReviewHistory(paths, judgeRequest), { kind: "local-unavailable", reason: "stopped" });
});

void privateFixtureTest("local judge forwards an existing claim without a terminal receipt", options, async context => {
  const paths = await fixture(context);
  const request = { ...judgeRequest, subscription: 1 } as const;
  const result = { ok: true, status: "noop", runStatus: "claimed", judgeRunId: "held-run",
    message: "fixture", costUsd: 0, costStatus: "known" } as const;
  const judge = new LocalReviewJudge(() => testControl, () => false, (_request, _link, _signal, window) => {
    window.markWrite();
    return Promise.resolve({ result });
  });
  const listener = await startLocalReviewHistoryListener(paths, credential, () => assert.fail("Judge reached generic dispatch"), {
    judge: (received, waiter) => judge.request(received, waiter),
  });
  try {
    assert.deepEqual(await requestLocalReviewHistory(paths, request), { kind: "judge", invocationId: request.invocationId, result });
  } finally { await listener.close(); }
});

async function authenticatedReply(paths: { stateRoot: string }, request: unknown, signal: AbortSignal) {
  const path = localReviewSocketPath(paths.stateRoot);
  const key = Buffer.from(hkdfSync("sha256", credential.secret, "", reviewHistoryDomain, 32));
  const socket = connect(path);
  try {
    await once(socket, "connect");
    const nonces = await authenticateLocalServer(socket, key, signal, localReviewAuthDomain(path, credential.nodeId));
    socket.write(sealReviewFrame(Buffer.from(JSON.stringify(request)), key, nonces, "request"));
    return await openReviewFrame(socket, key, nonces, "reply", 1, signal);
  } finally { socket.destroy(); key.fill(0); }
}

void privateFixtureTest("forwards paid and untagged judge requests to the judge, and refuses them as invalid where no judge runs", options, async context => {
  const paths = await fixture(context);
  const unexpected = context.mock.fn(() => assert.fail("Unexpected dispatch or history lookup"));
  const forwarded: (string | null)[] = [];
  const judge = (request: LocalReviewJudgeRequest) => {
    forwarded.push(request.credentialRef ?? null);
    return Promise.resolve(judgeUnavailable("credential-unavailable", request.invocationId) as LocalReviewJudgeReply);
  };
  for (const withJudge of [false, true]) {
    const listener = await startLocalReviewHistoryListener(paths, credential, unexpected, withJudge ? { judge, historyBusy: unexpected } : { historyBusy: unexpected });
    try {
      for (const request of [judgeRequest, { ...judgeRequest, credentialRef: "seat-Fixt01" }]) {
        if (!withJudge) assert.deepEqual(await authenticatedReply(paths, request, context.signal), Buffer.of(2));
        else assert.deepEqual(await requestLocalReviewHistory(paths, request), judgeUnavailable("credential-unavailable"));
      }
      const rawClaim = { name: "judge.claim", arguments: { roundKey: "round", judgeRunId: "raw", details: { subscription: 1, skip: false } }, operationId: "raw" };
      assert.deepEqual(await authenticatedReply(paths, rawClaim, context.signal), Buffer.of(2));
    } finally { await listener.close(); assert.equal(unexpected.mock.callCount(), 0); }
  }
  assert.deepEqual(forwarded, [null, "seat-Fixt01"]);
});

void test("a judge deadline keeps the execution slot held until the runner settles", options, async context => {
  // An integer start keeps deadline minus now exactly equal to the budget the manual timer matches.
  const clockStart = 1_000_000;
  const timer = Object.assign(new ManualTimer(), { now: () => clockStart });
  const history = new ReviewHistoryClient({ dataHostNodeId: "review-host" }, credential.nodeId, () => true);
  const claim = { name: "judge.claim", operationId: "claim", arguments: { roundKey: "round", judgeRunId: "run",
    details: { skip: true, model: "operator-skip", effort: "none" } } } as const;
  const entered = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<typeof refusal>();
  const judge = new LocalReviewJudge(() => testControl, () => false, (_request, link, signal, window) => {
    const reply = history.call(link ?? undefined, claim, signal, window);
    entered.resolve(signal); return reply.then(() => finish.promise);
  }, timer);
  const paidRequest = { ...judgeRequest, credentialRef: "seat-Fixt01" };
  const original = judge.request(paidRequest, context.signal);
  const signal = await entered.promise;
  assert.equal(history.busy, true);
  const withoutReference = judge.request(judgeRequest, context.signal);
  assert.deepEqual(await Promise.race([withoutReference, nextTurn(undefined, { signal: context.signal })]), judgeUnavailable("conflict"));
  const duplicate = judge.request(paidRequest, context.signal);
  assert.equal(timer.countDelay(paidJudgeResponseMs), 1);
  timer.runDelay(paidJudgeResponseMs);
  assert.deepEqual(await original, judgeUnavailable("in-doubt"));
  assert.deepEqual(await duplicate, judgeUnavailable("in-doubt"));
  assert.equal(signal.aborted, true);
  const fresh = judge.request({ ...judgeRequest, invocationId: "judge-2" }, context.signal);
  assert.deepEqual(await Promise.race([fresh, nextTurn(undefined, { signal: context.signal })]), judgeUnavailable("busy", "judge-2"));
  finish.resolve(refusal);
  await judge.stop();
});

async function judgeWriterFixture(context: TestContext, folder?: Readonly<{ stateRoot: string; closeBeforeRemove: (() => void)[] }>) {
  const { stateRoot, closeBeforeRemove } = folder ?? await fixture(context);
  const databasePath = join(stateRoot, "private.sqlite");
  const fixtures = new URL("../../review-store/test/", import.meta.url);
  const seed = (JSON.parse(await readFile(new URL("fixtures/old-round-writer.json", fixtures), "utf8")) as {
    fixtures: [{ input: ReviewRoundInput; context: { timestamp: string } }];
  }).fixtures[0];
  const schema = await Promise.all([
    readFile(new URL("./revision-2.sql", fixtures), "utf8"),
    readFile(new URL("./judge-revision-2.sql", fixtures), "utf8"),
  ]);
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(schema.join("\n"));
    database.exec("INSERT INTO store_meta VALUES ('schema_revision', '2')");
  } finally { database.close(); }
  const clock = { wallMs: Date.parse(seed.context.timestamp), elapsedMs: 0, bootId: "fixture-boot" };
  const writerOptions = { databasePath, environment: {}, judgeWrites: true, judgeClock: () => ({ ...clock }) };
  const advanceClock = (milliseconds: number) => { clock.wallMs += milliseconds; clock.elapsedMs += milliseconds; };
  provisionReviewReceipts(writerOptions);
  const writer = openReviewRoundWriter(writerOptions);
  const reader = openReviewHistory(writerOptions);
  return { stateRoot, seed, writer, reader, writerOptions, closeBeforeRemove, advanceClock };
}

type ConnectorJudge = NonNullable<Parameters<typeof shutdownFixture>[0]>;

/** A member's connector over a socket that answers its history requests from a real store. */
async function memberConnector(context: TestContext) {
  // A plain folder: nothing here needs a private one, and each private one costs a PowerShell start on Windows.
  const stateRoot = await mkdtemp(join(tmpdir(), "member-connector-"));
  const { seed, writer, reader, writerOptions, advanceClock } = await judgeWriterFixture(context, { stateRoot, closeBeforeRemove: [] });
  context.after(async () => {
    reader.close();
    writer.close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  const recorded = writer.recordRound(seed.input, seed.context.timestamp);
  assert.ok(recorded.ok, "the fixture round was not recorded");
  const { roundKey } = recorded;
  const answer = (operation: ReviewHistoryOperation) => operation.name === "judge.preflight"
    ? readJudgePreflight(writerOptions, "gateway", operation.arguments)
    : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(roundKey, seed.context.timestamp) }
      : writer.writeJudge("gateway", operation);
  const ask = async (invocationId: string, overrides: Pick<ConnectorJudge, "subscriptionJudge" | "judgeReservationSettled">) => {
    const base = fakeSocket();
    const transfer = new ReviewHistoryTransfer();
    const send = base.send;
    const socket = Object.assign(base, { send: (text: string) => {
      send(text);
      const whole = isReviewHistoryPart(text) ? transfer.receiveFrame(text)?.text : undefined;
      const frame = whole === undefined ? undefined : parseReviewHistoryConnectorFrame(whole);
      if (frame?.type !== "connector.review-history.request") return;
      const { requestId, operation } = frame;
      const reply = encodeReviewHistoryReply({ type: "connector.review-history.reply", requestId, name: operation.name,
        operationId: reviewHistoryOperationId(operation), result: { outcome: "judge-result", result: answer(operation) } }, false);
      assert.ok(reply);
      const relay = new ReviewHistorySender({ current: () => true, bufferedBytes: () => 0,
        send: part => { socket.receive(part); return Promise.resolve(true); } });
      void relay.send(reply.text, performance.now() + CONNECTOR_TEST_HANG_CEILING_MS);
    } });
    const connector = shutdownFixture({
      reviewHistory: { dataHostNodeId: "review-host" },
      feedSource: { nodeId: "gateway", subscribe(_listener, lifecycle) { lifecycle.open(1); return () => undefined; } },
      socketFactory: () => socket,
      ...overrides,
    });
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0, judgeHistory: true }));
    try {
      return await connector.callLocalReviewJudge({ ...judgeRequest, invocationId, subscription: 1,
        arguments: { ...judgeRequest.arguments, roundKey } }, context.signal);
    } finally { await connector.stop(); }
  };
  const runs = () => reader.queryJudgeRuns(roundKey, seed.context.timestamp).map(run => run.status);
  return { ask, runs, expireLease: () => advanceClock(3_600_001) };
}

void test("a member with no judge reads its receipts first and names the judge that claimed", options, async context => {
  const { ask, runs, expireLease } = await memberConnector(context);
  const dying = Object.assign(() => ({ identity: subscriptionJudgeIdentities.JUDGE_CODEX,
    withSeat: <Result,>(_runId: string, _count: number, run: (execute: SubscriptionRound, signal: AbortSignal) => Promise<Result>) =>
      run(() => Promise.reject(new Error("Process ended")), context.signal) }), { account: undefined });
  assert.deepEqual(await ask("first", { subscriptionJudge: dying }), judgeUnavailable("in-doubt", "first"));
  expireLease();
  await ask("first", { judgeReservationSettled: () => Promise.resolve(false) });
  assert.deepEqual(runs(), ["claimed"]);
  const settled = await ask("first", { judgeReservationSettled: () => Promise.resolve(true) });
  assert.ok(settled?.kind === "judge" && settled.result.status === "failed", JSON.stringify(settled));
  assert.deepEqual(settled.tier, { model: "gpt-6.2-sol", effort: "high", pool: "codex-cap", route: "subscription" });
  assert.deepEqual(parseLocalReviewJudgeReply(JSON.stringify(settled)), settled);
  assert.deepEqual(await ask("unclaimed", {}), judgeUnavailable("not-enrolled", "unclaimed"));
});

void test("the data host refuses its own subscription judge request as not enrolled", options, async context => {
  const connector = shutdownFixture({ reviewHistory: { dataHostNodeId: "gateway" } });
  context.after(() => connector.stop());
  const reply = await connector.callLocalReviewJudge({ ...judgeRequest, subscription: 1 }, context.signal);
  assert.deepEqual(reply, judgeUnavailable("not-enrolled"));
});

type RoundVariant = Readonly<{
  score?: (round: Parameters<SubscriptionRound>[0], onPhase: (phase: string) => void) => ReturnType<SubscriptionRound>;
  claimUnconfirmed?: true;
  account?: string;
  /** Requests sent first on the same fixture, each to a seat that refuses before it runs. */
  refusals?: readonly Error[];
}>;

const storedAccounts = (databasePath: string) => {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'review_judge_account'").get() === undefined) return "no table";
    return database.prepare("SELECT judge_run_id, account FROM review_judge_account").all().map(row => ({ ...row }));
  } finally { database.close(); }
};
const readerAccounts = (reader: ReturnType<typeof openReviewHistory>, roundKey: string) => {
  const rows = reader.queryRounds({ roundKey }, new Date().toISOString());
  assert.ok(Array.isArray(rows) && rows.length > 0);
  return rows.map(row => row.judgeState.latestRun).map(run => run && "account" in run ? run.account : "no field");
};
const only = (values: unknown[]) => [...new Set(values)];

/**
 * Drives one subscription round of this many findings through the connector's budget and the real `plan`.
 * Only the paid seat and its settled read are doubles; a real admission install cannot run in a unit test.
 */
async function judgeSubscriptionRound(context: TestContext, findingCount: number, variant: RoundVariant = {}) {
  const { seed, writer, reader, writerOptions, closeBeforeRemove } = await judgeWriterFixture(context);
  closeBeforeRemove.push(() => reader.close(), () => writer.close());
  const findings = Array.from({ length: findingCount }, (_, index) =>
    ({ ...seed.input.findings[index % seed.input.findings.length]!, id: `finding-${index + 1}` }));
  const recorded = writer.recordRound({ ...seed.input, findings }, seed.context.timestamp);
  assert.ok(recorded.ok, "the fixture round was not recorded");
  const { roundKey } = recorded;
  const historyCalls: string[] = [];
  const callHistory: JudgeHistoryCall = operation => {
    historyCalls.push(operation.name);
    if (variant.claimUnconfirmed && operation.name === "judge.claim") return Promise.resolve({ outcome: "delivery-unconfirmed" } as ReviewHistoryResult);
    const result = operation.name === "judge.preflight" ? readJudgePreflight(writerOptions, credential.nodeId, operation.arguments)
      : operation.name === "judge.runs" ? { ok: true, runs: reader.queryJudgeRuns(roundKey, seed.context.timestamp) }
        : operation.name === "judge.routing-counts" ? { ok: true, ...reader.queryJudgeRoutingCounts(roundKey) }
          : writer.writeJudge(credential.nodeId, operation);
    return Promise.resolve({ outcome: "judge-result", result } as ReviewHistoryResult);
  };
  const { judgeVersion, rulesetVersion } = subscriptionJudgeIdentity;
  const scored: number[] = [];
  const diagnostics: string[] = [];
  const refusals = [...variant.refusals ?? []];
  let refusal: Error | undefined;
  const subscriptionJudge = createSubscriptionJudge(
    { command: "/unused", fingerprint: "unused", registryPath: "/unused", profile: "/unused", account: variant.account },
    {} as Parameters<typeof createSubscriptionJudge>[1],
    { diagnostic: line => diagnostics.push(line), seat: (seat, run) => refusal ? Promise.reject(refusal) : run(round => {
      scored.push(round.findings.length);
      if (variant.score) return variant.score(round, seat.onPhase);
      const judgments = round.findings.map(({ id }, rank) => ({ findingId: id, judgeVersion, rulesetVersion, reasoning: "Fixture",
        confidence: 1, rank, route: "queue" as const, reason: "Fixture", evidenceIds: [], recordedAt: seed.context.timestamp }));
      return Promise.resolve({ ok: true, cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" }, decision: {
        judgeVersion, judgments, recommendations: judgments.map(({ findingId }) =>
          ({ findingId, judgeVersion, rulesetVersion, recommendedRoute: "queue" as const })) } });
    }, seat.signal) },
  );
  const timer = Object.assign(new ManualTimer(), { now: () => 0 });
  const judge = new LocalReviewJudge(() => testControl, () => false, (request, _link, signal, window) =>
    recoverSubscriptionJudgeRound(request.arguments, callHistory, { callerNodeId: credential.nodeId, invocationId: request.invocationId,
      signal, waitForHistoryRetry: () => Promise.resolve(),
      settled: () => Promise.resolve(true), admission: subscriptionJudge(signal, window.budget) }), timer);
  const send = (invocationId: string) =>
    judge.request({ ...judgeRequest, invocationId, subscription: 1, arguments: { ...judgeRequest.arguments, roundKey } }, context.signal);
  const refused: (LocalReviewJudgeReply | undefined)[] = [];
  for (refusal of refusals) refused.push(await send(`refused-${refused.length + 1}`));
  refusal = undefined;
  const refusedWrites = historyCalls.filter(name => name !== "judge.preflight");
  diagnostics.length = 0;
  const reply = await send(judgeRequest.invocationId);
  return { reply, refused, refusedWrites, historyCalls, scored, diagnostics, send, reader, roundKey, databasePath: writerOptions.databasePath };
}

void privateFixtureTest("an 11-finding subscription round plans past 120 s and is judged", options, async context => {
  const message = "Subscription judge needs Claude Code 2.1.330 or later, found 2.1.320";
  const { reply, refused, refusedWrites, historyCalls, scored, diagnostics, reader, roundKey, databasePath } = await judgeSubscriptionRound(context, 11,
    { refusals: [new JudgeSeatFailure("transport_failed", message), new ReviewCapacityUnavailable()] });
  assert.deepEqual(refused, [{ kind: "judge", invocationId: "refused-1", result: {
    ok: false, status: "failed", code: "transport_failed", message, judgeRunId: null, costUsd: 0, costStatus: "known",
  } }, { kind: "judge-unavailable", invocationId: "refused-2", reason: "busy" }]);
  assert.deepEqual(parseLocalReviewJudgeReply(JSON.stringify(refused[0])), refused[0]);
  assert.deepEqual(refusedWrites, [], "a refusal before the claim wrote to the history");
  assert.equal(reply?.kind, "judge", `expected a judged reply for 11 findings, got ${JSON.stringify(reply)}`);
  assert.ok(reply.kind === "judge" && reply.result.status === "completed" && reply.result.judgments === 11,
    `expected 11 completed judgments, got ${JSON.stringify(reply)}`);
  assert.deepEqual(scored, [11], "the seat did not score the 11 findings once");
  assert.ok(historyCalls.includes("judge.complete"), "the completion never reached the writer");
  assert.deepEqual(diagnostics.map(line => line.replace(/ in \d+ ms$/u, "")).map(line => line.slice(line.indexOf(": ") + 2)),
    ["paid reserve ok", "claim ok", "grant ok", "seat cleanup ok", "seat part of round ok"], "phase timing lines in the order the round ran");
  assert.ok(diagnostics.every(line => line.includes("11 findings")), "a timing line did not name the finding count");
  assert.equal(storedAccounts(databasePath), "no table", "a judge without an account setting stored one");
  assert.deepEqual(only(readerAccounts(reader, roundKey)), ["no field"]);
});

void privateFixtureTest("a 26-finding subscription round is refused as too large before any claim", options, async context => {
  const { reply, historyCalls, scored } = await judgeSubscriptionRound(context, 26);
  assert.deepEqual(reply, { kind: "judge-unavailable", invocationId: judgeRequest.invocationId, reason: "round-too-large" },
    "expected the round-too-large reason, not deadline or in-doubt");
  assert.deepEqual(parseLocalReviewJudgeReply(JSON.stringify(reply)), reply, "the wire contract rejected the round-too-large reply");
  assert.deepEqual(historyCalls.filter(name => name !== "judge.preflight"), [], "a write or claim reached the writer");
  assert.deepEqual(scored, [], "the seat ran for a refused round");
});

const phaseLines = (diagnostics: string[]) =>
  diagnostics.map(line => line.replace(/ in \d+ ms$/u, "")).map(line => line.slice(line.indexOf(": ") + 2));

async function failedScore(context: TestContext, failure: Error) {
  const { reply, diagnostics } = await judgeSubscriptionRound(context, 11, { score: (_round, onPhase) => {
    onPhase("score 3 of 11");
    return Promise.reject(failure);
  } });
  assert.ok(reply?.kind === "judge" && reply.result.status === "failed", `expected a failed judge run, got ${JSON.stringify(reply)}`);
  return { result: reply.result, diagnostics };
}

void privateFixtureTest("a seat budget failure during a score names that score in the judge.fail message", options, async context => {
  const { result, diagnostics } = await failedScore(context, new JudgeSeatFailure("budget_exhausted", "budget_exhausted"));
  assert.ok("code" in result && result.code === "budget_exhausted", `expected budget_exhausted, got ${JSON.stringify(result)}`);
  assert.match(result.message, /^budget_exhausted during score 3 of 11 after \d+ ms /u, "the judge.fail message did not name the score it cut off");
  assert.deepEqual(phaseLines(diagnostics), ["paid reserve ok", "claim ok", "grant ok", "score 3 of 11 failed", "seat part of round failed"],
    "phase timing lines for a round that failed during its third score");
});

void privateFixtureTest("a paid permit timeout during a score names that score in the judge.fail message and stays budget_exhausted", options, async context => {
  const { result } = await failedScore(context, new DOMException("Paid review deadline expired", "TimeoutError"));
  assert.ok("code" in result && result.code === "budget_exhausted", `expected budget_exhausted, got ${JSON.stringify(result)}`);
  assert.match(result.message, /^budget_exhausted during score 3 of 11 after \d+ ms /u, "the judge.fail message did not name the score the permit cut off");
});

void privateFixtureTest("a claim that gets no receipt reports the claim and the round as failed", options, async context => {
  const { reply, diagnostics, scored } = await judgeSubscriptionRound(context, 11, { claimUnconfirmed: true });
  assert.deepEqual(reply, { kind: "judge-unavailable", invocationId: judgeRequest.invocationId, reason: "in-doubt" }, "expected in-doubt");
  assert.deepEqual(scored, [], "the seat scored without a claim");
  assert.deepEqual(phaseLines(diagnostics), ["paid reserve ok", "claim failed", "seat part of round failed"],
    "phase timing lines for a claim that got no receipt");
});

void privateFixtureTest("a seat result that reports failure closes its phase and the round as failed", options, async context => {
  let attempts = 0;
  const { judgeVersion, rulesetVersion } = subscriptionJudgeIdentity;
  const cost = { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" };
  const round = await judgeSubscriptionRound(context, 11, { account: "judge@example.invalid", score: claimed => {
    if (++attempts === 1) {
      return Promise.resolve({ ok: false, code: "revision_unavailable", message: "Expected an absolute checkout and full recorded commit ID", cost });
    }
    const judgments = claimed.findings.map(({ id }, rank) => ({ findingId: id, judgeVersion, rulesetVersion, reasoning: "Fixture",
      confidence: 1, rank, route: "queue" as const, reason: "Fixture", evidenceIds: [], recordedAt: "2026-12-22T00:00:00.000Z" }));
    return Promise.resolve({ ok: true, cost, decision: { judgeVersion, judgments, recommendations: judgments.map(({ findingId }) =>
      ({ findingId, judgeVersion, rulesetVersion, recommendedRoute: "queue" as const })) } });
  } });
  const { reply, diagnostics } = round;
  assert.ok(reply?.kind === "judge" && reply.result.status === "failed" && "code" in reply.result && reply.result.code === "revision_unavailable",
    `expected a failed judge run with revision_unavailable, got ${JSON.stringify(reply)}`);
  assert.deepEqual(phaseLines(diagnostics), ["paid reserve ok", "claim ok", "grant failed", "seat cleanup ok", "seat part of round failed"],
    "phase timing lines for a seat that returned a failure");
  const status = (answer: LocalReviewJudgeReply | undefined) => answer?.kind === "judge" ? answer.result.status : JSON.stringify(answer);
  const completed = await round.send("second");
  assert.equal(status(completed), "completed");
  assert.equal(status(await round.send("third")), "noop");
  const rows = storedAccounts(round.databasePath);
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map(row => row.account), ["judge@example.invalid", "judge@example.invalid"], "one row per real claim, none for the noop");
  assert.deepEqual(only(readerAccounts(round.reader, round.roundKey)), ["judge@example.invalid"]);
  assert.deepEqual(await round.send(judgeRequest.invocationId), reply, "a retry of the failed invocation");
  assert.deepEqual(await round.send("second"), completed, "a retry of the completed invocation");
  assert.equal(attempts, 2, "a retry scored again");
  assert.deepEqual(storedAccounts(round.databasePath), rows, "a retry added an account row");
});

void privateFixtureTest("late completion gets a cancellation window without releasing the control link", options, async context => {
  const { seed, writer, reader, closeBeforeRemove } = await judgeWriterFixture(context);
  closeBeforeRemove.push(() => reader.close(), () => writer.close());
  const recorded = writer.recordRound(seed.input, seed.context.timestamp);
  assert.ok(recorded.ok);
  const roundKey = recorded.roundKey;
  const judgeRunId = "late-run";
  const claimOperationId = "late-claim";
  const grant = writer.writeJudge(credential.nodeId, { name: "judge.claim", operationId: claimOperationId,
    arguments: { roundKey, judgeRunId, details: { subscription: 1, skip: false } } });
  assert.ok(grant.ok && grant.status === "claimed" && "identity" in grant);
  const { judgeVersion, rulesetVersion } = grant.identity;
  const judgments = grant.round.findings.map(({ id }, rank) => ({
    roundKey, findingId: id, rank, judgeVersion, rulesetVersion, route: "publish" as const, reasoning: "Fixture",
    confidence: 1, evidenceIds: [], reason: "Fixture", recordedAt: seed.context.timestamp,
  }));
  assert.ok(judgments.length > 0);
  const operation = { name: "judge.complete", operationId: "late-complete", arguments: {
    judgeRunId, details: { subscription: 1, roundKey, claimOperationId, updatedAt: seed.context.timestamp, judgeVersion,
      routingProvenance: { actor: "cairn-review-loop", operation: "review_judge_round", judgeRunId },
      costUsd: 0, costStatus: "unknown", costUnavailable: "Fixture", judgments,
      recommendations: judgments.map(({ findingId, route }) => ({ findingId, judgeVersion, rulesetVersion, recommendedRoute: route })) },
  } } satisfies ReviewHistoryOperation;
  let now = 0;
  context.mock.method(performance, "now", () => now);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const timer = Object.assign(new ManualTimer(), { now: () => now });
  const cancelled = Promise.withResolvers<number>();
  const socket = Object.assign(fakeSocket(), { sendWithReceipt: (text: string) => {
    if (parseReviewHistoryControl(text)?.kind === "cancel") cancelled.resolve(now);
    return Promise.resolve(true);
  } });
  const link = new OwnedSocket(socket, "review control", { closeGraceMs: 1_000, onDiagnostic: () => undefined, onLeaked: () => undefined });
  const history = new ReviewHistoryClient({ dataHostNodeId: "review-host" }, credential.nodeId, () => true);
  const pending = Promise.withResolvers<void>();
  const judge = new LocalReviewJudge(() => link, () => false, async (_request, active, signal, window) => {
    now = 114_000;
    const complete = history.call(active ?? undefined, operation, signal, window);
    assert.equal(history.busy, true);
    const receipt = writer.writeJudge(credential.nodeId, operation);
    assert.ok(receipt.ok && receipt.status === "completed" && "subscription" in receipt);
    now = 115_999;
    const frame = encodeReviewHistoryReply({ type: "connector.review-history.reply", requestId: "1",
      name: operation.name, operationId: operation.operationId, result: { outcome: "judge-result", result: receipt } }, false);
    assert.ok(frame);
    const relay = new ReviewHistorySender({ current: () => true, bufferedBytes: () => 0,
      send: part => { history.receive(link, part); return Promise.resolve(true); } });
    assert.equal(await relay.send(frame.text, 116_000), true);
    assert.deepEqual(await complete, { outcome: "judge-result", result: receipt });
    const replay = history.call(active ?? undefined, operation, signal, window);
    pending.resolve();
    await replay;
    assert.equal(await history.judgeCancellation, true);
    return refusal;
  }, timer);
  const reply = judge.request({ ...judgeRequest, subscription: 1 }, context.signal);
  await Promise.race([pending.promise, reply.then(result => assert.fail(JSON.stringify(result)))]);
  now = 116_000;
  context.mock.timers.tick(1);
  assert.equal(history.busy, false);
  assert.equal(await cancelled.promise, 116_000);
  assert.equal((await reply)?.kind, "judge");
  assert.equal(link.outcome.kind, "held");
});

void test("a receipt read after a late settlement still reaches the writer inside the readback share", options, async context => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const timer = Object.assign(new ManualTimer(), { now: () => now });
  const requests: string[] = [];
  const socket = Object.assign(fakeSocket(), { sendWithReceipt: (text: string) => {
    if (parseReviewHistoryControl(text) === undefined) requests.push(text);
    return Promise.resolve(true);
  } });
  const link = new OwnedSocket(socket, "review control", { closeGraceMs: 1_000, onDiagnostic: () => undefined, onLeaked: () => undefined });
  const history = new ReviewHistoryClient({ dataHostNodeId: "review-host" }, credential.nodeId, () => true);
  const receipts = { name: "judge.preflight", arguments: { subscription: 1, check: "receipts", roundKey: "round", judgeRunId: "run",
    claimOperationId: "claim", completeOperationId: "complete", failOperationId: "fail" } } satisfies ReviewHistoryOperation;
  const readiness = { name: "judge.preflight", arguments: { subscription: 1, check: "readiness", roundKey: "round" } } satisfies ReviewHistoryOperation;
  const judge = new LocalReviewJudge(() => link, () => false, async (_request, active, signal, window) => {
    now = 116_500;
    assert.deepEqual(await history.call(active ?? undefined, readiness, signal, window), reviewHistoryDeliveryFailure(false));
    const read = history.call(active ?? undefined, receipts, signal, window);
    await nextTurn();
    assert.equal(history.busy, true);
    assert.equal(requests.length > 0, true);
    history.close();
    await read;
    return refusal;
  }, timer);
  assert.equal((await judge.request({ ...judgeRequest, subscription: 1 }, context.signal))?.kind, "judge");
});

void test("a history call waits behind a pending cancel on the same control leg", options, async context => {
  for (const delivered of [true, false]) {
    const kinds: string[] = [];
    const cancelReceipt = Promise.withResolvers<boolean>();
    const socket = Object.assign(fakeSocket(), { sendWithReceipt: (text: string) => {
      const kind = parseReviewHistoryControl(text)?.kind ?? "request";
      kinds.push(kind);
      return kind === "cancel" ? cancelReceipt.promise : Promise.resolve(true);
    } });
    const link = new OwnedSocket(socket, "review control", { closeGraceMs: 1_000, onDiagnostic: () => undefined, onLeaked: () => undefined });
    const history = new ReviewHistoryClient({ dataHostNodeId: "review-host" }, credential.nodeId, () => true);
    const abandoned = new AbortController();
    const first = history.call(link, query, abandoned.signal);
    await nextTurn();
    abandoned.abort();
    assert.deepEqual(await first, reviewHistoryDeliveryFailure(true));
    const next = history.call(link, query, context.signal);
    await nextTurn();
    assert.deepEqual(kinds, ["request", "cancel"]);
    cancelReceipt.resolve(delivered);
    if (delivered) {
      while (kinds.length < 3) await nextTurn();
      assert.deepEqual(kinds, ["request", "cancel", "request"]);
      history.close();
    }
    assert.deepEqual(await next, reviewHistoryDeliveryFailure(delivered));
    assert.deepEqual(kinds.length, delivered ? 3 : 2);
  }
});

void privateFixtureTest("only a stored skip replays after history failures", options, async context => {
  const { stateRoot, seed, writer, reader } = await judgeWriterFixture(context);
  const cases = [
    ["JUDGE_PREFLIGHT_UNCONFIRMED"],
    ["STORE_ERROR"],
    ["JUDGE_TERMINAL_IN_DOUBT"],
    ["JUDGE_LEASE_NOT_HELD"],
    ["JUDGE_PREFLIGHT_UNCONFIRMED", "STORE_ERROR"],
  ] as const;
  const observed = [];
  try {
    for (const [index, failures] of cases.entries()) {
      const invocationId = "skip-retry-" + index;
      const recorded = writer.recordRound({ ...seed.input, correlationId: invocationId }, seed.context.timestamp);
      assert.ok(recorded.ok);
      const request = { name: "review_judge_round", invocationId,
        arguments: { roundKey: recorded.roundKey, repoRoot: stateRoot, skip: true } } satisfies LocalReviewJudgeRequest;
      let executions = 0;
      const judge = new LocalReviewJudge(() => testControl, () => false, (invocation, _link, signal, window) => {
        const failure = failures[executions++];
        let claimed = false;
        return runReviewJudgeRound(invocation.arguments, (operation): Promise<ReviewHistoryResult> => {
          if (operation.name === "judge.runs") {
            const result = failure === "STORE_ERROR" || (failure === "JUDGE_PREFLIGHT_UNCONFIRMED" && claimed)
              ? { ok: false, code: "STORE_ERROR", message: "Review history lock is busy" }
              : { ok: true, runs: reader.queryJudgeRuns(recorded.roundKey, seed.context.timestamp) };
            return Promise.resolve({ outcome: "judge-result", result });
          }
          window.markWrite();
          if (operation.name === "judge.skip" && failure === "JUDGE_LEASE_NOT_HELD") {
            return Promise.resolve({ outcome: "judge-result", result: { ok: false, code: failure, message: "Judge claim is no longer held" } });
          }
          const result = writer.writeJudge(credential.nodeId, operation);
          if (operation.name === "judge.claim") claimed = result.ok && result.status === "claimed";
          return Promise.resolve(operation.name === "judge.skip" && failure === "JUDGE_TERMINAL_IN_DOUBT"
            ? { outcome: "delivery-unconfirmed" } : { outcome: "judge-result", result });
        }, { callerNodeId: credential.nodeId, signal, waitForHistoryRetry: () => Promise.resolve(),
          skipInvocation: { id: invocation.invocationId, credentialRef: invocation.credentialRef } });
      });
      const statuses: string[] = [];
      const runIds: (string | null)[] = [];
      for (let attempt = 0; attempt < failures.length + 2; attempt++) {
        const reply = await judge.request(request, context.signal);
        assert.ok(reply?.kind === "judge");
        const { result } = reply;
        statuses.push(result.status === "failed" ? result.code : result.status);
        runIds.push(result.judgeRunId);
      }
      const rows = reader.queryJudgeRuns(recorded.roundKey, seed.context.timestamp).filter(({ status }) => status === "skipped");
      const receiptMatches = rows.length === 1 && runIds.slice(-2).every(id => id === rows[0]?.judgeRunId);
      observed.push({ statuses, executions, skippedRows: rows.length, receiptMatches });
    }
  } finally { reader.close(); writer.close(); }
  assert.deepEqual(observed, cases.map(failures => ({
    statuses: [...failures, "skipped", "skipped"], executions: failures.length + 1, skippedRows: 1, receiptMatches: true,
  })));
});

void test("retries after shared history contention and an oversized reply", options, async context => {
  let calls = 0;
  let historyBusy = true;
  const judge = new LocalReviewJudge(() => testControl, () => historyBusy, () => {
    if (++calls === 1) return Promise.resolve({ ...refusal, code: "HISTORY_UNAVAILABLE" });
    return Promise.resolve({ ...refusal, message: "x".repeat(MAX_LOCAL_JUDGE_REPLY_BYTES) });
  });
  assert.deepEqual(await judge.request(judgeRequest, context.signal), judgeUnavailable("busy"));
  historyBusy = false;
  assert.deepEqual(await judge.request(judgeRequest, context.signal),
    { ...judgeReply, result: { ...refusal, code: "HISTORY_UNAVAILABLE" } });
  const replies = [await judge.request(judgeRequest, context.signal), await judge.request(judgeRequest, context.signal)];
  assert.deepEqual(replies, [judgeUnavailable("reply-too-large"), judgeUnavailable("reply-too-large")]);
  assert.equal(calls, 3);
});

void test("a full skip replay cache admits a new invocation", options, async context => {
  let executions = 0;
  const judge = new LocalReviewJudge(() => testControl, () => false, (_invocation, _link, _signal, window) => {
    window.markWrite();
    executions++;
    return Promise.resolve(skipped);
  });
  const request = { ...judgeRequest, arguments: { ...judgeRequest.arguments, skip: true } };
  for (let index = 0; index <= 1024; index++) {
    const invocationId = "skip-cache-" + index;
    assert.deepEqual(await judge.request({ ...request, invocationId }, context.signal), { ...judgeReply, invocationId, result: skipped });
  }
  const invocationId = "skip-cache-0";
  assert.deepEqual(await judge.request({ ...request, invocationId }, context.signal), { ...judgeReply, invocationId, result: skipped });
  assert.equal(executions, 1026);
});

void test("control ownership loss and shutdown cancel the active judge history read", options, async context => {
  const hello = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 } as const;
  for (const reason of ["control-unavailable", "stopped"]) {
    const socket = fakeSocket();
    const read = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const connector = shutdownFixture({
      reviewHistory: { dataHostNodeId: "review-host" },
      feedSource: { nodeId: "gateway", subscribe(_listener, lifecycle) { lifecycle.open(1); return () => undefined; } },
      socketFactory: () => ({ ...socket, sendWithReceipt(text) {
        socket.send(text);
        if (isReviewHistoryPart(text)) read.resolve();
        return text === "connector.review-history.cancel:1" ? receipt.promise : Promise.resolve(true);
      } }),
    });
    context.after(() => { receipt.resolve(true); return connector.stop(); });
    connector.start();
    socket.open();
    socket.receive(serializeFrame(hello));
    const pending = connector.callLocalReviewJudge({ ...judgeRequest, arguments: { ...judgeRequest.arguments, skip: true } }, context.signal);
    await Promise.race([read.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
    if (reason === "control-unavailable") {
      socket.receive(serializeFrame({ ...hello, nodeId: "another-node" }));
      socket.receive(serializeFrame(hello));
    }
    const stop = connector.stop();
    await nextTurn(undefined, { signal: context.signal });
    assert.equal(socket.closedWith, undefined);
    assert.ok(socket.sent.includes("connector.review-history.cancel:1"));
    receipt.resolve(true);
    await stop;
    assert.equal(socket.closedWith, "connector stopping");
    assert.deepEqual(await pending, judgeUnavailable(reason));
  }
});

const completedRound = { ok: true, status: "completed", judgeRunId: "paid-run", costUsd: 0.01, costStatus: "known", costUnavailable: null,
  judgments: 36, routings: 36, published: 36, queued: 0, suppressRecommended: 0 } as const;
const paidTier = { model: "gemini-helium", effort: "medium", pool: "dollars", route: "direct" } as const;
const recordedPaidTier = { model: paidTier.model, effort: paidTier.effort };

void test("a paid round plans 36 findings inside the paid budget and names a round too large to fit, logging it once", options, async context => {
  const lines: string[] = [];
  const timer = Object.assign(new ManualTimer(), { now: () => 1_000_000 });
  const judge = new LocalReviewJudge(() => testControl, () => false, (request, _link, _signal, window) => {
    assert.equal(window.paid, true);
    window.budget.plan(Number(request.arguments.roundKey));
    return Promise.resolve({ result: completedRound, tier: paidTier });
  }, timer, line => { lines.push(line); });
  const paid = (findings: number) => ({ ...judgeRequest, invocationId: `paid-${findings}`, credentialRef: "seat-Fixt01",
    arguments: { ...judgeRequest.arguments, roundKey: String(findings) } });
  assert.deepEqual(await judge.request(paid(36), context.signal), { kind: "judge", invocationId: "paid-36", result: completedRound, tier: paidTier });
  assert.deepEqual(await judge.request(paid(44), context.signal), judgeUnavailable("round-too-large", "paid-44"));
  assert.deepEqual(lines, ["Review judge paid-44: refused (round-too-large): A round of 44 findings needs 904000 ms, over the 900000 ms ceiling"]);
  await judge.stop();
});

void test("a refused or failed judge request gets a named reason and one connector log line", options, async context => {
  const lines: string[] = [];
  const outcomes: (Error | typeof refusal)[] = [
    new LocalJudgeRefusal("credential-unavailable", "Judge credential handoff could not be verified: Invalid judge credential route"), refusal,
  ];
  const judge = new LocalReviewJudge(() => testControl, () => false, () => {
    const next = outcomes.shift() ?? assert.fail("Unexpected judge run");
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }, Object.assign(new ManualTimer(), { now: () => 1_000_000 }), line => { lines.push(line); });
  assert.deepEqual(await judge.request({ ...judgeRequest, invocationId: "refused" }, context.signal), judgeUnavailable("credential-unavailable", "refused"));
  assert.deepEqual(await judge.request({ ...judgeRequest, invocationId: "failed" }, context.signal), { kind: "judge", invocationId: "failed", result: refusal });
  assert.deepEqual(lines, [
    "Review judge refused: refused (credential-unavailable): Judge credential handoff could not be verified: Invalid judge credential route",
    "Review judge failed: failed (JUDGE_CLAIM_UNAVAILABLE)",
  ]);
  await judge.stop();
});

void test("a paid round may claim, check its lease and write its completion or failure, and nothing a skip or subscription round writes", () => {
  const owner = { roundKey: "round", judgeRunId: "run", claimOperationId: "claim" };
  const allowed = (operation: Record<string, unknown>) => allowsPaidJudgeOperation(operation as ReviewHistoryOperation);
  assert.deepEqual([
    { name: "judge.runs", arguments: { roundKey: "round" } },
    { name: "judge.claim", operationId: "claim", arguments: { ...owner, details: { skip: false, model: "gemini-helium", effort: "medium" } } },
    { name: "judge.preflight", arguments: owner },
    { name: "judge.complete", operationId: "done", arguments: { judgeRunId: "run", details: { roundKey: "round" } } },
    { name: "judge.fail", operationId: "fail", arguments: { judgeRunId: "run", details: { roundKey: "round" } } },
  ].map(allowed), [true, true, true, true, true]);
  assert.deepEqual([
    { name: "judge.claim", operationId: "claim", arguments: { ...owner, details: { skip: true, model: "operator-skip", effort: "none" } } },
    { name: "judge.claim", operationId: "claim", arguments: { ...owner, details: { skip: false, subscription: 1 } } },
    { name: "judge.preflight", arguments: { ...owner, subscription: 1, check: "grant" } },
    { name: "judge.complete", operationId: "done", arguments: { judgeRunId: "run", details: { subscription: 1 } } },
    { name: "judge.skip", operationId: "skip", arguments: { judgeRunId: "run", details: {} } },
  ].map(allowed), [false, false, false, false, false]);
});

void test("the connector runs a credentialRef judge request through its paid judge instead of answering delivery-unconfirmed", options, async context => {
  const hello = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 } as const;
  const socket = fakeSocket();
  const verified: string[] = [];
  const connector = shutdownFixture({
    reviewHistory: { dataHostNodeId: "review-host" },
    feedSource: { nodeId: "gateway", subscribe(_listener, lifecycle) { lifecycle.open(1); return () => undefined; } },
    socketFactory: () => socket,
    paidJudge: {
      verify: reference => { verified.push(reference); throw new LocalJudgeRefusal("credential-unavailable", "Fixture handoff refused"); },
      admit: () => assert.fail("Unexpected paid admission"),
    },
  });
  context.after(() => connector.stop());
  connector.start();
  socket.open();
  socket.receive(serializeFrame(hello));
  const reply = await connector.callLocalReviewJudge({ ...judgeRequest, credentialRef: "seat-Fixt01" }, context.signal);
  assert.deepEqual(reply, judgeUnavailable("credential-unavailable"));
  assert.deepEqual(verified, ["seat-Fixt01"], "the paid request never reached the paid judge's handoff check");
});

void test("a judge with an account setting refuses a paid round before its handoff is checked, and still takes a skip", options, async context => {
  const hello = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 } as const;
  const historyAsked = Promise.withResolvers<void>();
  const base = fakeSocket();
  const send = base.send;
  const socket = Object.assign(base, { send: (text: string) => { send(text); if (text.includes("review-history")) historyAsked.resolve(); } });
  const connector = shutdownFixture({
    reviewHistory: { dataHostNodeId: "review-host" },
    feedSource: { nodeId: "gateway", subscribe(_listener, lifecycle) { lifecycle.open(1); return () => undefined; } },
    socketFactory: () => socket,
    subscriptionJudge: createSubscriptionJudge(
      { command: "/unused", registryPath: "/unused", profile: "/unused", account: "judge@example.invalid" },
      {} as Parameters<typeof createSubscriptionJudge>[1]),
    paidJudge: { verify: () => assert.fail("Checked the paid handoff"), admit: () => assert.fail("Unexpected paid admission") },
  });
  context.after(() => connector.stop());
  connector.start();
  socket.open();
  socket.receive(serializeFrame(hello));
  const reply = await connector.callLocalReviewJudge({ ...judgeRequest, credentialRef: "seat-Fixt01" }, context.signal);
  assert.deepEqual(reply, { kind: "judge", invocationId: judgeRequest.invocationId, result: { ok: false, status: "failed",
    judgeRunId: null, code: "transport_failed", costUsd: null, costStatus: "unknown",
    message: "Paid rounds are off while a judge account is set" } });
  void connector.callLocalReviewJudge({ ...judgeRequest, invocationId: "skip-1", credentialRef: "seat-Fixt02",
    arguments: { ...judgeRequest.arguments, skip: true } }, context.signal);
  await historyAsked.promise;
});

type PaidVariant = Readonly<{ complete?: true; dropTerminal?: true; uncodedFailure?: true; registryMissing?: true;
  runsReply?: ReviewHistoryResult; claimReply?: ReviewHistoryResult }>;

/**
 * A paid round through runPaidJudgeRound and a real store. The real createPaidJudge admit refuses a round too large to plan,
 * so no process or provider runs; `complete` stands in an admission that scores every finding at a known cost.
 */
async function paidStoreRound(context: TestContext, findingCount: number, variant: PaidVariant = {}) {
  const { stateRoot, seed, writer, reader, writerOptions, closeBeforeRemove, advanceClock } = await judgeWriterFixture(context);
  closeBeforeRemove.push(() => reader.close(), () => writer.close());
  const findings = Array.from({ length: findingCount }, (_, index) =>
    ({ ...seed.input.findings[index % seed.input.findings.length]!, id: `finding-${index + 1}` }));
  const recorded = writer.recordRound({ ...seed.input, findings }, seed.context.timestamp);
  assert.ok(recorded.ok, "the fixture round was not recorded");
  const { roundKey } = recorded;
  const registry = join(stateRoot, "models.env");
  await writeFile(registry, "MODEL_JUDGE=gemini-helium\nEFFORT_JUDGE=medium\nPOOL_JUDGE=dollars\nBUDGET_JUDGE=0.50\n");
  const historyCalls: string[] = [];
  const callHistory: JudgeHistoryCall = operation => {
    historyCalls.push(operation.name);
    if (operation.name === "judge.runs" && variant.runsReply) return Promise.resolve(variant.runsReply);
    if (operation.name === "judge.claim" && variant.claimReply) return Promise.resolve(variant.claimReply);
    if (variant.dropTerminal && (operation.name === "judge.complete" || operation.name === "judge.fail")) {
      return Promise.resolve({ outcome: "delivery-unconfirmed" } as ReviewHistoryResult);
    }
    const runs = (key: string) => reader.queryJudgeRuns(key, seed.context.timestamp)
      .map(run => variant.uncodedFailure ? { ...run, failureCode: null } : run);
    const result = operation.name === "judge.preflight" ? readJudgePreflight(writerOptions, credential.nodeId, operation.arguments)
      : operation.name === "judge.runs" ? { ok: true, runs: runs(operation.arguments.roundKey) }
        : operation.name === "judge.routing-counts" ? { ok: true, ...reader.queryJudgeRoutingCounts(operation.arguments.roundKey) }
          : writer.writeJudge(credential.nodeId, operation);
    return Promise.resolve({ outcome: "judge-result", result } as ReviewHistoryResult);
  };
  const paidJudge = createPaidJudge(stateRoot, { directory: join(stateRoot, "admission"), nodeId: credential.nodeId, uid: 0 });
  const route = { kind: "direct" } as ReturnType<typeof paidJudge.verify>;
  let admissions = 0;
  const { judgeVersion, rulesetVersion } = subscriptionJudgeIdentity;
  const judgments = findings.map(({ id }, rank) => ({ findingId: id, judgeVersion, rulesetVersion, reasoning: "Fixture",
    confidence: 1, rank, route: "queue" as const, reason: "Fixture", evidenceIds: [], recordedAt: seed.context.timestamp }));
  const scored = { ok: true as const, cost: { costUsd: 0.0123, ratedCostUsd: 0.0123, costUnavailable: null }, decision: { judgeVersion, judgments,
    recommendations: judgments.map(({ findingId }) => ({ findingId, judgeVersion, rulesetVersion, recommendedRoute: "queue" as const })) } };
  const environment: NodeJS.ProcessEnv = { MODELS_ENV: variant.registryMissing ? join(stateRoot, "absent.env") : registry };
  const open = () => new LocalReviewJudge(() => testControl, () => false, (request, _link, signal, window) =>
    runPaidJudgeRound(request, callHistory, { callerNodeId: credential.nodeId, signal,
      waitForHistoryRetry: () => Promise.resolve(), environment,
      admitExecution: variant.complete ? () => { admissions++; return Promise.resolve(scored); } : paidJudge.admit(signal, window.budget, route) }),
    Object.assign(new ManualTimer(), { now: () => 0 }), () => undefined);
  // The owner mints a fresh handoff directory for every launch, so each retry carries a new reference.
  let references = 0;
  const request = (invocationId: string) => ({ ...judgeRequest, invocationId, credentialRef: `seat-Fixt${String(++references).padStart(2, "0")}`,
    arguments: { ...judgeRequest.arguments, roundKey } });
  const runs = () => reader.queryJudgeRuns(roundKey, seed.context.timestamp);
  const recordAnotherRound = () => {
    const another = writer.recordRound({ ...seed.input, findings, correlationId: "another-round" }, seed.context.timestamp);
    assert.ok(another.ok, "the second fixture round was not recorded");
    return another.roundKey;
  };
  return { open, request, historyCalls, runs, advanceClock, registry, environment, recordAnotherRound, admissions: () => admissions };
}

void privateFixtureTest("a paid round too large for the real paid admit is recorded as a budget_exhausted failure, not left claimed", options, async context => {
  const round = await paidStoreRound(context, 44);
  const judge = round.open();
  const reply = await judge.request(round.request("paid-44"), context.signal);
  assert.ok(reply?.kind === "judge" && reply.result.ok === false && reply.result.status === "failed" && reply.result.code === "budget_exhausted",
    `expected a recorded budget_exhausted failure, got ${JSON.stringify(reply)}`);
  assert.ok(round.historyCalls.includes("judge.fail"), "the failure never reached the writer");
  assert.deepEqual(round.runs().map(({ status }) => status), ["failed"], "the claim was left open");
  await judge.stop();
});

void privateFixtureTest("a paid retry with the same invocation ID and a fresh handoff replays its settled failure without a new claim, and a new ID claims again", options, async context => {
  const round = await paidStoreRound(context, 44);
  const claims = () => round.historyCalls.filter(name => name === "judge.claim").length;
  let judge = round.open();
  const first = await judge.request(round.request("paid-retry"), context.signal);
  assert.ok(first?.kind === "judge" && first.result.status === "failed", JSON.stringify(first));
  const callsBefore = round.historyCalls.length;
  assert.deepEqual(await judge.request(round.request("paid-retry"), context.signal), first);
  assert.equal(round.historyCalls.length, callsBefore, "the live connector did not replay the settled reply");
  await judge.stop();
  judge = round.open();
  const replay = await judge.request(round.request("paid-retry"), context.signal);
  assert.ok(replay?.kind === "judge" && replay.result.ok === false && replay.result.status === "failed" &&
    replay.result.code === "budget_exhausted" && replay.result.judgeRunId === first.result.judgeRunId && replay.replayed === true &&
    JSON.stringify(replay.tier) === JSON.stringify(recordedPaidTier),
    `a restarted connector did not replay the recorded run, got ${JSON.stringify(replay)}`);
  assert.equal(claims(), 1, "a same-ID retry claimed again");
  const fresh = await judge.request(round.request("paid-new"), context.signal);
  assert.ok(fresh?.kind === "judge" && fresh.result.judgeRunId !== first.result.judgeRunId, JSON.stringify(fresh));
  assert.equal(claims(), 2, "a new invocation ID did not claim");
  await judge.stop();
});

void test("a paid reply in doubt or still in progress is never kept for replay, and a settled one is", options, async context => {
  const inDoubt = (code: string) => ({ result: { ...refusal, code, judgeRunId: "paid-run" } });
  const claimed = { result: { ok: true, status: "noop", runStatus: "claimed", judgeRunId: "paid-run", message: "Claimed",
    costUsd: null, costStatus: "unknown" } } as const;
  const settled = { result: { ...refusal, code: "budget_exhausted", judgeRunId: "paid-run" },
    receipt: { ok: true, status: "failed", operationId: "fail", judgeRunId: "paid-run", roundKey: "round" } } as const;
  const observed: [string, number][] = [];
  for (const [label, outcome] of [["JUDGE_CLAIM_IN_DOUBT", inDoubt("JUDGE_CLAIM_IN_DOUBT")], ["JUDGE_TERMINAL_IN_DOUBT", inDoubt("JUDGE_TERMINAL_IN_DOUBT")],
    ["claimed noop", claimed], ["settled failure", settled]] as const) {
    let runs = 0;
    const judge = new LocalReviewJudge(() => testControl, () => false, () => { runs++; return Promise.resolve(outcome); },
      Object.assign(new ManualTimer(), { now: () => 0 }), () => undefined);
    for (const credentialRef of ["seat-Fixt01", "seat-Fixt02"]) await judge.request({ ...judgeRequest, credentialRef }, context.signal);
    observed.push([label, runs]);
    await judge.stop();
  }
  assert.deepEqual(observed, [["JUDGE_CLAIM_IN_DOUBT", 2], ["JUDGE_TERMINAL_IN_DOUBT", 2], ["claimed noop", 2], ["settled failure", 1]]);
});

void privateFixtureTest("a restarted connector replays a completed paid run with its recorded cost and tier, without claiming or scoring again", options, async context => {
  const round = await paidStoreRound(context, 2, { complete: true });
  let judge = round.open();
  const first = await judge.request(round.request("paid-done"), context.signal);
  assert.ok(first?.kind === "judge" && first.result.status === "completed", JSON.stringify(first));
  await judge.stop();
  judge = round.open();
  const replay = await judge.request(round.request("paid-done"), context.signal);
  assert.ok(replay?.kind === "judge", JSON.stringify(replay));
  assert.deepEqual({ ...replay, result: { ...replay.result, message: undefined } }, { kind: "judge", invocationId: "paid-done", replayed: true,
    tier: recordedPaidTier, result: { ok: true, status: "noop", runStatus: "completed", judgeRunId: first.result.judgeRunId, message: undefined,
      costUsd: 0.0123, costStatus: "known", costUnavailable: null, published: 0, queued: 2, suppressRecommended: 0 } });
  assert.deepEqual([round.historyCalls.filter(name => name === "judge.claim").length, round.admissions()], [1, 1], "the replay claimed or scored again");
  await judge.stop();
});

void privateFixtureTest("a replay after the route changes shows no pool or route, and its cost is unchanged", options, async context => {
  const round = await paidStoreRound(context, 2, { complete: true });
  const judgeKeys = "MODEL_JUDGE=fixture-judge\nEFFORT_JUDGE=medium\nBUDGET_JUDGE=0.50\n";
  await writeFile(round.registry, judgeKeys + "POOL_JUDGE=gateway-budget\nGATEWAY_BASE_URL=http://127.0.0.1:9/v1\n" +
    "MODEL_JUDGE_GATEWAY=fixture-judge\nEFFORT_JUDGE_GATEWAY=medium\nPOOL_JUDGE_GATEWAY=gateway-budget\n");
  let judge = round.open();
  const first = await judge.request(round.request("paid-rerouted"), context.signal);
  assert.ok(first?.kind === "judge" && first.result.status === "completed", JSON.stringify(first));
  assert.deepEqual(first.tier, { model: "fixture-judge", effort: "medium", pool: "gateway-budget", route: "gateway" });
  await judge.stop();
  await writeFile(round.registry, judgeKeys + "POOL_JUDGE=dollars\n");
  round.environment.CRITIC_BILLING = "personal";
  judge = round.open();
  const replay = await judge.request(round.request("paid-rerouted"), context.signal);
  assert.ok(replay?.kind === "judge" && replay.result.status === "noop", JSON.stringify(replay));
  assert.deepEqual(replay.tier, { model: "fixture-judge", effort: "medium" });
  assert.deepEqual([replay.result.costUsd, replay.result.costStatus], [0.0123, "known"]);
  await judge.stop();
});

void privateFixtureTest("a paid run still claimed reports in progress with unknown cost, and once stale names a new operation ID", options, async context => {
  const round = await paidStoreRound(context, 2, { complete: true, dropTerminal: true });
  const judge = round.open();
  const lost = await judge.request(round.request("paid-lost"), context.signal);
  assert.ok(lost?.kind === "judge" && lost.result.ok === false, JSON.stringify(lost));
  const running = await judge.request(round.request("paid-lost"), context.signal);
  assert.ok(running?.kind === "judge" && running.result.status === "noop" && running.result.runStatus === "claimed" &&
    running.result.costStatus === "unknown" && running.replayed === undefined, `expected the run in progress, got ${JSON.stringify(running)}`);
  round.advanceClock(2 * 3_600_000);
  const stale = await judge.request(round.request("paid-lost"), context.signal);
  assert.ok(stale?.kind === "judge" && stale.result.ok === false && stale.result.status === "failed" && stale.result.code === "JUDGE_RUN_STALE" &&
    /new operation ID/u.test(stale.result.message) && stale.result.costStatus === "unknown", `expected a stale run, got ${JSON.stringify(stale)}`);
  assert.deepEqual([round.historyCalls.filter(name => name === "judge.claim").length, round.admissions()], [1, 1], "a retry claimed or scored again");
  await judge.stop();
});

void privateFixtureTest("every paid failure path reports a known cost only from a receipt or where nothing was claimed", options, async context => {
  const unconfirmed = { outcome: "delivery-unconfirmed" } as ReviewHistoryResult;
  const reported = (reply: LocalReviewJudgeReply | undefined) => reply?.kind === "judge"
    ? { code: reply.result.status === "failed" ? reply.result.code : reply.result.status, costUsd: reply.result.costUsd, costStatus: reply.result.costStatus }
    : { unavailable: reply?.reason };
  const once = async (variant: PaidVariant, findings = 2) => {
    const round = await paidStoreRound(context, findings, variant);
    const judge = round.open();
    const reply = await judge.request(round.request("paid-cost"), context.signal);
    await judge.stop();
    return { round, reply };
  };
  const observed: Record<string, unknown> = {};
  observed["history unavailable"] = reported((await once({ runsReply: { outcome: "unavailable", reason: "data-host-unavailable" } })).reply);
  observed["history unconfirmed"] = reported((await once({ runsReply: unconfirmed })).reply);
  observed["claim in doubt"] = reported((await once({ complete: true, claimReply: unconfirmed })).reply);
  observed["terminal in doubt"] = reported((await once({ complete: true, dropTerminal: true })).reply);
  const stale = await once({ complete: true, dropTerminal: true });
  stale.round.advanceClock(2 * 3_600_000);
  let judge = stale.round.open();
  observed["stale claim"] = reported(await judge.request(stale.round.request("paid-cost"), context.signal));
  await judge.stop();
  const uncoded = await once({ uncodedFailure: true }, 44);
  judge = uncoded.round.open();
  observed["invalid history: a failed run without a code"] = reported(await judge.request(uncoded.round.request("paid-cost"), context.signal));
  await judge.stop();
  const settled = await paidStoreRound(context, 2, { complete: true });
  judge = settled.open();
  await judge.request(settled.request("paid-cost"), context.signal);
  const reused = settled.request("paid-cost");
  const anotherRound = { ...reused, arguments: { ...reused.arguments, roundKey: settled.recordAnotherRound() } };
  observed.conflict = reported(await judge.request(anotherRound, context.signal));
  await judge.stop();
  judge = settled.open();
  observed["conflict after a restart"] = reported(await judge.request(anotherRound, context.signal));
  await judge.stop();
  observed["refusal before claim"] = reported((await once({ registryMissing: true })).reply);
  observed["claim refused before the operation ledger"] = reported((await once({ claimReply: { outcome: "denied", reason: "operation-denied" } })).reply);
  observed["settled completion"] = reported((await once({ complete: true })).reply);
  // Written from the contract, not the code: a cost is known only from a receipt, or as 0 when nothing was claimed.
  // A reply with no result carries no cost; the CLI reports both of those as unknown.
  const unknown = { costUsd: null, costStatus: "unknown" };
  assert.deepEqual(observed, {
    "history unavailable": { code: "HISTORY_UNAVAILABLE", ...unknown },
    "history unconfirmed": { code: "HISTORY_UNCONFIRMED", ...unknown },
    "claim in doubt": { code: "JUDGE_CLAIM_IN_DOUBT", ...unknown },
    "terminal in doubt": { code: "JUDGE_TERMINAL_IN_DOUBT", ...unknown },
    "stale claim": { code: "JUDGE_RUN_STALE", ...unknown },
    "invalid history: a failed run without a code": { code: "HISTORY_INVALID_REPLY", ...unknown },
    conflict: { unavailable: "conflict" },
    "conflict after a restart": { code: "OPERATION_CONFLICT", ...unknown },
    "refusal before claim": { code: "registry_missing", costUsd: 0, costStatus: "known" },
    "claim refused before the operation ledger": { code: "HISTORY_DENIED", ...unknown },
    "settled completion": { code: "completed", costUsd: 0.0123, costStatus: "known" },
  });
});
