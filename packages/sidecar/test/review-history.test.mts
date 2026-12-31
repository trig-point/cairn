import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { configureReviewHistoryHost, createReviewHistoryHost, FleetConnector, type ReviewHistoryRoute } from "@cairn/connector";
import type { CairnConfig } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION, decodeSocketText, encodeReviewHistoryFrame, isReviewHistoryPart, machineSubprotocols,
  MAX_REVIEW_HISTORY_FRAME_BYTES, parseReviewHistorySidecarFrame, ReviewHistoryTransfer, sendReviewHistoryText,
  type MachineCredential, type ReviewHistoryOperation, type ReviewHistoryResult,
} from "@cairn/contract/fleet";
import { openReviewHistory, provisionReviewReceipts } from "@cairn/review-store";
import type { ReviewRoundInput } from "@cairn/review-store/round";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { CorpusReadRouter } from "../src/corpus-read/index.ts";
import { readReviews } from "../src/host-review-reads.ts";
import { boardStep } from "../src/tracked-work-board-step.ts";
import { openUplinkSocket, scriptedFeedSource, startUplink, uplinkUrlFor, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { UPLINK_TEST_DEADLINE_MS, waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const member = { nodeId: "review-member", secret: "private-review-member-secret" };
const host = { nodeId: "review-host", secret: "private-review-host-secret" };
const corpusHost = { nodeId: "corpus-host", secret: "private-corpus-host-secret" };
const fixtures = new URL("../../review-store/test/", import.meta.url);
const captured = JSON.parse(readFileSync(new URL("fixtures/old-round-writer.json", fixtures), "utf8")) as {
  fixtures: [{ input: ReviewRoundInput; context: { timestamp: string }; expected: { events: string[] } }];
};
const { input, context: { timestamp }, expected } = captured.fixtures[0];
const oversized = "é".repeat(MAX_REVIEW_HISTORY_FRAME_BYTES / 2);

const record = (operationId: string): ReviewHistoryOperation => ({
  name: "review_record", operationId, arguments: { ...input, correlationId: operationId } as ReviewHistoryOperation["arguments"],
});
const query = (roundKey: string): ReviewHistoryOperation => ({ name: "review_query", arguments: { roundKey } });
const output = (result: unknown): ReviewHistoryResult =>
  ({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify(result) }] } });

