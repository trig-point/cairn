import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type CorpusWriteActionPayload,
  type CorpusWriteActionResult,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionExecutorOptions,
} from "../src/actions/executor.ts";
import { McpStdioCorpusPublisher, type CorpusPublisherPort } from "../src/corpus/publisher.ts";
import { InMemoryRoutedWriteResults, corpusCallerScope, corpusWriteFingerprint, type RoutedWriteSettlement, type RoutedWriteResults } from "../src/corpus/operation-records.ts";
import { interpretPublisherReply, type PublisherReply } from "../src/corpus/publisher-reply.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const NODE_ID = "node-canonical";
const BUDGET_MS = 5_000;

type CapturedCase = Readonly<{ name: string; payload: CorpusWriteActionPayload; reply: PublisherReply }>;

const captured = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/corpus-publisher-replies.json", import.meta.url)),
    "utf8",
  ),
) as Readonly<{ cases: readonly CapturedCase[] }>;

function capturedCase(name: string): CapturedCase {
  const found = captured.cases.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`the fixture has no ${name} case`);
  }
  return found;
}

/** A publisher that answers with one captured bundle reply, read through the real interpreter. */
function capturedPublisher(calls: CorpusWriteActionPayload[], name = "write", reply?: PublisherReply): CorpusPublisherPort {
  return {
    publish: (payload) => {
      calls.push(payload);
      return Promise.resolve(interpretPublisherReply(payload.kind, reply ?? capturedCase(name).reply));
    },
  };
}

class RecordingLink implements ActionControlLink {
  public readonly replies: ConnectorActionReplyFrame[] = [];
  readonly #waiters: Array<() => void> = [];

  public send(text: string): void {
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") {
      this.replies.push(frame);
      this.#waiters.splice(0).forEach((wake) => wake());
    }
  }

  public async reply(requestId: string): Promise<ConnectorActionReplyFrame> {
    return await awaitWithDeadline((async () => {
      for (;;) {
        const found = this.replies.find((reply) => reply.requestId === requestId);
        if (found !== undefined) {
          return found;
        }
        await new Promise<void>((wake) => this.#waiters.push(wake));
      }
    })(), `reply to ${requestId}`, CONNECTOR_TEST_HANG_CEILING_MS);
  }
}

function executorWith(
  link: ActionControlLink,
  options: Partial<ActionExecutorOptions> = {},
): ActionExecutor {
  return new ActionExecutor({
    nodeId: NODE_ID,
    client: {
      request: () => Promise.reject(new Error("a corpus write must never reach the daemon")),
    },
    maxBudgetMilliseconds: BUDGET_MS,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    ...options,
  });
}

function corpusRequest(
  payload: CorpusWriteActionPayload,
  requestId: string,
  budgetMs = BUDGET_MS,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs,
    fence: 3,
    daemonGeneration: 1,
    action: "corpus.write",
    payload: {...payload, operationId: payload.operationId ?? `operation:${requestId}`},
  };
}

function okResult(reply: ConnectorActionReplyFrame): CorpusWriteActionResult | undefined {
  return reply.action === "corpus.write" && reply.outcome === "ok" ? reply.result : undefined;
}

void test("operation durability: post-publish uncertainty is recorded with its cause and replays without publishing", async () => {
  for (const code of ["DURABILITY_UNCONFIRMED", "PUBLISHER_ORPHANED", "ALREADY_EXISTS"]) {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const records = new InMemoryRoutedWriteResults();
    const executor = executorWith(link, {corpusWriteResults: records,
      corpusPublisher: capturedPublisher(calls, "write", {isError: true, text: `[${code}] directory sync failed`, stderr: ""})});
    const payload = {...capturedCase("write").payload, operationId: `operation:durability:${code}`};
    executor.receive(corpusRequest(payload, "first"), link);
    const first = okResult(await link.reply("first"));
    assert.equal(first?.outcome, code === "DURABILITY_UNCONFIRMED" ? "delivery-unconfirmed" : "publisher-rejected");
    if (first?.outcome === "delivery-unconfirmed") {
      assert.match(first.detail, /^DURABILITY_UNCONFIRMED: directory sync failed\. /u);
      assert.match(first.detail, /Check the document/u);
    }
    assert.deepEqual(await (await records.lookup(payload.operationId, corpusCallerScope(payload)))?.result, {outcome: "ok", result: first});
    executor.receive(corpusRequest(payload, "retry"), link);
    assert.deepEqual(okResult(await link.reply("retry")), first);
    assert.equal(calls.length, 1);
  }
});

// A relayed `internal` error is a catch-all that includes failures after the write began.
for (const [code, text, cause] of [
  ["delivery-unconfirmed", "[delivery-unconfirmed] the write was handed to this machine's connector but no reply came back",
    /^delivery-unconfirmed: the write was handed/u],
  ["internal", "[internal] nothing was published; a new operation ID is safe", /^The relay reported an internal error\. /u],
] as const) {
  void test(`a relaying publisher's ${code} reply is recorded as delivery-unconfirmed, not a refusal`, async () => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls, "write", {isError: true, text, stderr: ""})});
    executor.receive(corpusRequest(capturedCase("write").payload, "relayed"), link);
    const result = okResult(await link.reply("relayed"));
    assert.equal(result?.outcome, "delivery-unconfirmed");
    const detail = result?.outcome === "delivery-unconfirmed" ? result.detail : "";
    assert.match(detail, cause);
    assert.equal(detail.includes("a new operation ID is safe"), false);
  });
}

