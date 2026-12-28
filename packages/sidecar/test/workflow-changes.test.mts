import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import {
  parseServerMessage, PROTOCOL_VERSION_MAX as version, WORKFLOW_CHANGE_MAX_TEXT_BYTES,
  type WorkflowChangeRequestMessage, type WorkflowChangeResultMessage,
} from "@cairn/contract";
import { decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { machineSecretHash, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { askOwner } from "../src/operator-asks.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import { MessageRouter } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { serveBrowserSocket } from "../src/sidecar.ts";
import { workflowChangeDisposition } from "../src/workflow-changes.ts";
import { savePress } from "../src/workflow-press-store.ts";
import { agentList, rawAgent, ScriptedFeedSource } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";

const host = "test-host";
const storeFile = "changes-store";
type Operation = WorkflowChangeRequestMessage["operation"];
type Send = Extract<Operation, { action: "send" }>;
type Result = WorkflowChangeResultMessage["result"];
const path = ".github/workflows/ci.yml";
const send = (over: Partial<Send> = {}): Send => ({ action: "send", repository: "acme/widgets", branch: "agent/work", head: "a".repeat(40),
  title: "Run on tags", files: [{ path, change: "changed", text: "on: push\r\nname: ci" }], ...over });

async function fixture(context: TestContext) {
  let credentialCurrent = true;
  const directory = await mkdtemp(join(tmpdir(), "workflow-changes-"));
  const hostFeed = new ScriptedFeedSource(host);
  const feed = new FeedConsumer([hostFeed], { heartbeatSilenceMs: timeout });
  hostFeed.open();
  hostFeed.emit(agentList([rawAgent("owner"), rawAgent("other")]));
  const identities = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: () => null });
  const failures: unknown[] = [];
  const open = () => workflowChangeDisposition({ path: join(directory, storeFile), hosted: true, feed, identities,
    onError: error => { failures.push(error); } });
  let store = open();
  const controller = new FeedLeaseRouterController(feed, new LeaseRegistry({ ttlMs: timeout }), () => undefined, {});
  const router = new MessageRouter({ nodeIdDefault: host, dispositions: {
    ...controller.createDispositionTable(),
    "workflow-change.request": { kind: "handler", handle: (message, caller) => store.handle(message, caller) },
  } });
  const secret = "workflow-test-secret";
  const registry = new RevocableMachineRegistry({ generation: 1, revokedHashes: [],
    admitted: [{ nodeId: host, secretHash: machineSecretHash(secret), credentialGeneration: 1 }] });
  const uplink = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, helloTimeoutMs: timeout, verifier: registry,
    onLane: lane => serveBrowserSocket(lane.socket, { nodeId: host, helloTimeoutMilliseconds: timeout,
      onConnection: connection => router.onConnection(connection), inputOrigin: "automation", laneNodeId: lane.nodeId,
      revoked: lane.revoked, laneAskOwner: askOwner(registry.snapshot.admitted[0]), laneCredentialCurrent: () => credentialCurrent }),
  });
  const socket = new WebSocket(`ws://127.0.0.1:${uplink.address().port}/lane`, [...machineSubprotocols(secret)]);
  context.after(async () => {
    socket.terminate();
    router.close();
    feed.close();
    store.close();
    identities.close();
    await uplink.close();
    await rm(directory, { recursive: true, force: true });
  });
  await once(socket, "open");
  await runClientHello(socket, { requestId: "hello", protocolVersions: { min: version, max: version }, capabilities: [], timeoutMilliseconds: timeout });
  async function request<Kind extends Result["kind"]>(operation: Operation, kind: Kind, pane = "owner") {
    const next = once(socket, "message");
    const requestId = randomUUID();
    socket.send(JSON.stringify({ type: "workflow-change.request", requestId, paneId: `pane-${pane}`, operation }));
    const [data] = await next as [WebSocket.RawData];
    const reply = parseServerMessage(JSON.parse(decodeSocketText(data)));
    if (reply.type !== "workflow-change.result" || reply.result.kind !== kind) assert.fail(JSON.stringify(reply).slice(0, 500));
    return reply.result as Extract<Result, { kind: Kind }>;
  }
  const stored = () => {
    const database = new DatabaseSync(join(directory, storeFile), { readOnly: true });
    try { return database.prepare("SELECT record FROM changes").all().map(row => String(row.record)).join("\n"); }
    finally { database.close(); }
  };
  return { request, failures, stored, hostFeed, store: () => store, restart: () => { store.close(); store = open(); },
    expireCredential: () => { credentialCurrent = false; } };
}