async function historyWorld(register: ResourceRegistrar, canonicalNodeId = corpusHost.nodeId, updateHeld?: () => boolean) {
  const directory = mkdtempSync(join(tmpdir(), "review-route-"));
  register(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "private.sqlite");
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`BEGIN;
      ${readFileSync(new URL("./revision-2.sql", fixtures), "utf8")}
      INSERT INTO store_meta VALUES ('schema_revision', '2');
      COMMIT`);
  } finally {
    database.close();
  }
  provisionReviewReceipts({ databasePath, environment: {} });
  const configPath = join(directory, "config.json");
  const config = { daemon: { nodeId: host.nodeId }, reviewHistory: { dataHostNodeId: host.nodeId, databasePath },
    corpus: { canonicalNodeId } } as CairnConfig;
  let dropReply: (() => void) | undefined;
  const selectedHost = createReviewHistoryHost(config, databasePath, configPath, (operation, store) => {
    if (operation.name === "review_record") {
      const result = store.write({ operation: "round", input: operation.arguments as unknown as ReviewRoundInput, timestamp });
      dropReply?.();
      return output(result);
    }
    if (operation.name !== "review_query" || typeof operation.arguments.roundKey !== "string") {
      return { outcome: "denied", reason: "operation-denied" };
    }
    if (operation.arguments.roundKey === "oversized") return output(oversized);
    const row = store.readRound(operation.arguments.roundKey);
    return output(row?.round.round_key ?? null);
  });
  const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, reviewDataHostNodeId: host.nodeId,
    verifier: new StaticMachineRegistry([member, host, corpusHost]), helloTimeoutMs: 2_000, canonicalCorpusNodeId: canonicalNodeId, ...(updateHeld === undefined ? {} : { updateHeld }) });
  server.useCorpusReadRouter(new CorpusReadRouter({ canonicalNodeId }));
  const port = server.address().port;
  const connect = async (credential: MachineCredential, reviewHistory: ReviewHistoryRoute | undefined, beforeFeed?: ReviewHistoryOperation,
    corpusReader?: ConstructorParameters<typeof FleetConnector>[0]["corpusReader"]) => {
    let openFeed: (() => void) | undefined;
    let admitted = false;
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(port), credential, reviewHistory,
      ...(corpusReader === undefined ? {} : { corpusReader }),
      daemon: { clientSocketPath: join(directory, "unused"), protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      corpusRelay: { replyTimeoutMs: 600_000, readinessWaitMs: 30_000 },
      feedSource: beforeFeed === undefined ? scriptedFeedSource(credential.nodeId).source : {
        nodeId: credential.nodeId,
        subscribe(_listener, lifecycle) { openFeed = () => lifecycle.open(1); return () => undefined; },
      },
      onDiagnostic: (message) => { if (message === `connector admitted as node ${credential.nodeId}`) admitted = true; },
    });
    register(() => connector.stop());
    connector.start();
    if (beforeFeed !== undefined) {
      await waitForUplinkCondition(() => admitted && openFeed !== undefined, "hello acknowledged before feed");
      const result = await Promise.race([connector.callReviewHistory(beforeFeed), Promise.resolve("pending")]);
      assert.deepEqual(result, { outcome: "unavailable", reason: "data-host-unavailable" });
      openFeed!();
    }
    await waitForUplinkCondition(() => admitted && server.hasControlLeg(credential.nodeId), "review control leg admitted");
    return connector;
  };
  const adapterHost = createReviewHistoryHost(config, databasePath, configPath);
  const openHost = (route = selectedHost) => connect(host, route);
  const configuredHost = async (hostConfig: CairnConfig, localReader?: Parameters<typeof connect>[3], legacyPath = databasePath) => {
    const route = await configureReviewHistoryHost({ nodeId: host.nodeId, localReader,
      config: { ...hostConfig, reviewHistory: { ...hostConfig.reviewHistory!, serveOnDataHost: true } },
      environment: { CAIRN_REVIEW_DB: legacyPath, XDG_CONFIG_HOME: directory },
      relayRead: (request, signal) => connector.relayCorpusRead(request, signal) });
    const connector = await connect(host, route, undefined, localReader);
  };
  const openMember = (beforeFeed?: ReviewHistoryOperation) => connect(member, { dataHostNodeId: host.nodeId }, beforeFeed);
  const rounds = () => {
    const reader = openReviewHistory({ databasePath, environment: {} });
    try {
      return reader.readRows("review_round").map((row) => row.round_key);
    } finally {
      reader.close();
    }
  };
  const unavailableHost = createReviewHistoryHost({ ...config, reviewHistory: { dataHostNodeId: host.nodeId } }, configPath, configPath);
  return { server, directory, connect, openHost, configuredHost, openMember, selectedHost, adapterHost, unavailableHost, port, register, rounds, databasePath, config,
    drop: (callback: () => void) => { dropReply = () => { dropReply = undefined; callback(); }; } };
}

const report = { name: "review_report", arguments: { date: "2026-12-23" } } as const;