for (const path of ["normal", "expiry"] as const) {
  void test(`durable reply ordering: ${path} waits for the final settlement`, async () => {
    const link = new RecordingLink();
    const records = new InMemoryRoutedWriteResults();
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const published = Promise.withResolvers<CorpusWriteActionResult>();
    let settlements = 0;
    let now = 0;
    const timers = new Map<() => void, number>();
    const executor = executorWith(link, {
      clock: () => now,
      timer: (callback, delay) => { timers.set(callback, now + delay); return () => { timers.delete(callback); }; },
      corpusPublisher: {publish: () => { started.resolve(); return published.promise; }},
      corpusWriteResults: {
        begin: (...args) => records.begin(...args), lookup: (operationId, source) => records.lookup(operationId, source),
        settle: async (operationId, source, outcome) => {
          settlements += 1;
          if (settlements === (path === "normal" ? 2 : 1)) { blocked.resolve(); await release.promise; }
          return await records.settle(operationId, source, outcome);
        },
      },
    });
    executor.receive(corpusRequest(capturedCase("write").payload, "ordered", 100), link);
    await awaitWithDeadline(started.promise, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
    if (path === "normal") published.resolve(interpretPublisherReply("write", capturedCase("write").reply));
    else {
      now = 100;
      for (const [callback, deadline] of [...timers]) if (deadline <= now) callback();
    }
    await awaitWithDeadline(blocked.promise, "durable settlement blocked", CONNECTOR_TEST_HANG_CEILING_MS);
    try { assert.equal(link.replies.length, 0); }
    finally { release.resolve(); }
    assert.equal(okResult(await link.reply("ordered"))?.outcome, path === "normal" ? "written" : "delivery-unconfirmed");
    published.resolve(interpretPublisherReply("write", capturedCase("write").reply));
  });
}

void test("durable settlement failure returns delivery-unconfirmed and emits a diagnostic", async () => {
  const link = new RecordingLink();
  const records = new InMemoryRoutedWriteResults();
  const diagnostics: string[] = [];
  let settlements = 0;
  const executor = executorWith(link, {corpusPublisher: capturedPublisher([]),
    corpusWriteResults: {begin: (...args) => records.begin(...args), lookup: (operationId, source) => records.lookup(operationId, source),
      settle: (operationId: string, source: string, outcome: RoutedWriteSettlement) => {
        settlements += 1;
        return settlements === 1 ? records.settle(operationId, source, outcome) : Promise.reject(new Error("disk write failed"));
      }},
    onDiagnostic: (message) => { diagnostics.push(message); },
  });
  executor.receive(corpusRequest(capturedCase("write").payload, "disk-failure"), link);
  assert.equal(okResult(await link.reply("disk-failure"))?.outcome, "delivery-unconfirmed");
  assert.ok(diagnostics.includes("corpus operation settlement failed"));
});

void test("corpus reservation failure preserves the internal refusal without publishing or settling", async () => {
  const link = new RecordingLink();
  const records = new InMemoryRoutedWriteResults();
  const calls: CorpusWriteActionPayload[] = [];
  const diagnostics: string[] = [];
  let settlements = 0;
  const payload = {...capturedCase("write").payload, operationId: "operation:reservation-failure"};
  const executor = executorWith(link, {
    corpusPublisher: capturedPublisher(calls),
    corpusWriteResults: {
      begin: () => Promise.reject(new Error("SQLITE_BUSY")),
      lookup: (operationId, source) => records.lookup(operationId, source),
      settle: (operationId, source, outcome) => { settlements += 1; return records.settle(operationId, source, outcome); },
    },
    onDiagnostic: (message) => { diagnostics.push(message); },
  });
  executor.receive(corpusRequest(payload, "reservation-failed"), link);
  const reply = await link.reply("reservation-failed");
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, {code: "internal"});
  assert.ok(diagnostics.includes("corpus operation reservation failed"));
  assert.equal(diagnostics.includes("corpus operation settlement failed"), false);
  assert.equal(await records.lookup(payload.operationId, corpusCallerScope(payload)), undefined);
  assert.equal(settlements, 0);
  assert.equal(calls.length, 0);
});

