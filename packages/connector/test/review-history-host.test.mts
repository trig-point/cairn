import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { publishStoredPrReview } from "@cairn/corpus-core";
import { CORPUS_CONFIG_ENV, shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import type { CairnConfig } from "@cairn/contract/config";
import { encodeReviewHistoryFrame, MAX_REVIEW_HISTORY_IN_FLIGHT, parseLocalReviewHistoryOperation, parseReviewHistoryConnectorFrame,
  ReviewHistoryTransfer, sendReviewHistoryText,
  type CorpusReadResult, type ReviewHistoryOperation,
  type ReviewHistoryResult } from "@cairn/contract/fleet";
import { ReviewHistoryClient } from "../src/uplink/review-history.ts";
import type { OwnedSocket } from "../src/uplink/socket.ts";
import { createReviewHistoryHost } from "../src/review-history-host.ts";
import { openReviewHistory, openReviewRoundWriter, provisionReviewReceipts, warmColdReviewHistory } from "@cairn/review-store";

const provenance = { review: { state: "unknown", basis: "test" }, agentWritten: { value: "unknown", basis: "test" },
  author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" } } as const;

void test("judge writes remain retryable while the current leg awaits capability acknowledgment", async () => {
  const client = new ReviewHistoryClient({ dataHostNodeId: "writer" }, "caller", () => false);
  assert.deepEqual(await client.call({} as OwnedSocket, { name: "judge.claim", operationId: "claim",
    arguments: { roundKey: "round", judgeRunId: "run", details: {} } }), { outcome: "unavailable", reason: "data-host-unavailable" });
});

void test("tagged preflight stays on the authenticated writer leg", async context => {
  const directory = mkdtempSync(join(tmpdir(), "review-preflight-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "history.sqlite");
  const fixtures = new URL("../../review-store/test/", import.meta.url);
  const database = new DatabaseSync(databasePath);
  try {
    const schemas = ["./revision-2.sql", "./judge-revision-2.sql"];
    for (const file of schemas) database.exec(readFileSync(new URL(file, fixtures), "utf8"));
    database.exec(`INSERT INTO store_meta VALUES ('schema_revision', '2');
      INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator,
        comparable, comparability_reason, changed_files_json, payload_json)
      VALUES ('round', 'round', 'example/repo', 'head', '2026-01-01', 'fixture', 1, 'fixture', '[]', '{}');`);
  } finally { database.close(); }
  provisionReviewReceipts({ databasePath, environment: {} });
  const config = { daemon: { nodeId: "writer" }, reviewHistory: { dataHostNodeId: "writer", databasePath,
    serveOnDataHost: true, judgeWrites: true } } as CairnConfig;
  const route = createReviewHistoryHost(config, databasePath, join(directory, "config.json"));
  const frame = { type: "connector.review-history.serve", requestId: "preflight",
    dataHostNodeId: "writer", callerNodeId: "caller",
    judgeWriter: true, operation: { name: "judge.preflight", arguments: { subscription: 1, check: "readiness", roundKey: "round" } } } as const;
  assert.ok(encodeReviewHistoryFrame(frame));
  assert.equal(parseLocalReviewHistoryOperation(JSON.stringify(frame.operation)), undefined);
  assert.deepEqual(await route.serve!(frame, () => true), { outcome: "judge-result",
    result: { ok: true, subscription: 1, status: "ready", roundKey: "round", findingCount: 0 } });
  for (const [request, current] of [[frame, false], [{ ...frame, judgeWriter: undefined }, true], [{ ...frame, callerNodeId: "writer" }, true]] as const) {
    assert.deepEqual(await route.serve!(request, () => current), { outcome: "denied", reason: "operation-denied" });
  }
});

const coldQuery = { name: "review_query", arguments: { repo: "example/repo" } } as const;

const coldScorecard = "## Running totals\n\n| Gemini | 1 | 1 | 1 | 0 | 0 | 0 | 50% |\n\n## Scorecard\n\n" +
  "| 2026-07-20 | #3 | example/project | Gemini | 1 | 1 | 0 | 0 | no | Synthetic. |\n\n## Cost\n";

function coldStore(context: TestContext, requiredCompanies?: readonly "google"[],
  publishReview?: Parameters<typeof createReviewHistoryHost>[6]) {
  const directory = mkdtempSync(join(tmpdir(), "review-cold-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "history.sqlite");
  const fixtures = new URL("../../review-store/test/", import.meta.url);
  const database = new DatabaseSync(databasePath);
  try {
    for (const file of ["./revision-2.sql", "./judge-revision-2.sql"]) database.exec(readFileSync(new URL(file, fixtures), "utf8"));
    database.exec("INSERT INTO store_meta VALUES ('schema_revision', '2'); PRAGMA journal_mode = WAL; SELECT 1 FROM store_meta");
    database.exec(`INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator,
        comparable, comparability_reason, changed_files_json, payload_json)
      VALUES ('round', 'round', 'other/repo', 'head', '2026-01-01', 'fixture', 1, 'fixture', '[]', '{}')`);
    provisionReviewReceipts({ databasePath, environment: {} });
  } finally { database.close(); }
  const nodeId = "writer";
  const config = { daemon: { nodeId }, reviewHistory: { dataHostNodeId: nodeId, databasePath,
    serveOnDataHost: true, judgeWrites: true, ...(requiredCompanies && { requiredCompanies }) } } as CairnConfig;
  const start = () => createReviewHistoryHost(config, databasePath, join(directory, "config.json"), undefined,
    (path) => Promise.resolve({ outcome: "answered", isError: false, text: "Document read", structuredContent: {
      path, content: coldScorecard, redactions: 0, provenance } }), undefined, publishReview);
  const route = start();
  const serveCold = (operation: ReviewHistoryOperation, afterColdCheck?: () => void) => {
    for (const sidecar of ["-wal", "-shm"]) assert.equal(existsSync(databasePath + sidecar), false);
    afterColdCheck?.();
    const frame = { type: "connector.review-history.serve", requestId: "cold",
      dataHostNodeId: nodeId, callerNodeId: "caller", judgeWriter: true, operation } as const;
    return route.serve!(frame, () => true);
  };
  const succeeds = async (operation: ReviewHistoryOperation) => {
    const outcome = await serveCold(operation);
    assert.ok(outcome.outcome === "tool-result" && outcome.result.isError !== true, JSON.stringify(outcome));
    return JSON.stringify(outcome.result.content);
  };
  return { databasePath, serveCold, succeeds, start };
}

void test("a cold store serves review_query twice", async context => {
  const { succeeds } = coldStore(context);
  await succeeds(coldQuery);
  await succeeds(coldQuery);
});

void test("a cold store serves review_record", async context => {
  const { succeeds } = coldStore(context);
  await succeeds({ name: "review_record", operationId: "cold-record", arguments: {
    repo: "example/repo", correlationId: "cold-round", targetRef: "head", changedFiles: [], findings: [],
    census: [{ seatId: "codex", inspected: [], outcome: { status: "reviewed", text: "VERDICT: SHIP", usage: null } }],
  } });
  const rows = await succeeds(coldQuery);
  assert.match(rows, /cold-round/u);
  assert.match(rows, /Review data host has no local corpus publisher/u);
});

const panelCommit = "a".repeat(40);
const panelRun = { name: "review_run_record", operationId: "panel", arguments: { version: 1, runId: "run", repository: "example/repo",
    commit: panelCommit, tree: "b".repeat(40), targetBranch: "main", targetCommit: "c".repeat(40), mergeBase: "c".repeat(40), changedFiles: ["a.ts"],
    filesNotInPatch: [], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
    brief: { text: "Review it", bytes: 9, sha256: "d".repeat(64) },
    seats: [{ seatId: "sonnet", askedModel: "claude-sonnet-5-5", askedEffort: "high",
      cannotRunHere: false, votes: true, status: "reviewed", text: "VERDICT: SHIP",
      startedAt: "2026-12-28T00:00:00.000Z", durationMs: 5 }] } } as const satisfies ReviewHistoryOperation;

void test("the served count asks for the companies the config requires", async context => {
  const { succeeds } = coldStore(context, ["google"]);
  await succeeds(panelRun);
  assert.match(await succeeds({ name: "review_run_read", arguments: { repository: "example/repo", commit: panelCommit } }), /the required company google/u);
});

const coldPreflight = { name: "judge.preflight",
  arguments: { subscription: 1, check: "readiness", roundKey: "round" } } as const;

void test("a cold store serves a judge preflight", async context => {
  const { serveCold } = coldStore(context);
  assert.deepEqual(await serveCold(coldPreflight), { outcome: "judge-result",
    result: { ok: true, subscription: 1, status: "ready", roundKey: "round", findingCount: 0 } });
});

void test("a cold preflight behind a busy lock is refused as STORE_BUSY", async context => {
  const { databasePath, serveCold } = coldStore(context);
  const realOpen = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "open")?.value as (this: DatabaseSync) => void;
  context.mock.method(DatabaseSync.prototype, "open", function (this: DatabaseSync) {
    realOpen.call(this);
    this.exec("PRAGMA busy_timeout = 0");
  });
  let holder: DatabaseSync | undefined;
  try {
    // Exclusive mode keeps the WAL index in memory, so the store stays cold while locked.
    assert.deepEqual(await serveCold(coldPreflight, () => {
      holder = new DatabaseSync(databasePath);
      holder.exec("PRAGMA locking_mode = EXCLUSIVE; SELECT 1 FROM store_meta");
    }), { outcome: "judge-result", result: { ok: false, code: "STORE_BUSY", message: "Review history lock is busy" } });
  } finally { holder?.close(); }
});

void test("a cold store serves the Markdown scorecard", async context => {
  const { serveCold } = coldStore(context);
  // Only a completed store read can report that the ledger is empty.
  assert.match(JSON.stringify(await serveCold({ name: "review_scorecard_markdown", arguments: {} })), /EMPTY_LEDGER/u);
});

void test("a cold store serves the review report", async context => {
  const { serveCold } = coldStore(context);
  assert.match(JSON.stringify(await serveCold({ name: "review_report", arguments: { date: "2026-12-22" } })), /# Review report, 2026-12-22/u);
});

void test("a cold store serves a backfill preview", async context => {
  const { succeeds } = coldStore(context);
  await succeeds({ name: "review_backfill", arguments: { sourcePaths: ["scorecard-preview.md"], supersede: 1 } });
});

void test("a missing history database is refused and not created", async context => {
  const { databasePath, serveCold } = coldStore(context);
  rmSync(databasePath);
  assert.deepEqual(await serveCold(coldQuery), { outcome: "unavailable", reason: "data-host-unavailable" });
  assert.equal(existsSync(databasePath), false);
});

void test("backfill preview reports an encoded reply that exceeds the review frame budget", async () => {
  const nodeId = "preview-host";
  const config = { daemon: { nodeId }, reviewHistory: { dataHostNodeId: nodeId } } as CairnConfig;
  const cost = "| 2026-07-20 | " + '"'.repeat(330_000) + " | Gemini | agentic | 1 | 1 | 1 | 1 | 1 | dollars |";
  const content = "## Running totals\n\n| Gemini | 1 | 1 | 1 | 0 | 0 | 0 | 50% |\n\n## Scorecard\n\n" +
    "| 2026-07-20 | #3 | example/project | Gemini | 1 | 1 | 0 | 0 | no | Synthetic. |\n\n## Cost\n\n" + cost;
  const route = createReviewHistoryHost(config, "unused", "unused", undefined, (path) => Promise.resolve({
    outcome: "answered", isError: false, text: "unused", structuredContent: { path, content, redactions: 0, provenance },
  }));
  const sourcePaths = Array.from({ length: 10 }, (_, index) => `scorecard-v${index + 1}-preview.md`);
  const outcome = await route.serve!({ type: "connector.review-history.serve", requestId: "preview",
    dataHostNodeId: nodeId,
    callerNodeId: "caller", operation: { name: "review_backfill", arguments: { sourcePaths } } });
  assert.deepEqual(outcome, { outcome: "tool-result", result: { isError: true, content: [{ type: "text",
    text: JSON.stringify({ code: "STORE_ERROR", message: "Review backfill preview exceeds the reply limit" }, null, 2) }] } });
});

void test("Markdown scorecard waits for the canonical read and refuses failure before SQLite preflight", async (context) => {
  const nodeId = "markdown-host";
  let databasePreflights = 0;
  const config = { daemon: { nodeId }, reviewHistory: { dataHostNodeId: nodeId,
    get databasePath() { databasePreflights += 1; return undefined; } } } as unknown as CairnConfig;
  const started = Promise.withResolvers<string>();
  const canonicalRead = Promise.withResolvers<CorpusReadResult>();
  const route = createReviewHistoryHost(config, "unused", "unused", undefined, (path) => {
    started.resolve(path);
    return canonicalRead.promise;
  });
  const frame = { type: "connector.review-history.serve", requestId: "markdown",
    dataHostNodeId: nodeId, callerNodeId: "caller",
    operation: { name: "review_scorecard_markdown", arguments: { targetPath: "synthetic.md" } } } as const;
  const result = route.serve!(frame);
  assert.equal(await Promise.race([started.promise, result]), "synthetic.md");
  assert.equal(databasePreflights, 0);
  canonicalRead.resolve({ outcome: "answered", isError: false, text: "Document read" });
  assert.deepEqual(await result, { outcome: "tool-result", result: { isError: true, content: [{ type: "text",
    text: JSON.stringify({ code: "STORE_ERROR",
      message: "[typed-read-unavailable] The canonical read returned no structured document for this path" }, null, 2),
  }] } });
  assert.equal(databasePreflights, 0);

  let redactions = 1;
  const structuredRoute = createReviewHistoryHost(config, "unused", "unused", undefined, (path) => Promise.resolve({
    outcome: "answered", isError: false, text: "Document read",
    structuredContent: { path, content: "## Running totals", redactions, provenance },
  }));
  assert.match(JSON.stringify(await structuredRoute.serve!(frame)), /BAD_INPUT.*required 1 secret redaction/u);
  assert.equal(databasePreflights, 0);
  redactions = 0;
  assert.deepEqual(await structuredRoute.serve!(frame), { outcome: "unavailable", reason: "data-host-unavailable" });
  assert.equal(databasePreflights, 1);

  let now = 0;
  context.mock.method(performance, "now", () => now);
  const lateRoute = createReviewHistoryHost(config, "unused", "unused", undefined, (path, signal) => {
    assert.ok(signal);
    now += 31_000;
    return Promise.resolve({ outcome: "answered", isError: false, text: "Document read",
      structuredContent: { path, content: "## Running totals", redactions: 0, provenance } });
  });
  const lateResult = await lateRoute.serve!(frame);
  assert.deepEqual(lateResult, { outcome: "tool-result", result: { isError: true, content: [{ type: "text",
    text: JSON.stringify({ code: "STORE_ERROR", message: "Markdown scorecard timed out" }, null, 2),
  }] } });
  assert.equal(databasePreflights, 1);
});

void test("every scripted review host arrival is admitted or explicitly refused", async (context) => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  type Step = "arrival" | "completion" | "reply-receipt" | "refusal-receipt" | "requester-disconnect";
  type State = { arrivals: number; handling: number; replies: number; refusals: number; disconnected: number };
  const limit = MAX_REVIEW_HISTORY_IN_FLIGHT;
  const empty: State = { arrivals: 0, handling: 0, replies: 0, refusals: 0, disconnected: 0 };
  const isFull = (state: State) => state.handling + state.replies === limit;
  const unsent = { outcome: "unavailable", reason: "data-host-unavailable" } as const;
  const answered: ReviewHistoryResult = { outcome: "tool-result", result: { content: [{ type: "text", text: "done" }] } };
  const prefix = "connector.review-history.failure:0:";
  const requestId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const advance = (state: State, step: Step): State => {
    switch (step) {
      case "arrival": return { ...state, arrivals: state.arrivals + 1,
        handling: state.handling + Number(!isFull(state)), refusals: state.refusals + Number(isFull(state)) };
      case "completion": return { ...state, handling: state.handling - 1, replies: state.replies + 1 };
      case "reply-receipt": return { ...state, replies: state.replies - 1 };
      case "refusal-receipt": return { ...state, refusals: state.refusals - 1 };
      case "requester-disconnect": return { ...state, disconnected: state.disconnected + 1 };
    }
  };
  const key = (state: State) => [state.arrivals, state.handling, state.replies, state.refusals, state.disconnected].join(",");
  const frameById = Array.from({ length: limit + 2 }, (_, index) => {
    const frame = encodeReviewHistoryFrame({ type: "connector.review-history.serve", requestId: requestId(index),
      dataHostNodeId: "review-host", callerNodeId: "requester", largeReply: true, operation: { name: "review_query", arguments: {} } });
    assert.ok(frame);
    let part = "";
    assert.ok(sendReviewHistoryText(frame, (value) => { part = value; return true; }));
    return part;
  });
  const run = async (trace: Step[]) => {
    const admitted: string[] = [], refused: string[] = [], expected: string[] = [];
    const handlers: Array<() => void> = [], replies: Array<() => void> = [], refusals: Array<() => void> = [];
    const receiver = new ReviewHistoryTransfer();
    const client = new ReviewHistoryClient({ dataHostNodeId: "review-host", serve(frame) {
      admitted.push(frame.requestId);
      return new Promise<ReviewHistoryResult>((resolve) => handlers.push(() => resolve(answered)));
    } }, "review-host");
    const link = { outcome: { kind: "held" }, socket: { isOpen: () => true, bufferedBytes: () => 0,
      sendWithReceipt(text: string) {
        const raw = text.startsWith(prefix);
        const frame = raw ? { requestId: text.slice(prefix.length), result: unsent }
          : parseReviewHistoryConnectorFrame(receiver.receive(text) ?? "");
        assert.ok(frame && "result" in frame);
        const busy = frame.result.outcome === unsent.outcome;
        if (busy) refused.push(frame.requestId);
        return new Promise<boolean>((resolve) => (busy ? refusals : replies).push(() => resolve(true)));
      } } } as unknown as OwnedSocket;
    let state = empty;
    for (const step of trace) {
      now++;
      switch (step) {
        case "arrival":
          expected.push(isFull(state) ? "refused" : "admitted");
          client.receive(link, frameById[state.arrivals]!);
          break;
        case "completion": handlers.shift()!(); break;
        case "reply-receipt": replies.shift()!(); break;
        case "refusal-receipt": refusals.shift()!(); break;
        case "requester-disconnect":
          // The requester leaves the sidecar, but the host still owns its admitted work.
          break;
      }
      state = advance(state, step);
      if (step !== "requester-disconnect") await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (const [index, outcome] of expected.entries()) {
      const id = requestId(index);
      assert.equal(admitted.filter((value) => value === id).length, Number(outcome === "admitted"), trace.join(" "));
      assert.equal(refused.filter((value) => value === id).length, Number(outcome === "refused"), `missing or duplicate refusal for ${index}: ${trace.join(" ")}`);
    }
    client.close();
    for (const finish of [...handlers, ...replies, ...refusals]) finish();
  };

  await run([...Array<Step>(limit).fill("arrival"), "requester-disconnect", "arrival",
    "requester-disconnect", "arrival", "refusal-receipt", "completion", "reply-receipt"]);
  const states = new Map([[key(empty), { state: empty, trace: [] as Step[] }]]);
  let transitions = 0;
  for (const { state, trace } of states.values()) {
    const next: Step[] = [];
    if (state.arrivals < limit + 2) next.push("arrival");
    if (state.handling > 0) next.push("completion");
    if (state.replies > 0) next.push("reply-receipt");
    if (state.refusals > 0) next.push("refusal-receipt");
    if (state.disconnected < state.arrivals && state.handling + state.replies > 0) next.push("requester-disconnect");
    for (const step of next) {
      const after = advance(state, step);
      const schedule = [...trace, step];
      await run(schedule);
      transitions++;
      if (!states.has(key(after))) states.set(key(after), { state: after, trace: schedule });
    }
  }
  context.diagnostic(`Explored ${states.size} states and ${transitions} transitions for ${limit + 2} requests.`);
});

void test("recorded findings publish in order and a failed publisher keeps the review", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "review-corpus-"));
  const root = join(directory, "corpus");
  mkdirSync(root);
  const configPath = join(directory, "config.json");
  const priorConfig = process.env[CORPUS_CONFIG_ENV];
  writeFileSync(configPath, JSON.stringify({ corpusHome: join(directory, "state"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    canonical: { host: shortHostname(), authoringRoot: root } }));
  process.env[CORPUS_CONFIG_ENV] = configPath;
  context.after(() => {
    if (priorConfig === undefined) delete process.env[CORPUS_CONFIG_ENV];
    else process.env[CORPUS_CONFIG_ENV] = priorConfig;
    rmSync(directory, { recursive: true, force: true });
  });
  const first = Promise.withResolvers<void>();
  const publications: { path: string; markdown: string; sha256: string }[] = [];
  const { databasePath, succeeds, start } = coldStore(context, undefined, async (document) => {
    publications.push(document);
    if (publications.length === 1) await first.promise;
    if (publications.length === 3) throw new Error("Corpus refused the review");
    return (await publishStoredPrReview(root, document.path, document.markdown)).contentSha256;
  });
  context.after(() => first.resolve());
  await succeeds({ ...panelRun, arguments: { ...panelRun.arguments,
    seats: panelRun.arguments.seats.map((seat) => ({ ...seat, observedModel: "claude-sonnet-5-6", text: "VERDICT: HOLD" })) } });
  const operation = { name: "review_findings_record", operationId: "findings", arguments: { runId: "run", pr: 12, findings: [{
    assessment: "accepted", summary: "Check the receipt before reading it", severity: "low",
    foundBy: "sonnet", critical: false, touches: [],
  }] } } as const satisfies ReviewHistoryOperation;
  const record = async (request: ReviewHistoryOperation) => {
    const [content] = JSON.parse(await succeeds(request)) as [{ text: string }];
    const result = JSON.parse(content.text) as { roundKey: string };
    assert.ok(result.roundKey);
    return result.roundKey;
  };
  const initialKey = await record(operation);
  await nextTurn();
  assert.equal(publications.length, 1);
  assert.match(publications[0]!.markdown, /\| sonnet \| anthropic \| claude-sonnet-5-6 \(high\) \| HOLD \| HOLD/u);
  const correction = { ...operation, operationId: "correction", arguments: { ...operation.arguments,
    declinedHolds: [{ reviewer: "sonnet", reason: "The source already checks it" }] } } satisfies ReviewHistoryOperation;
  const correctedKey = await record(correction);
  assert.notEqual(correctedKey, initialKey);
  assert.equal(publications.length, 1);
  first.resolve();
  const options = { databasePath, environment: {} };
  const receipt = async (roundKey: string, runId?: string) => {
    for (;;) {
      context.signal.throwIfAborted();
      const keeper = warmColdReviewHistory(options);
      const reader = openReviewHistory(options);
      try {
        const stored = reader.readRound(roundKey);
        assert.ok(stored);
        assert.equal(stored.runId, runId);
        if (stored.aidbReview !== undefined) return stored.aidbReview;
      } finally {
        reader.close();
        keeper?.close();
      }
      await nextTurn();
    }
  };
  const published = await receipt(correctedKey, "run");
  assert.ok(published.status === "published");
  assert.equal(published.path, publications[0]!.path);
  assert.equal(published.sha256, publications[1]!.sha256);
  assert.equal(readFileSync(join(root, published.path), "utf8"), publications[1]!.markdown);
  assert.match(publications[1]!.markdown, /declined \| The source already checks it/u);
  assert.equal(await record(operation), initialKey);
  await nextTurn();
  await succeeds({ ...panelRun, operationId: "other-panel", arguments: { ...panelRun.arguments, runId: "other-run",
    seats: panelRun.arguments.seats.map((seat) => ({ ...seat, askedEffort: "medium", text: "VERDICT: HOLD" })) } });
  assert.equal(await record(correction), correctedKey);
  await nextTurn();
  assert.equal(publications.length, 2);
  const failedKey = await record({ ...correction, operationId: "fail", arguments: { ...correction.arguments,
    declinedHolds: [{ reviewer: "sonnet", reason: "The source checks the digest too" }] } });
  const failed = await receipt(failedKey, "run");
  assert.ok(failed.status === "failed");
  assert.equal(failed.error, "Corpus refused the review");

  const keeper = warmColdReviewHistory(options);
  const writer = openReviewRoundWriter(options);
  const pending = writer.recordRound({ repo: "example/repo", correlationId: "interrupted", targetRef: panelCommit,
    runs: [{ machine: "caller", runId: "run" }, { machine: "caller", runId: "other-run" }],
    declinedHolds: [{ machine: "caller", runId: "run", reviewer: "sonnet", reason: "Only this run is declined" }],
    changedFiles: ["a.ts"], findings: [], census: [{ seatId: "sonnet", inspected: ["a.ts"], outcome: { status: "reviewed", text: "VERDICT: HOLD", usage: null } }] },
    "2026-12-28T00:00:00.000Z");
  assert.ok(pending.ok);
  assert.equal(writer.queueAidbPublication(pending.roundKey), true);
  writer.close();
  keeper?.close();
  start();
  await nextTurn();
  assert.equal(publications.length, 4);
  assert.equal((await receipt(pending.roundKey, "other-run")).status, "published");
  assert.match(publications[3]!.markdown, /claude-sonnet-5-5 \(medium\), claude-sonnet-5-6 \(high\) \| HOLD \| HOLD \| Only this run is declined/u);
});