void test("the host reads a report and last rounds and approach checks from the data host, and names a data host that is not connected", async () => {
  let held = true;
  await withBoundedUplinkFixture(register => historyWorld(register, corpusHost.nodeId, () => held), async (world) => {
    assert.deepEqual(await world.server.readReviewHistory(member.nodeId, report),
      { outcome: "unavailable", reason: "data-host-unavailable" });
    await world.openHost(world.adapterHost);
    assert.deepEqual(await world.server.readReviewHistory(member.nodeId, report), { outcome: "unavailable", reason: "data-host-unavailable" });
    held = false;
    const reply = await world.server.readReviewHistory(member.nodeId, report);
    assert.ok(reply.outcome === "tool-result" && reply.result.isError !== true);
    const [content] = reply.result.content;
    assert.ok(typeof content?.text === "string");
    const body = JSON.parse(content.text) as { date: string; day: { rounds: number } };
    assert.deepEqual([body.date, body.day.rounds], ["2026-12-23", 0]);
    const pullRequests = [{ repository: "owner/repo", number: 7 }];
    const connector = await world.openMember();
    const check: ReviewHistoryOperation = { name: "approach_record", operationId: "approach", arguments: { tickets: ["CAI-1"], runId: "approach-run", round: "R2", complete: true,
      endedAt: "2026-12-24T11:00:00.000Z", seats: [{ seatId: "codex", word: "APPROVE" }] } };
    const stored = await connector.callReviewHistory(check);
    assert.ok(stored.outcome === "tool-result" && stored.result.isError !== true);
    const reviews = await readReviews((operation) => world.server.readReviewHistory(member.nodeId, operation), { pullRequests, tickets: ["CAI-1", "CAI-2"] }, () => new Date(timestamp));
    assert.deepEqual(reviews, { outcome: "read", snapshot: { pullRequests: [{ ...pullRequests[0], round: null }],
      tickets: [{ ticket: "CAI-1", check: { runId: "approach-run", result: "approved", approved: 1, asked: 1, at: "2026-12-24T11:00:00.000Z" } }, { ticket: "CAI-2", check: null }], links: [] }, readAt: new Date(timestamp).toISOString(), sourceChangedAt: null });
  });
});

void test("a count without a result reaches the board's stop with the reviewers it lacks", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    await world.openHost(world.adapterHost);
    const connector = await world.openMember();
    const head = "a".repeat(40);
    const stored = await connector.callReviewHistory({ name: "review_run_record", operationId: "panel", arguments: {
      version: 1, runId: "run", repository: "owner/repo", commit: head, tree: "b".repeat(40), targetBranch: "main", targetCommit: "c".repeat(40),
      mergeBase: "c".repeat(40), changedFiles: ["a.ts"], filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
      brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
      seats: [{ seatId: "sonnet", askedModel: "sonnet", cannotRunHere: false, votes: true, status: "unavailable", text: "",
        startedAt: timestamp, durationMs: 5 }] } });
    assert.ok(stored.outcome === "tool-result" && stored.result.isError !== true, JSON.stringify(stored));
    const reviews = await readReviews((operation) => world.server.readReviewHistory(member.nodeId, operation),
      { pullRequests: [{ repository: "owner/repo", number: 7, head }], tickets: [] }, () => new Date(timestamp));
    assert.ok(reviews.outcome === "read", JSON.stringify(reviews));
    const round = reviews.snapshot.pullRequests[0]!.round!;
    const at = timestamp;
    const answer = boardStep({ now: Date.parse(timestamp), issue: "issue", key: "CAI-1",
      ticket: { value: { category: "started", classLabels: ["standard"], blockedBy: [], descriptionWait: null }, readAt: at },
      plan: { value: null, readAt: at }, unconfirmed: "none", lanes: { seen: [], doubt: null, lastSeenOn: [], silent: [] },
      questions: { value: [], readAt: null }, delivery: { doubt: "pending" }, approach: { value: null, readAt: at }, requirements: "not-recorded", agents: [],
      pullRequests: { closed: null, doubt: null, readAt: at, open: [{ id: "owner/repo#7", head, draft: false, checks: "passed", readAt: at,
        review: { value: round, readAt: at } }] } }, { operatorFromRound: 4, operatorSteps: new Set(), clearedCauses: new Set() });
    assert.ok(answer.kind === "stop", JSON.stringify(answer));
    assert.deepEqual([answer.type, answer.facts.missing], ["review-no-result", ["two reviewers with two different models", "a report of what is set up from the 30 days before"]]);
  });
});