for (const implementation of ["memory", "sqlite"] as const) {
  for (const code of ["cancelled", "stale-fence"] as const) {
    void test(`${implementation} pending corpus reservation: ${code} records and replays a refusal without publishing`, async (context) => {
      const link = new RecordingLink();
      const records = await operationRecords(context, implementation);
      const calls: CorpusWriteActionPayload[] = [];
      const blocked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const payload = {...capturedCase("write").payload, operationId: `operation:pending:${code}`};
      const executor = executorWith(link, {
        corpusPublisher: capturedPublisher(calls),
        corpusWriteResults: {
          begin: async (...args) => { blocked.resolve(); await release.promise; return await records.begin(...args); },
          lookup: (operationId, source) => records.lookup(operationId, source),
          settle: (operationId, source, outcome) => records.settle(operationId, source, outcome),
        },
      });
      context.after(() => executor.stop());
      executor.receive(corpusRequest(payload, "pending-reservation"), link);
      await awaitWithDeadline(blocked.promise, "reservation begin blocked", CONNECTOR_TEST_HANG_CEILING_MS);
      try {
        if (code === "cancelled") {
          executor.receive({type: "connector.action.request", requestId: "cancel-reservation", nodeId: NODE_ID,
            budgetMs: BUDGET_MS, fence: 3, daemonGeneration: 1, action: "cancel",
            payload: {targetRequestId: "pending-reservation"}}, link);
          const cancellation = await link.reply("cancel-reservation");
          assert.deepEqual(cancellation.action === "cancel" && cancellation.outcome === "ok" ? cancellation.result : undefined,
            {targetRequestId: "pending-reservation", cancelled: true});
        } else {
          assert.equal(executor.fenceOutstandingSet.refuseUnissued(4, "stale-fence"), 1);
        }
      } finally { release.resolve(); }
      const reply = await link.reply("pending-reservation");
      assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, {code});
      assert.deepEqual(await (await records.lookup(payload.operationId, corpusCallerScope(payload)))?.result, {outcome: "refused", code});
      executor.receive({...corpusRequest(payload, "retry-refusal"), fence: 4}, link);
      const replay = await link.reply("retry-refusal");
      assert.deepEqual(replay.outcome === "refused" ? replay.reason : replay.outcome, {code});
      assert.equal(calls.length, 0);
    });
  }
}

void test("a connector offers corpus.write only when it has a publisher", () => {
  const link = new RecordingLink();
  assert.equal(executorWith(link).advertisedActions().includes("corpus.write"), false);
  assert.equal(
    executorWith(link, { corpusPublisher: capturedPublisher([]) })
      .advertisedActions()
      .includes("corpus.write"),
    true,
  );
});

void test("a corpus.write reaching a connector with no publisher is refused unsupported-action", async () => {
  const link = new RecordingLink();
  executorWith(link).receive(corpusRequest(capturedCase("write").payload, "write-1"), link);
  const reply = await link.reply("write-1");
  assert.deepEqual(
    reply.outcome === "refused" ? reply.reason : reply.outcome,
    { code: "unsupported-action" },
  );
});

void test("each captured publisher outcome crosses on the ok reply", async () => {
  const expectedOutcomes = {
    write: "written",
    "update-in-place": "written",
    "update-staged": "written",
    "topic-proposal": "written",
    "handoff-create": "written",
    "unknown-topic": "publisher-rejected",
    "section-not-found": "publisher-rejected",
    "snapshot-marker-present": "guard-refused",
    "not-canonical-host": "guard-refused",
  } as const;
  for (const [name, outcome] of Object.entries(expectedOutcomes)) {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    executorWith(link, { corpusPublisher: capturedPublisher(calls, name) })
      .receive(corpusRequest(capturedCase(name).payload, name), link);
    const result = okResult(await link.reply(name));
    assert.equal(result?.outcome, outcome, name);
    assert.deepEqual(calls, [capturedCase(name).payload], name);
  }
  const refusalLink = new RecordingLink();
  executorWith(refusalLink, { corpusPublisher: capturedPublisher([], "snapshot-marker-present") })
    .receive(corpusRequest(capturedCase("snapshot-marker-present").payload, "marker"), refusalLink);
  assert.deepEqual(okResult(await refusalLink.reply("marker")), {
    outcome: "guard-refused",
    operationId: "operation:marker",
    refusal: "snapshot-marker-present",
  });
});

void test("a fence that refuses admission stops the write before the publisher runs", async () => {
  const link = new RecordingLink();
  const calls: CorpusWriteActionPayload[] = [];
  executorWith(link, {
    corpusPublisher: capturedPublisher(calls),
    fence: {
      admit: () => ({ kind: "stale-fence" }),
      outstandingChanged: () => undefined,
    },
  }).receive(corpusRequest(capturedCase("write").payload, "fenced"), link);
  const reply = await link.reply("fenced");
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, { code: "stale-fence" });
  assert.deepEqual(calls, []);
});