void test("a change is kept byte for byte, at the full size, after its agent ended and the host restarted", { timeout }, async context => {
  const { request, store, restart, hostFeed } = await fixture(context);
  // A control character takes six bytes in JSON, the widest a text of this size gets on the wire.
  const widest = "\u0001".repeat(WORKFLOW_CHANGE_MAX_TEXT_BYTES - 8) + "\r\nend";
  const files: Send["files"] = [{ path, change: "changed", text: widest }, { path: `${path}2`, change: "added", text: "\uFEFF" }];
  const { change } = await request(send({ files }), "saved");
  assert.deepEqual([change.version, change.state], [1, "open"]);
  hostFeed.emit(agentList([rawAgent("other")]));
  restart();
  assert.deepEqual(store().read(change.id, 1)?.files, files);
  assert.deepEqual(store().listOpen().map(open => open.id), [change.id]);
});

void test("two agents each keep their own open change for one branch", { timeout }, async context => {
  const { request, store } = await fixture(context);
  const mine = (await request(send(), "saved")).change;
  const theirs = (await request(send({ title: "Mine too" }), "saved", "other")).change;
  assert.notEqual(theirs.id, mine.id);
  assert.deepEqual((await request({ action: "list" }, "list")).changes, [mine]);
  assert.deepEqual((await request({ action: "list" }, "list", "other")).changes, [theirs]);
  assert.equal((await request({ action: "withdraw", id: mine.id }, "error", "other")).code, "not-found");
  assert.equal((await request({ action: "withdraw", id: theirs.id }, "error")).code, "not-found");
  assert.deepEqual(store().listOpen().map(({ title }) => title), ["Run on tags", "Mine too"]);
});

void test("the operator discards only the shown version, and its text goes", { timeout }, async context => {
  const { request, store, stored } = await fixture(context);
  await request(send(), "saved");
  const { change } = await request(send({ title: "Again" }), "saved");
  assert.equal(store().discard(change.id, 1), false);
  assert.equal(store().listOpen().length, 1);
  assert.equal(store().discard(change.id, 2), true);
  assert.deepEqual(store().listOpen(), []);
  assert.doesNotMatch(stored(), /on: push/u);
});

void test("the same content sent again keeps the version, and changed content raises it", { timeout }, async context => {
  const { request } = await fixture(context);
  const first = (await request(send({ ticket: "ABC-1" }), "saved")).change;
  assert.deepEqual((await request(send({ ticket: "ABC-1" }), "saved")).change, first);
  const changed = (await request(send({ ticket: "ABC-1", reason: "Tags were skipped" }), "saved")).change;
  assert.deepEqual([changed.id, changed.version], [first.id, 2]);
});

void test("an agent that gets a Cairn ID after handing in still lists and withdraws its change", { timeout }, async context => {
  const { request, hostFeed } = await fixture(context);
  const first = (await request(send(), "saved")).change;
  hostFeed.emit(agentList([rawAgent("owner", { cairn_agent_id: "a0000000-0000-4000-8000-000000000001", cairn_agent_id_status: "bound" })]));
  assert.deepEqual((await request({ action: "list" }, "list")).changes, [first]);
  const replaced = (await request(send({ title: "Run on releases" }), "saved")).change;
  assert.deepEqual([replaced.id, replaced.version], [first.id, 2]);
  assert.equal((await request({ action: "withdraw", id: first.id }, "saved")).change.state, "withdrawn");
});