void test("a data host that leaves during the host's own read is reported as a failure", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    let stopped: Promise<void> | undefined;
    const dataHost = await world.openHost({ ...world.adapterHost, async serve(frame, isCurrent) {
      const reply = await world.adapterHost.serve!(frame, isCurrent);
      await (stopped = dataHost.stop());
      return reply;
    } });
    assert.deepEqual(await world.server.readReviewHistory(member.nodeId, report), { outcome: "delivery-unconfirmed" });
    await stopped;
  });
});

void test("records and reads by key over two control legs and retries a lost commit reply after restart", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const dataHost = await world.openHost();
    const executor = await world.openMember(record("before-first-feed"));
    let stopped: Promise<void> | undefined;
    world.drop(() => { stopped = dataHost.stop(); });
    const operation = record("receipt-after-restart");
    assert.deepEqual(await executor.callReviewHistory(operation), { outcome: "delivery-unconfirmed" });
    await stopped;
    await world.openHost();
    const roundKey = JSON.stringify([input.repo, "receipt-after-restart", input.targetRef]);
    assert.deepEqual(await executor.callReviewHistory(operation),
      output({ ok: true, status: "recorded", roundKey, eventCount: expected.events.length }));
    assert.deepEqual(await executor.callReviewHistory(query(roundKey)), output(roundKey));
    assert.deepEqual(world.rounds(), [roundKey]);
    assert.deepEqual(await executor.callReviewHistory(query(oversized)), { outcome: "unavailable", reason: "request-too-large" });
    const result = await executor.callReviewHistory(query("oversized"));
    assert.ok(result.outcome === "tool-result" && result.result.content[0]?.text === JSON.stringify(oversized));
  });
});

function enableJudgeWrites(world: Awaited<ReturnType<typeof historyWorld>>) {
  const database = new DatabaseSync(world.databasePath);
  try { database.exec(`BEGIN;\n${readFileSync(new URL("./judge-revision-2.sql", fixtures), "utf8")}\nCOMMIT`); }
  finally { database.close(); }
  return createReviewHistoryHost({ ...world.config, reviewHistory: {
    ...world.config.reviewHistory!, serveOnDataHost: true, judgeWrites: true,
  } }, world.databasePath, join(world.directory, "config.json"));
}