void test("a cancel that arrives while the publisher runs is answered not-cancelled and the write settles", async () => {
  const link = new RecordingLink();
  let finish: (result: CorpusWriteActionResult) => void = () => undefined;
  let started: () => void = () => undefined;
  const publishStarted = new Promise<void>((resolveStarted) => {
    started = resolveStarted;
  });
  const executor = executorWith(link, {
    corpusPublisher: {
      publish: () => new Promise<CorpusWriteActionResult>((resolvePublish) => {
        finish = resolvePublish;
        started();
      }),
    },
  });
  executor.receive(corpusRequest(capturedCase("write").payload, "in-flight"), link);
  await awaitWithDeadline(publishStarted, "publisher start");
  executor.receive({
    type: "connector.action.request",
    requestId: "cancel-1",
    nodeId: NODE_ID,
    budgetMs: BUDGET_MS,
    fence: 3,
    daemonGeneration: 1,
    action: "cancel",
    payload: { targetRequestId: "in-flight" },
  }, link);
  const cancelReply = await link.reply("cancel-1");
  assert.deepEqual(
    cancelReply.action === "cancel" && cancelReply.outcome === "ok" ? cancelReply.result : null,
    { targetRequestId: "in-flight", cancelled: false },
  );
  finish(interpretPublisherReply("write", capturedCase("write").reply));
  assert.equal(okResult(await link.reply("in-flight"))?.outcome, "written");
});

void test("the budget's end abandons the publisher call and settles unknown", async () => {
  const link = new RecordingLink();
  let abandoned: () => void = () => undefined;
  const publisherAbandoned = new Promise<void>((resolveAbandoned) => {
    abandoned = resolveAbandoned;
  });
  let now = 0;
  const callbacks = new Set<() => void>();
  let start: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { start = resolve; });
  executorWith(link, {
    clock: () => now,
    timer: (callback) => { callbacks.add(callback); return () => { callbacks.delete(callback); }; },
    corpusPublisher: {
      publish: (_payload, signal) => new Promise<CorpusWriteActionResult>((_resolve, reject) => {
        start();
        signal.addEventListener("abort", () => {
          abandoned();
          reject(new Error("abandoned"));
        }, { once: true });
      }),
    },
  }).receive(corpusRequest(capturedCase("write").payload, "slow", 50), link);
  await awaitWithDeadline(started, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
  now = 50;
  for (const callback of [...callbacks]) callback();
  assert.equal(okResult(await link.reply("slow"))?.outcome, "delivery-unconfirmed");
  await awaitWithDeadline(publisherAbandoned, "publisher abandonment");
});

const OPERATION_CASES = ["write", "update-in-place", "topic-proposal", "handoff-create"];

async function operationRecords(context: TestContext, implementation: "memory" | "sqlite"): Promise<RoutedWriteResults> {
  if (implementation === "memory") return new InMemoryRoutedWriteResults();
  const { SqliteRoutedWriteResults } = await import("../src/corpus/sqlite-operation-records.ts");
  const root = await mkdtemp(join(tmpdir(), "cairn-executor-records-"));
  const records = new SqliteRoutedWriteResults(root);
  context.after(async () => { records.close(); await rm(root, {recursive: true, force: true}); });
  return records;
}

for (const implementation of ["memory", "sqlite"] as const) {
for (const name of OPERATION_CASES) {
  if (implementation === "memory" || name === "write") void test(`${implementation} operation replay: ${name} replays a settled result after a lost reply and a fresh ID publishes`, async (context) => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls, name), corpusWriteResults: await operationRecords(context, implementation)});
    const payload = {...capturedCase(name).payload, operationId: `operation:replay:${name}`};
    executor.receive(corpusRequest(payload, "first"), link);
    const first = okResult(await link.reply("first"));
    executor.receive(corpusRequest({...payload, source: "fresh-owner"}, "retry"), link);
    assert.deepEqual(okResult(await link.reply("retry")), first);
    assert.equal(first?.operationId, payload.operationId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.source, payload.source);
    executor.receive(corpusRequest({...payload, operationId: `operation:fresh:${name}`}, "fresh"), link);
    await link.reply("fresh");
    assert.equal(calls.length, 2);
  });

  if (name === "write") void test(`${implementation} operation replay: ${name} concurrent duplicates share one publisher call`, async (context) => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const completion = Promise.withResolvers<CorpusWriteActionResult>();
    let start: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const executor = executorWith(link, {corpusWriteResults: await operationRecords(context, implementation), corpusPublisher: {publish: (payload) => {
      calls.push(payload); start();
      return completion.promise;
    }}});
    const payload = {...capturedCase(name).payload, operationId: `operation:concurrent:${name}`};
    executor.receive(corpusRequest(payload, "first"), link);
    await awaitWithDeadline(started, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
    executor.receive(corpusRequest(payload, "duplicate"), link);
    completion.resolve(interpretPublisherReply(payload.kind, capturedCase(name).reply));
    assert.deepEqual(okResult(await link.reply("duplicate")), okResult(await link.reply("first")));
    assert.equal(calls.length, 1);
  });
}
}

const FINGERPRINT_CHANGES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  write: {relativePath: "other.md", content: "other", topics: [], create: false, status: ""},
  "update-in-place": {relativePath: "other.md", mode: "append-section", content: "other", section: "Other", topics: [], create: false, status: "", clearStatus: false},
  "topic-proposal": {slug: "other", title: "Other", description: "", seedDocs: []},
  "handoff-create": {relativePath: "other.md", content: "other", scope: "other", summary: "Other", status: "sealed"},
};