void test("a lane whose credential is no longer current is refused", { timeout }, async context => {
  const { request, store, expireCredential } = await fixture(context);
  expireCredential();
  assert.equal((await request(send(), "error")).code, "unauthenticated");
  assert.deepEqual(store().listOpen(), []);
});

void test("sending again replaces the change, and withdrawing keeps the row without its text", { timeout }, async context => {
  const { request, store, stored } = await fixture(context);
  const first = (await request(send(), "saved")).change;
  const second = (await request(send({ files: [{ path, change: "changed", text: "on: release\n" }] }), "saved")).change;
  assert.deepEqual([second.id, second.version], [first.id, 2]);
  assert.equal(store().read(first.id, 1), undefined);
  assert.equal(store().read(first.id, 2)?.files[0]?.text, "on: release\n");
  assert.equal((await request({ action: "withdraw", id: first.id }, "saved")).change.state, "withdrawn");
  assert.equal(store().read(first.id, 2), undefined);
  assert.deepEqual(store().listOpen(), []);
  assert.ok(!stored().includes("on: release"), "the withdrawn text is still stored");
  assert.deepEqual((await request({ action: "list" }, "list")).changes.map(({ state, files }) => ({ state, files })),
    [{ state: "withdrawn", files: [{ path, change: "changed" }] }]);
  assert.notEqual((await request(send(), "saved")).change.id, first.id);
});

void test("the host refuses paths, texts and sizes on its own", { timeout }, async context => {
  const { request, store } = await fixture(context);
  const file = (at: string, text = "x") => ({ path: at, change: "added" as const, text });
  const rows: ReadonlyArray<readonly [Partial<Send>, RegExp]> = [
    [{ files: [file("src/ci.yml")] }, /only files under/u],
    [{ files: [file(".github/workflows/../x.yml")] }, /cannot hold "\.\."/u],
    [{ files: [file(".github/workflows\\x.yml")] }, /backslash/u],
    [{ files: [file(".github/workflows//x.yml")] }, /empty part/u],
    [{ files: [file(path), file(path)] }, /given twice/u],
    [{ files: [file(path, "\uD800")] }, /not UTF-8/u],
    [{ files: Array.from({ length: 21 }, (_, index) => file(`${path}${index}`)) }, /At most 20 files/u],
    [{ files: [file(path, "é".repeat(WORKFLOW_CHANGE_MAX_TEXT_BYTES / 2)), file(`${path}2`)] }, /at most 256 KiB/u],
    [{ title: "t".repeat(201) }, /title of at most 200/u],
    [{ title: "two\nlines" }, /title must be one line/u],
    [{ reason: "r".repeat(501) }, /reason can have at most 500/u],
  ];
  for (const [over, message] of rows) {
    const refused = await request(send(over), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail, message);
  }
  assert.deepEqual(store().listOpen(), []);
  const renamed: Send["files"] = [{ path, change: "deleted" }, file(".github/workflows/CI.yml")];
  await request(send({ files: renamed }), "saved");
});

void test("a change that is being sent can't be replaced, withdrawn or discarded", async (context) => {
  const { request, store } = await fixture(context);
  const { change } = await request(send(), "saved");
  savePress(store().database()!, { id: "press-1", kind: "send", changeId: change.id, version: change.version, digest: "d", repository: change.repository,
    branch: change.branch, by: "operator@cairn.invalid", accountId: 1, login: "operator", startedAt: change.updatedAt, state: "running", noticed: false });
  assert.equal((await request(send({ title: "Another" }), "error")).code, "unavailable");
  assert.equal((await request({ action: "withdraw", id: change.id }, "error")).code, "unavailable");
  assert.equal(store().discard(change.id, change.version), false);
  assert.equal(store().read(change.id, change.version)?.title, "Run on tags");
});