void test("authenticated judge skip replays its lost receipt on a restarted writer", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const route = enableJudgeWrites(world);
    const roundKey = JSON.stringify([input.repo, "judge-receipt", input.targetRef]);
    const original = await world.openHost();
    const executor = await world.openMember();
    assert.equal((await executor.callReviewHistory(record("judge-receipt"))).outcome, "tool-result");
    const owner = { roundKey, judgeRunId: "second-run", claimOperationId: "second-claim" };
    const claim = { name: "judge.claim", operationId: owner.claimOperationId,
      arguments: { roundKey, judgeRunId: owner.judgeRunId, details: { skip: true, model: "operator-skip", effort: "none" } } } as const;
    const denied = { outcome: "denied", reason: "operation-denied" };
    assert.deepEqual(await executor.callReviewHistory(claim), denied);
    await original.stop();
    const terminal: { operation: ReviewHistoryOperation; reply: ReviewHistoryResult }[] = [];
    let calls = 0;
    const committed = Promise.withResolvers<void>();
    const reclaimed = Promise.withResolvers<void>();
    const observe: ReviewHistoryRoute = { ...route, async serve(frame, isCurrent) {
      calls++;
      const skipping = frame.operation.name === "judge.skip";
      if (skipping && terminal.length > 0) await reclaimed.promise;
      const reply = await route.serve!(frame, isCurrent);
      if (skipping) {
        terminal.push({ operation: frame.operation, reply });
        if (terminal.length === 1) await writer.stop().finally(committed.resolve);
      }
      return reply;
    } };
    const writer = await world.openHost(observe);
    assert.deepEqual(await writer.callReviewHistory(claim), denied);
    const second = await world.connect(corpusHost, { dataHostNodeId: host.nodeId });
    const preflight = { name: "judge.preflight", arguments: owner } as const;
    const lease = { outcome: "judge-result", result: { ok: true, status: "live", callerNodeId: corpusHost.nodeId, ...owner } };
    const judge = (skip: boolean) => executor.callLocalReviewJudge({ name: "review_judge_round", invocationId: " judge-shared ",
      arguments: { roundKey, repoRoot: world.directory, skip } }, AbortSignal.timeout(UPLINK_TEST_DEADLINE_MS));
    const paid = await judge(false);
    assert.deepEqual(paid, { kind: "judge-unavailable", reason: "credential-unavailable", invocationId: " judge-shared " });
    const restart = committed.promise.then(async () => {
      await world.openHost(observe);
      assert.equal((await second.callReviewHistory(claim)).outcome, "judge-result");
      assert.deepEqual(await second.callReviewHistory(preflight), lease);
    }).finally(reclaimed.resolve);
    const [reply] = await Promise.all([judge(true), restart]);
    assert.ok(reply?.kind === "judge" && reply.result.status === "skipped");
    assert.deepEqual(terminal, [terminal[0], terminal[0]]);
    const priorCalls = calls;
    assert.deepEqual(await judge(false), { ...paid, reason: "conflict" });
    assert.equal(calls, priorCalls);
    assert.deepEqual(await second.callReviewHistory(preflight), lease);
    const ledger = new DatabaseSync(world.databasePath, { readOnly: true });
    try { assert.equal(ledger.prepare("SELECT count(*) AS count FROM review_judge_run WHERE round_key = ? AND status = 'skipped'").get(roundKey)?.count, 1); }
    finally { ledger.close(); }
  });
});

void test("authenticated judge skip replays its lost receipt on a restarted executor", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const route = enableJudgeWrites(world);
    const roundKey = JSON.stringify([input.repo, "executor-restart", input.targetRef]);
    const seed = await world.openHost();
    const terminal: ReviewHistoryResult[] = [];
    let stopped: Promise<void> | undefined;
    let executor = await world.openMember();
    assert.deepEqual(await executor.callReviewHistory(record("executor-restart")),
      output({ ok: true, status: "recorded", roundKey, eventCount: expected.events.length }));
    await seed.stop();
    await world.openHost({ ...route, async serve(frame, isCurrent) {
      const reply = await route.serve!(frame, isCurrent);
      if (frame.operation.name === "judge.skip") {
        terminal.push(reply);
        if (terminal.length === 1) await (stopped = executor.stop());
      }
      return reply;
    } });
    const judge = (invocationId: string) => executor.callLocalReviewJudge({ name: "review_judge_round", invocationId,
      arguments: { roundKey, repoRoot: world.directory, skip: true } }, AbortSignal.timeout(UPLINK_TEST_DEADLINE_MS));
    const lost = await judge(" replay-skip ");
    assert.deepEqual(lost, { kind: "judge-unavailable", reason: "in-doubt", invocationId: " replay-skip " });
    assert.ok(stopped);
    await stopped;
    executor = await world.openMember();
    const replay = await judge(" replay-skip ");
    const ledger = new DatabaseSync(world.databasePath, { readOnly: true });
    try {
      const skippedRows = () => ledger.prepare("SELECT count(*) AS count FROM review_judge_run WHERE round_key = ? AND status = 'skipped'").get(roundKey)?.count;
      assert.equal(skippedRows(), 1);
      assert.ok(replay?.kind === "judge" && replay.result.status === "skipped");
      assert.ok(terminal[0]?.outcome === "judge-result" && terminal[0].result.ok === true);
      assert.equal(replay.result.judgeRunId, terminal[0].result.judgeRunId);
      assert.deepEqual(terminal, [terminal[0], terminal[0]]);
      const fresh = await judge("new-skip");
      assert.ok(fresh?.kind === "judge" && fresh.result.status === "skipped");
      assert.equal(skippedRows(), 2);
      assert.notEqual(fresh.result.judgeRunId, replay.result.judgeRunId);
    } finally { ledger.close(); }
  });
});