for (const implementation of ["memory", "sqlite"] as const) {
for (const [name, changes] of Object.entries(FINGERPRINT_CHANGES)) {
  for (const [field, value] of Object.entries(changes)) {
    if (implementation === "sqlite" && (name !== "write" || field !== "content")) continue;
    void test(`${implementation} operation conflict: ${name} changing ${field} cannot publish again`, async (context) => {
      const link = new RecordingLink();
      const calls: CorpusWriteActionPayload[] = [];
      const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls, name), corpusWriteResults: await operationRecords(context, implementation)});
      const payload = {...capturedCase(name).payload, operationId: `operation:conflict:${name}:${field}`};
      executor.receive(corpusRequest(payload, "first"), link);
      const first = okResult(await link.reply("first"));
      executor.receive(corpusRequest({...payload, [field]: value}, "conflict"), link);
      assert.equal(okResult(await link.reply("conflict"))?.outcome, "operation-conflict");
      assert.equal(calls.length, 1);
      executor.receive(corpusRequest(payload, "replay"), link);
      assert.deepEqual(okResult(await link.reply("replay")), first);
    });
  }
}
}

for (const refusal of ["unreadable", "thrown", "guard-refused"]) {
  void test(`operation settlement: ${refusal} is recorded and retries do not publish`, async () => {
    const link = new RecordingLink();
    let calls = 0;
    const executor = executorWith(link, {corpusPublisher: {publish: () => {
      calls += 1;
      if (refusal === "thrown") return Promise.reject(new Error("lost publisher reply"));
      if (refusal === "unreadable") return Promise.resolve({outcome: "unreadable", detail: "malformed publisher reply"});
      return Promise.resolve({outcome: "guard-refused", refusal: "not-canonical-host"});
    }}});
    const payload = {...capturedCase("write").payload, operationId: `operation:failure:${refusal}`};
    executor.receive(corpusRequest(payload, "first"), link);
    const first = okResult(await link.reply("first"));
    executor.receive(corpusRequest(payload, "retry"), link);
    assert.deepEqual(okResult(await link.reply("retry")), first);
    assert.equal(calls, 1);
    assert.equal(first?.outcome, refusal === "unreadable" || refusal === "thrown" ? "delivery-unconfirmed" : refusal);
  });
}

for (const code of ["stale-leg", "budget-expired"] as const) {
  void test(`operation admission replay: recorded ${code} refusal never publishes`, async () => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const records = new InMemoryRoutedWriteResults();
    const payload = {...capturedCase("write").payload, operationId: `operation:admission:${code}`};
    assert.equal((await records.begin(payload.operationId, corpusWriteFingerprint(payload), corpusCallerScope(payload))).kind, "winner");
    await records.settle(payload.operationId, corpusCallerScope(payload), {outcome: "refused", code});
    const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls), corpusWriteResults: records});
    for (const requestId of ["retry-1", "retry-2"]) {
      executor.receive(corpusRequest(payload, requestId), link);
      const reply = await link.reply(requestId);
      assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply.outcome, {code});
      assert.equal(calls.length, 0);
    }
  });
}

for (const changed of ["fence", "link"]) {
  void test(`operation admission: ${changed} is checked after reservation before publishing`, async () => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    let admitted = true;
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const executor = executorWith(link, {
      corpusPublisher: capturedPublisher(calls),
      isCurrentLink: () => changed !== "link" || admitted,
      fence: {admit: () => ({kind: changed === "fence" && !admitted ? "stale-fence" : "ok"}), outstandingChanged: () => settle()},
    });
    executor.receive(corpusRequest(capturedCase("write").payload, "barrier"), link);
    admitted = false;
    await awaitWithDeadline(settled, "reservation admission settled", CONNECTOR_TEST_HANG_CEILING_MS);
    assert.equal(calls.length, 0);
  });
}

void test("operation capacity: a full store refuses fresh IDs while a known ID replays", async () => {
  const link = new RecordingLink();
  const calls: CorpusWriteActionPayload[] = [];
  const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls), corpusOperationCapacity: 1});
  const payload = {...capturedCase("write").payload, operationId: "operation:capacity:first"};
  executor.receive(corpusRequest(payload, "first"), link);
  const first = okResult(await link.reply("first"));
  executor.receive(corpusRequest({...payload, operationId: "operation:capacity:new"}, "new"), link);
  const capacity = okResult(await link.reply("new"));
  assert.equal(capacity?.outcome, "operation-capacity-exhausted");
  assert.equal(capacity?.operationId, "operation:capacity:new");
  executor.receive(corpusRequest(payload, "known"), link);
  assert.deepEqual(okResult(await link.reply("known")), first);
  assert.equal(calls.length, 1);
});

