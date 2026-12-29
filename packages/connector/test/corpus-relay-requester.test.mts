import assert from "node:assert/strict";
import test from "node:test";
import { SUGGEST_TOPICS_INTERNAL_READ } from "@cairn/contract";
import {
  CORPUS_RELAY_LOCAL_VERSION,
  parseConnectorFrame,
  type ConnectorCorpusWriteFrame,
  type ConnectorCorpusReadFrame,
  type ConnectorCorpusWriteReplyFrame,
  type CorpusRelayLocalRequest,
  type CorpusRelayResult,
} from "@cairn/contract/fleet";
import { CorpusRelayRequester, type CorpusRelayLink } from "../src/corpus-relay/requester.ts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle } from "./support/settle.mts";

const READINESS_WAIT_MS = 10_000;
const REPLY_TIMEOUT_MS = 30_000;
const FIRST_RETRY_MS = 250;
const OPERATION_ID = "caller:requester-1";

const REQUEST: CorpusRelayLocalRequest = {
  relay: 1,
  operationId: OPERATION_ID,
  canonicalNodeId: "host-a",
  payload: { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-requester.md", content: "# R\n" },
};

const WRITTEN: CorpusRelayResult = {
  outcome: "written",
  written: {
    kind: "write",
    stagedRelativePath: "_inbox/_global/personal/cairn/2026-10-12-requester.md",
    promotesTo: "_global/personal/cairn/2026-10-12-requester.md",
    bytesWritten: 4,
    contentSha256: "a".repeat(64),
    writeResult: {},
    updateResult: null,
    handoffResult: null,
  },
};

class FakeLink implements CorpusRelayLink {
  public readonly sent: ConnectorCorpusWriteFrame[] = [];
  public readonly reads: ConnectorCorpusReadFrame[] = [];
  public accepting = true;

  public sendChecked(text: string): boolean {
    if (!this.accepting) return false;
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.corpus.write") this.sent.push(frame);
    if (frame.type === "connector.corpus.read") this.reads.push(frame);
    return true;
  }
}

function rig(options: Readonly<{ ready?: boolean; refusedVersion?: number; upgrade?: string; nameUpgrade?: string; readUpgrade?: string; listUpgrade?: string }> = {}) {
  const timer = new ManualTimer();
  const link = new FakeLink();
  const diagnostics: string[] = [];
  const state = { ready: options.ready ?? true, refusedVersion: options.refusedVersion };
  let minted = 0;
  const requester = new CorpusRelayRequester({
    nodeId: "member",
    readyLink: () => (state.ready ? link : undefined),
    refusedPlaneVersion: () => state.refusedVersion,
    knowledgeRecordUpgrade: () => options.upgrade,
    knowledgeReadUpgrade: () => options.readUpgrade,
    knowledgeNameTopicUpgrade: () => options.nameUpgrade,
    knowledgeTopicListUpgrade: () => options.listUpgrade,
    timer,
    replyTimeoutMs: REPLY_TIMEOUT_MS,
    readinessWaitMs: READINESS_WAIT_MS,
    retryDelaysMs: [FIRST_RETRY_MS, 1_000],
    mintRequestId: () => {
      minted += 1;
      return `relay-${String(minted)}`;
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const reply = (requestId: string, result: CorpusRelayResult, from: CorpusRelayLink = link): void => {
    const frame: ConnectorCorpusWriteReplyFrame = { type: "connector.corpus.write.reply", requestId, operationId: OPERATION_ID, result };
    requester.replyReceived(frame, from);
  };
  return { timer, link, diagnostics, state, requester, reply };
}

void test("a missing member or sidecar capability refuses before the connector sends a knowledge write", async () => {
  for (const upgrade of ["this machine's connector", "the sidecar"]) {
    const {requester, link} = rig({upgrade});
    const pending = requester.relay({...REQUEST, payload: {kind: "knowledge-record", statement: {
      subject: {kind: "topic", topic: {name: "Consensus"}}, event: "attested", level: "follows", evidence: "I can follow it.",
      context: {kind: "conversation-session", reference: "codex:session-id"},
    }}});
    await settle();
    assert.deepEqual(link.sent, []);
    const result = await pending;
    assert.deepEqual(result.result, {outcome: "error", code: "knowledge-record-upgrade-required",
      message: `Upgrade ${upgrade} to record knowledge. Nothing was sent.`});
    assert.equal(result.sent, false);
  }
});

void test("a missing naming capability refuses a topic naming before it is sent", async () => {
  const {requester, link} = rig({nameUpgrade: "the sidecar"});
  const pending = requester.relay({...REQUEST, payload: {kind: "knowledge-record",
    statement: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}}});
  await settle();
  assert.deepEqual(link.sent, []);
  assert.deepEqual((await pending).result, {outcome: "error", code: "knowledge-record-upgrade-required",
    message: "Upgrade the sidecar to record knowledge. Nothing was sent."});
});

void test("a missing member or sidecar capability refuses a knowledge read before it is sent", async () => {
  for (const upgrade of ["this machine's connector", "the sidecar"]) {
    const {requester, link} = rig({readUpgrade: upgrade});
    const pending = requester.relayRead({relay: 1,
      type: "connector.corpus.read", requestId: "local-read",
      canonicalNodeId: "canonical-node", tool: "knowledge_read", arguments: {topic: {name: "Consensus"}}});
    await settle();
    assert.deepEqual(link.reads, []);
    const result = await pending;
    assert.deepEqual(result.result, {outcome: "refused", refusal: "knowledge-read-upgrade-required",
      message: `Upgrade ${upgrade} to read knowledge. Nothing was sent.`});
  }
});

void test("a topic list is refused without its capability while a plain knowledge read is sent", async () => {
  for (const listTopics of [true, false, undefined]) {
    const {requester, link} = rig({listUpgrade: "the sidecar"});
    const controller = new AbortController();
    const pending = requester.relayRead({relay: 1,
      type: "connector.corpus.read", requestId: "local-read", canonicalNodeId: "canonical-node", tool: "knowledge_read",
      arguments: {topic: {name: "Consensus"}, ...(listTopics === undefined ? {} : {list_topics: listTopics})}}, controller.signal);
    await settle();
    assert.equal(link.reads.length, listTopics === undefined ? 1 : 0);
    if (listTopics !== undefined) {
      assert.deepEqual((await pending).result, {outcome: "refused", refusal: "knowledge-read-upgrade-required",
        message: "Upgrade the sidecar to list topics. Nothing was sent."});
    } else {
      controller.abort();
      await pending.catch(() => undefined);
    }
  }
});

void test("reads keep correlation and link ownership while writes settle independently", async () => {
  const { requester, link, reply, timer } = rig();
  const request = { relay: 1,
    type: "connector.corpus.read", requestId: "local-read", canonicalNodeId: "canonical-node", tool: "aidb_get", arguments: { relative_path: "note.md" } } as const;
  const unready = rig({ ready: false, refusedVersion: 22 });
  const notReady = await unready.requester.relayRead(request);
  assert.equal(notReady.result.outcome === "refused" && notReady.result.refusal, "host-corpus-restarting");
  assert.equal(unready.link.reads.length, 0);
  const writing = requester.relay(REQUEST);
  const reading = requester.relayRead(request);
  await settle();
  assert.equal(link.reads.length, 1);
  const requestId = link.reads[0]!.requestId;
  const result = { outcome: "answered", isError: true, text: "host error\nread root: canonical-authoring" } as const;
  requester.readReplyReceived({ type: "connector.corpus.read.reply", requestId, result: { ...result, text: "forged" } }, new FakeLink());
  requester.readReplyReceived({ type: "connector.corpus.read.reply", requestId: "wrong-id", result: { ...result, text: "forged" } }, link);
  reply(link.sent[0]!.requestId, WRITTEN);
  assert.equal((await writing).result.outcome, "written");
  requester.readReplyReceived({ type: "connector.corpus.read.reply", requestId, result }, link);
  assert.deepEqual(await reading, { relay: 1,
    type: "connector.corpus.read.reply", requestId: "local-read", result });
  for (const [finish, refusal] of [[() => requester.linkGone(link), "host-unreachable"], [() => timer.runDelay(REPLY_TIMEOUT_MS), "host-corpus-restarting"]] as const) {
    const pending = requester.relayRead(request);
    await settle();
    finish();
    const answer = await pending;
    assert.equal(answer.result.outcome, "refused");
    assert.equal(answer.result.outcome === "refused" && answer.result.refusal, refusal);
    if (answer.result.outcome === "refused" && answer.result.refusal === "host-unreachable") assert.equal(answer.result.canonicalNodeId, request.canonicalNodeId);
  }
  assert.equal(link.reads.length, 3);
});

void test("cancels corpus reads while waiting for readiness or a reply", async () => {
  const request = { relay: 1, requestId: "preview", canonicalNodeId: "canonical-node",
    type: "connector.corpus.read",
    tool: "aidb_get", arguments: { relative_path: "note.md", include_typed: true } } as const;
  const unready = rig({ ready: false });
  const controller = new AbortController();
  const waiting = unready.requester.relayRead(request, controller.signal);
  await settle();
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(unready.link.reads.length, 0);
  const ready = rig();
  const active = new AbortController();
  const pending = ready.requester.relayRead(request, active.signal);
  await settle();
  const frame = ready.link.reads[0]!;
  assert.ok(frame);
  active.abort();
  assert.equal((await pending).result.outcome, "refused");
  ready.requester.readReplyReceived({ type: "connector.corpus.read.reply", requestId: frame.requestId,
    result: { outcome: "answered", isError: false, text: "late reply" } }, ready.link);
  assert.match(ready.diagnostics[0] ?? "", /unmatched corpus read reply/u);
});

void test("a ready link carries the write once and the host's settlement comes back as sent", async () => {
  const { link, requester, reply } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  assert.deepEqual(link.sent, [{ type: "connector.corpus.write", requestId: "relay-1", operationId: OPERATION_ID, canonicalNodeId: "host-a", payload: REQUEST.payload }]);
  reply("relay-1", WRITTEN);
  assert.deepEqual(await pending, { relay: 1, operationId: OPERATION_ID, sent: true, result: WRITTEN });
});

void test("a call made before the link is ready waits for it, then sends", async () => {
  const { link, requester, reply, state } = rig({ ready: false });
  const pending = requester.relay(REQUEST);
  await settle();
  assert.equal(link.sent.length, 0);
  state.ready = true;
  requester.readinessChanged();
  await settle();
  assert.equal(link.sent.length, 1);
  reply("relay-1", WRITTEN);
  assert.equal((await pending).result.outcome, "written");
});

void test("a link that never becomes ready is refused as not ready, and nothing is sent", async () => {
  const { link, requester, timer } = rig({ ready: false });
  const pending = requester.relay(REQUEST);
  await settle();
  timer.runDelay(READINESS_WAIT_MS);
  const answer = await pending;
  assert.equal(answer.sent, false);
  assert.equal(answer.result.outcome === "error" ? answer.result.code : answer.result.outcome, "machine-not-connected");
  assert.match(answer.result.outcome === "error" ? answer.result.message : "", /local feed has not reported yet\. Nothing was sent\./u);
  assert.equal(link.sent.length, 0);
});

void test("a host that refused this connector's version is named, and nothing is sent", async () => {
  const { link, requester } = rig({ ready: false, refusedVersion: 22 });
  const answer = await requester.relay(REQUEST);
  assert.equal(answer.sent, false);
  assert.equal(answer.result.outcome === "error" ? answer.result.code : answer.result.outcome, "version-mismatch");
  assert.match(answer.result.outcome === "error" ? answer.result.message : "", /host protocol 22/u);
  assert.equal(link.sent.length, 0);
});

void test("a link lost after the send answers delivery-unconfirmed and is never resent", async () => {
  const { link, requester } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  requester.linkGone(link);
  const answer = await pending;
  assert.equal(answer.sent, true);
  assert.equal(answer.result.outcome === "error" ? answer.result.code : answer.result.outcome, "delivery-unconfirmed");
  await settle();
  assert.equal(link.sent.length, 1);
});

void test("a host that never answers is delivery-unconfirmed after the reply timeout", async () => {
  const { link, requester, timer } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  timer.runDelay(REPLY_TIMEOUT_MS);
  const answer = await pending;
  assert.equal(answer.result.outcome === "error" ? answer.result.code : answer.result.outcome, "delivery-unconfirmed");
  assert.equal(link.sent.length, 1);
});

void test("a host refusal that ran nothing is retried after backoff with the same operation ID", async () => {
  const { link, requester, reply, timer } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  reply("relay-1", { outcome: "error", code: "machine-not-connected", message: "not ready" });
  await settle();
  assert.equal(link.sent.length, 1, "no resend before the backoff");
  timer.runDelay(FIRST_RETRY_MS);
  await settle();
  assert.equal(link.sent.length, 2);
  assert.equal(link.sent[1]?.requestId, "relay-2");
  assert.equal(link.sent[1]?.operationId, OPERATION_ID);
  reply("relay-2", WRITTEN);
  assert.equal((await pending).result.outcome, "written");
});

void test("any other host error is final and returned as it came", async () => {
  const { link, requester, reply } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  const refused: CorpusRelayResult = { outcome: "error", code: "canonical-unreachable", message: "down" };
  reply("relay-1", refused);
  assert.deepEqual((await pending).result, refused);
  assert.equal(link.sent.length, 1);
});

void test("a reply arriving on another link is ignored and the request keeps waiting", async () => {
  const { requester, reply, diagnostics } = rig();
  const pending = requester.relay(REQUEST);
  await settle();
  reply("relay-1", WRITTEN, new FakeLink());
  assert.ok(diagnostics.some((line) => line.includes("relay-1")));
  reply("relay-1", WRITTEN);
  assert.equal((await pending).result.outcome, "written");
});

void test("a link that takes nothing is not retried in a loop; the call ends when the wait runs out", async () => {
  const { link, requester, timer } = rig();
  link.accepting = false;
  const pending = requester.relay(REQUEST);
  await settle();
  timer.runDelay(READINESS_WAIT_MS);
  const answer = await pending;
  assert.equal(answer.sent, false);
  assert.equal(link.sent.length, 0);
});

void test("internal topic-suggestion reads refuse without waiting for the 15 s link-readiness window", async () => {
  const { requester, timer } = rig({ ready: false });
  const reply = await requester.relayRead({
    relay: CORPUS_RELAY_LOCAL_VERSION,
    type: "connector.corpus.read",
    requestId: "suggest-no-link",
    canonicalNodeId: "host-a",
    tool: SUGGEST_TOPICS_INTERNAL_READ,
    arguments: { embed_text: "# Note\n" },
  });
  assert.equal(reply.result.outcome, "refused");
  assert.equal(reply.result.refusal, "host-corpus-restarting");
  assert.equal(timer.countDelay(READINESS_WAIT_MS), 0);
});