void test("authenticated review legs deliver exact encoded replies above four MiB", async (context) => {
  const sizes = [4_194_303, 4_194_305, 5_121_619, 5_126_474, 8_388_608, 8_388_609];
  const fixtures = new Map(sizes.map((size) => {
    const result = { outcome: "tool-result", result: { content: [{ type: "text", text: "" }] } } as const;
    const envelope = { type: "connector.review-history.serve.reply", requestId: "0".repeat(36), name: "review_scorecard", result };
    const baseBytes = Buffer.byteLength(JSON.stringify(envelope));
    const unit = 'é"\\';
    const unitBytes = Buffer.byteLength(JSON.stringify(unit)) - 2;
    const text = unit.repeat(Math.floor((size - baseBytes) / unitBytes)) + "a".repeat((size - baseBytes) % unitBytes);
    const full = { ...result, result: { content: [{ type: "text", text }] } };
    assert.equal(Buffer.byteLength(JSON.stringify({ ...envelope, result: full })), size);
    return [size, full] as const;
  }));
  const operation = (size: number) => ({ name: "review_scorecard", arguments: { size } }) as const;
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    await world.openHost({ dataHostNodeId: host.nodeId, serve: ({ operation: request }) => {
      const result = "size" in request.arguments && fixtures.get(Number(request.arguments.size));
      assert.ok(result);
      return result;
    } });
    const executor = await world.openMember();
    for (const size of sizes.slice(0, -1)) {
      const received = await executor.callReviewHistory(operation(size));
      assert.equal(digest(received), digest(fixtures.get(size)), `reply at ${size} encoded bytes`);
      context.diagnostic(`Delivered ${size} encoded host bytes, ${Buffer.byteLength(JSON.stringify(fixtures.get(size)?.result))} tool result bytes`);
    }
    assert.deepEqual(await executor.callReviewHistory(operation(sizes.at(-1)!)), { outcome: "unavailable", reason: "reply-too-large" });
  });
});

void test("the wrong data host refuses the write before invoking the store", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const wrongHost = await world.connect(host, { ...world.selectedHost, dataHostNodeId: member.nodeId });
    const executor = await world.openMember();
    assert.deepEqual(await executor.callReviewHistory(record("wrong-host")), { outcome: "denied", reason: "wrong-data-host" });
    await wrongHost.stop();
    await world.connect(host, world.unavailableHost);
    const census = [{ seatId: "reviewer", outcome: { status: "reviewed", usage: null, text: "VERDICT: SHIP" }, inspected: [] }];
    assert.deepEqual(await executor.callReviewHistory({ name: "review_record", operationId: "missing-file", arguments: { repo: input.repo,
      correlationId: "missing-file", targetRef: input.targetRef, changedFiles: [], findings: [], census } }), { outcome: "unavailable", reason: "data-host-unavailable" });
    assert.deepEqual(await executor.callReviewHistory({ name: "review_backfill", arguments: {} }), { outcome: "tool-result", result: {
      isError: true, content: [{ type: "text", text: JSON.stringify({ code: "LEGACY_PREVIEW_UNAVAILABLE",
        message: "Previewing a legacy review batch is unavailable" }, null, 2) }] } });
    assert.deepEqual(world.rounds(), []);
  });
});