for (const implementation of ["memory", "sqlite"] as const) {
void test(`${implementation} operation fingerprint: changing kind conflicts and property order does not`, async (context) => {
  const link = new RecordingLink();
  const calls: CorpusWriteActionPayload[] = [];
  const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls), corpusWriteResults: await operationRecords(context, implementation)});
  const payload = {...capturedCase("write").payload, operationId: "operation:kind-conflict"};
  executor.receive(corpusRequest(payload, "first"), link);
  const first = okResult(await link.reply("first"));
  const reversed = Object.fromEntries(Object.entries(payload).reverse()) as CorpusWriteActionPayload;
  executor.receive(corpusRequest(reversed, "ordered"), link);
  assert.deepEqual(okResult(await link.reply("ordered")), first);
  executor.receive(corpusRequest({...capturedCase("topic-proposal").payload, operationId: payload.operationId}, "kind"), link);
  assert.equal(okResult(await link.reply("kind"))?.outcome, "operation-conflict");
  assert.equal(calls.length, 1);
});

}

void test("operation authorization: a known ID never bypasses current admission", async () => {
  const link = new RecordingLink();
  const calls: CorpusWriteActionPayload[] = [];
  let admitted = true;
  const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls), fence: {
    admit: () => ({kind: admitted ? "ok" : "stale-fence"}), outstandingChanged: () => undefined,
  }});
  const payload = {...capturedCase("write").payload, operationId: "operation:current-authorization"};
  executor.receive(corpusRequest(payload, "first"), link);
  await link.reply("first");
  admitted = false;
  executor.receive(corpusRequest(payload, "unauthorized"), link);
  const refusal = await link.reply("unauthorized");
  assert.equal(refusal.outcome === "refused" ? refusal.reason.code : undefined, "stale-fence");
  assert.equal(calls.length, 1);
});