void test("review history refuses frames before hello and dispatches only complete transfers", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    await world.openHost();
    const premature = await openUplinkSocket(world.register, world.port, machineSubprotocols(member.secret));
    const rejection = Promise.race([
      once(premature, "close").then(([code]: [number]) => code),
      once(premature, "message").then(() => "admitted"),
    ]);
    const hello = (protocolVersion: number) => ({ type: "connector.hello", protocolVersion, forkCommit: "8504e5cf", daemonProtocolVersion: 20 });
    premature.send("connector.review-history.part:[]");
    premature.send(JSON.stringify(hello(CONNECTOR_PROTOCOL_VERSION)));
    assert.equal(await rejection, 1002);

    const socket = await openUplinkSocket(world.register, world.port, machineSubprotocols(member.secret));
    const transfer = new ReviewHistoryTransfer();
    const results: ReviewHistoryResult[] = [];
    socket.on("message", (data) => {
      const part = decodeSocketText(data);
      if (!isReviewHistoryPart(part)) return;
      const text = transfer.receive(part);
      const frame = text === undefined ? undefined : parseReviewHistorySidecarFrame(text);
      if (frame?.type === "connector.review-history.reply") results.push(frame.result);
    });
    const send = (frame: unknown) => socket.send(JSON.stringify(frame));
    const sendRecord = (sequence: number, complete: boolean) => {
      const text = encodeReviewHistoryFrame({ type: "connector.review-history.request", requestId: String(sequence),
        dataHostNodeId: host.nodeId, operation: record(`attempt-${sequence}`) });
      assert.ok(text);
      assert.ok(sendReviewHistoryText(text, (part) => {
        socket.send(complete ? part : part.replace(/,0,true,/u, ",0,false,"));
        return true;
      }));
    };
    send(hello(CONNECTOR_PROTOCOL_VERSION));
    send({ type: "connector.feed.status", status: "feed-available" });
    sendRecord(1, false);
    sendRecord(2, true);
    await waitForUplinkCondition(() => results.length > 0, "review history reply");
    assert.equal(results[0]?.outcome, "tool-result");
    assert.deepEqual(world.rounds(), [JSON.stringify([input.repo, "attempt-2", input.targetRef])]);
  });
});

void test("serves the default review tools over admitted control legs", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    await world.configuredHost(world.config);
    const executor = await world.openMember();
    const operation = { name: "review_record", operationId: "via-data-host", arguments: {
      repo: input.repo, correlationId: "via-data-host", targetRef: input.targetRef, changedFiles: [],
      census: [{ seatId: "reviewer", outcome: { status: "reviewed", usage: null, text: "VERDICT: SHIP", verdict: "SHIP" }, inspected: [] }],
      findings: [],
    } } satisfies ReviewHistoryOperation;
    const first = await executor.callReviewHistory(operation);
    const result = <Value,>(reply: ReviewHistoryResult): Value => {
      assert.equal(reply.outcome, "tool-result");
      assert.equal(reply.result.isError, undefined);
      const content = reply.result.content[0]?.text;
      assert.equal(typeof content, "string");
      return JSON.parse(content as string) as Value;
    };
    const { status, roundKey } = result<{ status: string; roundKey: string }>(first);
    assert.equal(status, "recorded");
    assert.deepEqual(await executor.callReviewHistory(operation), first);
    assert.equal(result<{ seat: string }[]>(await executor.callReviewHistory(query(roundKey)))[0]?.seat, "reviewer");
    assert.deepEqual(world.rounds(), [roundKey]);
  });
});

void test("review history cannot serve until explicitly enabled", async () => {
  await withBoundedUplinkFixture(historyWorld, async ({ config }) => {
    assert.equal(await configureReviewHistoryHost({ config, nodeId: host.nodeId, environment: {},
      relayRead: () => assert.fail("Disabled review history attempted a corpus read") }), undefined);
  });
});