for (const timing of ["pending", "settled"]) {
  void test(`operation link replacement: ${timing} replay stays in the connector process`, async () => {
    const original = new RecordingLink();
    const replacement = new RecordingLink();
    let current = original;
    let calls = 0;
    const completion = Promise.withResolvers<CorpusWriteActionResult>();
    const started = Promise.withResolvers<void>();
    const executor = executorWith(original, {isCurrentLink: (candidate) => candidate === current, corpusPublisher: {publish: () => {
      calls += 1; started.resolve(); return completion.promise;
    }}});
    const payload = {...capturedCase("write").payload, operationId: `operation:replacement:${timing}`};
    executor.receive(corpusRequest(payload, "first"), original);
    await awaitWithDeadline(started.promise, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
    if (timing === "settled") {
      completion.resolve(interpretPublisherReply("write", capturedCase("write").reply));
      await original.reply("first");
    }
    current = replacement;
    executor.receive(corpusRequest({...payload, source: "new-owner"}, "retry"), replacement);
    completion.resolve(interpretPublisherReply("write", capturedCase("write").reply));
    assert.equal(okResult(await replacement.reply("retry"))?.outcome, "written");
    assert.equal(calls, 1);
    if (timing === "pending") assert.equal(original.replies.length, 0);
  });
}

void test("operation deadline: a publisher ignoring abort cannot overwrite the ambiguous settlement", async () => {
  const link = new RecordingLink();
  let now = 0;
  const timers = new Map<() => void, number>();
  let calls = 0;
  let signal: AbortSignal | undefined;
  const completion = Promise.withResolvers<CorpusWriteActionResult>();
  const started = Promise.withResolvers<void>();
  const executor = executorWith(link, {clock: () => now, timer: (callback, delay) => {
    timers.set(callback, now + delay); return () => { timers.delete(callback); };
  }, corpusPublisher: {publish: (_payload, abortSignal) => {
    calls += 1; signal = abortSignal; started.resolve(); return completion.promise;
  }}});
  const payload = {...capturedCase("write").payload, operationId: "operation:late-completion"};
  executor.receive(corpusRequest(payload, "first", 100), link);
  await awaitWithDeadline(started.promise, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
  now = 100;
  for (const [callback, deadline] of [...timers]) if (deadline <= now) callback();
  const first = okResult(await link.reply("first"));
  assert.equal(first?.outcome, "delivery-unconfirmed");
  assert.equal(signal?.aborted, true);
  completion.resolve(interpretPublisherReply("write", capturedCase("write").reply));
  executor.receive(corpusRequest(payload, "retry"), link);
  assert.deepEqual(okResult(await link.reply("retry")), first);
  assert.equal(calls, 1);
});

void test("operation deadline: an expired duplicate leaves the winner pending and cannot publish", async () => {
  const link = new RecordingLink();
  let now = 0;
  const timers = new Map<() => void, number>();
  let calls = 0;
  const completion = Promise.withResolvers<CorpusWriteActionResult>();
  const started = Promise.withResolvers<void>();
  const executor = executorWith(link, {clock: () => now, timer: (callback, delay) => {
    timers.set(callback, now + delay); return () => { timers.delete(callback); };
  }, corpusPublisher: {publish: () => { calls += 1; started.resolve(); return completion.promise; }}});
  const payload = {...capturedCase("write").payload, operationId: "operation:duplicate-deadline"};
  executor.receive(corpusRequest(payload, "winner", 1_000), link);
  await awaitWithDeadline(started.promise, "publisher start", CONNECTOR_TEST_HANG_CEILING_MS);
  executor.receive(corpusRequest(payload, "duplicate", 100), link);
  now = 100;
  for (const [callback, deadline] of [...timers]) if (deadline <= now) callback();
  assert.equal(okResult(await link.reply("duplicate"))?.outcome, "delivery-unconfirmed");
  completion.resolve(interpretPublisherReply("write", capturedCase("write").reply));
  const winner = okResult(await link.reply("winner"));
  assert.equal(winner?.outcome, "written");
  executor.receive(corpusRequest(payload, "replay"), link);
  assert.deepEqual(okResult(await link.reply("replay")), winner);
  assert.equal(calls, 1);
});

class PublisherTransportError extends Error {
  public override readonly name = "PublisherTransportError";
}

void test("operation cause: an unreadable reply records its reason on the delivery-unconfirmed result, and the retry replays it", async () => {
  const link = new RecordingLink();
  const records = new InMemoryRoutedWriteResults();
  const executor = executorWith(link, {corpusWriteResults: records, corpusPublisher: {publish: () =>
    Promise.resolve({outcome: "unreadable", detail: "Expected one aidb_write audit line for _inbox/notes.md, found 0."})}});
  const payload = {...capturedCase("write").payload, operationId: "operation:cause:unreadable"};
  executor.receive(corpusRequest(payload, "first"), link);
  const first = okResult(await link.reply("first"));
  assert.equal(first?.outcome, "delivery-unconfirmed");
  assert.match(first?.outcome === "delivery-unconfirmed" ? first.detail : "",
    /^The publisher's reply was unreadable: Expected one aidb_write audit line for _inbox\/notes\.md, found 0\. The corpus write's delivery is unconfirmed\./u);
  assert.deepEqual(await (await records.lookup(payload.operationId, corpusCallerScope(payload)))?.result, {outcome: "ok", result: first});
  executor.receive(corpusRequest(payload, "retry"), link);
  assert.deepEqual(okResult(await link.reply("retry")), first);
});

void test("operation cause: a failed publisher call records the error's class and never its message", async () => {
  const link = new RecordingLink();
  const message = String.raw`the publisher wrote a non-JSON line: secret-token D:\private-folder\notes.md`;
  executorWith(link, {corpusPublisher: {publish: () => Promise.reject(new PublisherTransportError(message))}})
    .receive(corpusRequest(capturedCase("write").payload, "transport"), link);
  const result = okResult(await link.reply("transport"));
  assert.equal(result?.outcome, "delivery-unconfirmed");
  const detail = result?.outcome === "delivery-unconfirmed" ? result.detail : "";
  assert.match(detail, /^The publisher call failed \(PublisherTransportError\)\. The corpus write's delivery is unconfirmed\./u);
  for (const leaked of ["secret-token", "private-folder", "non-JSON"]) assert.equal(detail.includes(leaked), false, leaked);
});

type CallerFields = Readonly<{source: string; memberNodeId?: string}>;

// ABC and abc-b5d4045c stamp the same display source, so only the authenticated node ID tells them apart.
const COLLIDING_STAMP = "cairn-plane:node:abc-b5d4045c";
const SHARED_ID_CALLERS: ReadonlyArray<readonly [string, CallerFields, CallerFields]> = [
  ["two member machines whose display stamps collide", {source: COLLIDING_STAMP, memberNodeId: "ABC"}, {source: COLLIDING_STAMP, memberNodeId: "abc-b5d4045c"}],
  ["a member machine and a browser owner", {source: "cairn-plane:node:member-one", memberNodeId: "member-one"}, {source: "cairn-plane:owner:owner-one"}],
];

for (const [name, first, second] of SHARED_ID_CALLERS) {
  void test(`operation scope: ${name} sharing an operation ID each publish, and a retry replays its own record`, async () => {
    const link = new RecordingLink();
    const calls: CorpusWriteActionPayload[] = [];
    const executor = executorWith(link, {corpusPublisher: capturedPublisher(calls), corpusWriteResults: new InMemoryRoutedWriteResults()});
    const base = {...capturedCase("write").payload, operationId: "operation:shared-by-two"};
    executor.receive(corpusRequest({...base, ...first}, "one"), link);
    await link.reply("one");
    executor.receive(corpusRequest({...base, ...second}, "two"), link);
    await link.reply("two");
    assert.equal(calls.length, 2, "the second caller got the first caller's record");
    assert.equal(calls.some((call) => "memberNodeId" in call), false, "the publisher never sees the member node ID");
    executor.receive(corpusRequest({...base, ...first}, "one-again"), link);
    await link.reply("one-again");
    assert.equal(calls.length, 2);
  });
}

void test("a publisher that stays alive after writing settles written before the deadline, and the same ID replays it", async () => {
  const link = new RecordingLink();
  const kills: Array<() => Promise<void>> = [];
  const publisher = new McpStdioCorpusPublisher(
    {nodePath: process.execPath, serverPath: fileURLToPath(new URL("./corpus-lingering-publisher.mts", import.meta.url))},
    {...process.env, FAKE_PUBLISHER_MODE: "written"},
    (kill) => { kills.push(kill); },
  );
  // The executor's clock never advances, so only the reply itself can settle the write.
  const executor = executorWith(link, {clock: () => 0, timer: () => () => undefined, corpusPublisher: publisher});
  const payload = {...capturedCase("write").payload, operationId: "operation:lingering-publisher"};
  try {
    executor.receive(corpusRequest(payload, "first"), link);
    const first = okResult(await link.reply("first"));
    assert.equal(first?.outcome, "written");
    executor.receive(corpusRequest(payload, "retry"), link);
    assert.deepEqual(okResult(await link.reply("retry")), first);
    assert.equal(kills.length, 1, "the retry replayed without starting a second publisher");
  } finally {
    for (const kill of kills) await kill();
  }
});

void test("a legacy retry cannot replay a live receipt as staged", async () => {
  const link = new RecordingLink();
  const calls: CorpusWriteActionPayload[] = [];
  const first = interpretPublisherReply("write", capturedCase("write").reply);
  assert.equal(first.outcome, "written");
  const executor = executorWith(link, {corpusPublisher: {publish: (payload) => {
    calls.push(payload);
    return Promise.resolve({...first, written: {...first.written, stagedRelativePath: first.written.promotesTo}});
  }}});
  const payload = {...capturedCase("write").payload, operationId: "operation:live-replay"};
  executor.receive(corpusRequest({...payload, directWriteReceipts: true}, "live"), link);
  assert.equal(okResult(await link.reply("live"))?.outcome, "written");
  executor.receive(corpusRequest(payload, "legacy"), link);
  assert.equal(okResult(await link.reply("legacy"))?.outcome, "delivery-unconfirmed");
  assert.equal(calls.length, 1);
});

const DEADLINE_REFUSAL: CorpusWriteActionResult = {outcome: "publisher-rejected", code: "DEADLINE_EXCEEDED", message: "the write deadline passed before INDEX was repointed."};

void test("operation deadline: the publisher gets the action's remaining time, never a payload value", async () => {
  const link = new RecordingLink();
  const remaining: number[] = [];
  const executor = executorWith(link, {clock: () => 0, timer: () => () => undefined, corpusPublisher: {publish: (_payload, _signal, remainingMs) => {
    remaining.push(remainingMs);
    return Promise.resolve(DEADLINE_REFUSAL);
  }}});
  const payload = {...capturedCase("handoff-create").payload, operationId: "operation:remaining", deadline: 1, remainingMs: 1} as unknown as CorpusWriteActionPayload;
  executor.receive(corpusRequest(payload, "remaining", 4_000), link);
  await link.reply("remaining");
  assert.deepEqual(remaining, [4_000]);
});

void test("operation deadline: a definite reply that the executor reads after expiry settles definite", async () => {
  const link = new RecordingLink();
  let now = 0;
  const executor = executorWith(link, {clock: () => now, timer: () => () => undefined, corpusPublisher: {publish: () => {
    now = 100;
    return Promise.resolve(DEADLINE_REFUSAL);
  }}});
  executor.receive(corpusRequest({...capturedCase("handoff-create").payload, operationId: "operation:late-refusal"}, "late", 100), link);
  assert.deepEqual(okResult(await link.reply("late")), {...DEADLINE_REFUSAL, operationId: "operation:late-refusal"});
});

void test("operation deadline: a definite refusal received before the deadline timer fires settles definite, replays, and a new ID publishes", async () => {
  const link = new RecordingLink();
  let now = 0;
  const timers = new Map<() => void, number>();
  const inner = new InMemoryRoutedWriteResults();
  const recording = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = true;
  const records: RoutedWriteResults = {
    begin: (...args) => inner.begin(...args),
    lookup: (...args) => inner.lookup(...args),
    settle: async (...args) => {
      if (held) {
        held = false;
        recording.resolve();
        await release.promise;
      }
      return await inner.settle(...args);
    },
  };
  const replies = [DEADLINE_REFUSAL, interpretPublisherReply("handoff-create", capturedCase("handoff-create").reply)];
  const executor = executorWith(link, {clock: () => now, corpusWriteResults: records, timer: (callback, delay) => {
    timers.set(callback, now + delay); return () => { timers.delete(callback); };
  }, corpusPublisher: {publish: () => Promise.resolve(replies.shift() ?? assert.fail("published a third time"))}});
  const payload = {...capturedCase("handoff-create").payload, operationId: "operation:refused-at-deadline"};
  executor.receive(corpusRequest(payload, "first", 100), link);
  await awaitWithDeadline(recording.promise, "the reply reaching the record", CONNECTOR_TEST_HANG_CEILING_MS);
  now = 100;
  for (const [callback, deadline] of [...timers]) if (deadline <= now) callback();
  const first = okResult(await link.reply("first"));
  assert.deepEqual(first, {...DEADLINE_REFUSAL, operationId: payload.operationId});
  release.resolve();
  executor.receive(corpusRequest(payload, "replay"), link);
  assert.deepEqual(okResult(await link.reply("replay")), first);
  executor.receive(corpusRequest({...payload, operationId: "operation:after-refusal"}, "fresh"), link);
  assert.equal(okResult(await link.reply("fresh"))?.outcome, "written");
  assert.equal(replies.length, 0);
});