void test("the configured host honors the legacy database path and verifies through both canonical routes", async () => {
  const { fixtures: [{ contract, document, expected }] } = JSON.parse(readFileSync(new URL("fixtures/scorecard-verify-oracle.json", fixtures), "utf8")) as {
    fixtures: [{ contract: ReviewHistoryOperation["arguments"] & { targetPath: string }; document: string; expected: unknown }];
  };
  const reader = { start() {}, stop: () => Promise.resolve(), current: () => ({ state: "ready", exitsInWindow: 0 } as const),
    call: () => Promise.resolve({ outcome: "answered", isError: false, text: "Document read", structuredContent: {
      path: contract.targetPath, content: document, redactions: 0, provenance: {
        review: { state: "unknown", basis: "fixture" }, agentWritten: { value: "unknown", basis: "fixture" },
        author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" },
      },
    } } as const) };
  for (const canonicalNodeId of [host.nodeId, corpusHost.nodeId]) {
    await withBoundedUplinkFixture((register) => historyWorld(register, canonicalNodeId), async (world) => {
      const local = canonicalNodeId === host.nodeId;
      const legacyPath = join(world.directory, "legacy.sqlite");
      if (local) copyFileSync(world.databasePath, legacyPath);
      else await world.connect(corpusHost, undefined, undefined, reader);
      await world.configuredHost(world.config, local ? reader : undefined, local ? legacyPath : world.databasePath);
      const executor = await world.openMember();
      if (local) assert.deepEqual(await executor.callReviewHistory({ name: "review_scorecard", arguments: {} }),
        { outcome: "unavailable", reason: "data-host-unavailable" });
      assert.deepEqual(await executor.callReviewHistory({ name: "review_scorecard_verify", arguments: { contract } }),
        { outcome: "tool-result", result: expected }, canonicalNodeId);
    });
  }
});

void test("scorecard verify refuses an unreachable canonical host and reads neither a local decoy corpus nor SQLite", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const targetPath = "_global/personal/agent-orchestration/pr-review-model-scorecard-v7-analysis.md";
    const decoy = join(world.directory, "decoy");
    mkdirSync(dirname(join(decoy, targetPath)), { recursive: true });
    writeFileSync(join(decoy, targetPath), "## Running totals\n<!-- cairn:running-totals:begin v1 -->\n<!-- cairn:running-totals:end -->\n");
    const absentDatabase = join(world.directory, "absent.sqlite");
    await world.configuredHost({ ...world.config, reviewHistory: { ...world.config.reviewHistory!, databasePath: absentDatabase },
      corpus: { ...world.config.corpus, authoringRoot: decoy } }, undefined, absentDatabase);
    const executor = await world.openMember();
    const contract = { targetPath, rowLabels: [], blockquoteCount: 0, totals: {}, floor: 1 };
    const refusal = { code: "STORE_ERROR", message: "[host-unreachable] Corpus host corpus-host is unreachable: its connector is not connected (stopped, or the machine is off)" };
    assert.deepEqual(await executor.callReviewHistory({ name: "review_scorecard_verify", arguments: { contract } }),
      { outcome: "tool-result", result: { isError: true, content: [{ type: "text", text: JSON.stringify(refusal, null, 2) }] } });
    assert.equal(existsSync(absentDatabase), false);
  });
});

void test("a judge read failure reaches the executor as a judge result", async () => {
  await withBoundedUplinkFixture(historyWorld, async (world) => {
    const database = new DatabaseSync(world.databasePath);
    database.exec(`INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator, comparable,
      comparability_reason, changed_files_json, payload_json) VALUES ('round', 'pr:1', 'owner/project', 'head', '${timestamp}', 'test', 1, '', '[]', '{}');
      INSERT INTO review_finding VALUES ('round', 'unrouted', 'accepted', 'low', 'Unrouted', 'seat', '[]', NULL)`);
    database.close();
    await world.openHost(world.adapterHost);
    const executor = await world.openMember();
    assert.deepEqual(await executor.callReviewHistory({ name: "judge.routing-counts", arguments: { roundKey: "round" } }), {
      outcome: "judge-result", result: { ok: false, code: "STORE_ERROR",
        message: "judge routing partition mismatch for round 'round': 0 routed candidates for 1 findings" } });
  });
});
