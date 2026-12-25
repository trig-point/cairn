import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { DaemonFeedSource, FeedEventListener, FeedSourceLifecycle, RawAgentSnapshot } from "@cairn/contract/fleet";

import { LocalMetadataFeedSource } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/index.ts";

const SESSION_ID = "88da7fb0-deae-48f4-b825-84330a299c75";
const SETTINGS = `claude-${Buffer.from("w1:p1").toString("hex")}-000000000000.json`;
const AGENT: RawAgentSnapshot = {
  terminal_id: "term-1", agent_status: "idle", agent: "claude", pane_id: "w1:p1", workspace_id: "w1", name: "paid-lane",
  agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
};

/** The files a connector leaves for a Claude lane on a paid key, read by the host's own feed. */
async function paidLane(t: TestContext) {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-paid-mark-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const routes = join(stateRoot, "gateway-routes");
  const marker = join(`${routes}.ran`, SETTINGS);
  for (const folder of [routes, `${routes}.ran`, join(stateRoot, "paid-sessions")]) await mkdir(folder, { recursive: true });
  await writeFile(join(routes, SETTINGS), JSON.stringify({ cairnPaidKey: "work", cairnPaidMarker: marker }));
  await writeFile(marker, "");
  await writeFile(join(stateRoot, "paid-sessions", SESSION_ID), "work");

  let listener: FeedEventListener | undefined;
  const daemon: DaemonFeedSource = {
    nodeId: "host-node", heartbeatIntervalMs: 2_000,
    subscribe: (next: FeedEventListener, lifecycle: FeedSourceLifecycle) => { listener = next; lifecycle.open(1); return () => undefined; },
  };
  const said: string[] = [];
  const source = new LocalMetadataFeedSource({ source: daemon, connectorStateRoot: stateRoot, diagnostics: (message) => said.push(String(message)) });
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  consumer.start();
  t.after(() => consumer.close());
  const list = (agent: RawAgentSnapshot = AGENT) => {
    listener?.({ event: "agent.list", agents: [agent] });
    // What the page gets, not the raw listing.
    const row = consumer.getRoster()[0]?.message;
    return { key: row?.paidKey, record: row?.paidRecord };
  };
  return { stateRoot, routes, marker, said, list };
}

void test("a paid agent on the host's own machine is marked from the connector's files", async (t) => {
  const lane = await paidLane(t);
  assert.deepEqual(lane.list(), { key: "work", record: undefined }, "before the first saved terminal, by the file's name");
  await writeFile(join(lane.routes, `${SETTINGS}.agent`), JSON.stringify({ terminalId: "term-1", sessionId: SESSION_ID, paneId: "w1:p1" }));
  assert.equal(lane.list({ ...AGENT, pane_id: "w2:p9" }).key, "work", "moved to another pane, by its terminal");
  assert.equal(lane.list({ ...AGENT, terminal_id: "term-2", pane_id: "w2:p9" }).key, undefined, "another agent");
  await rm(lane.marker);
  assert.equal(lane.list().key, "work", "the record says which key, marker or not");
  await rm(join(lane.stateRoot, "paid-sessions", SESSION_ID));
  assert.equal(lane.list().key, undefined, "a session that was never recorded");
  await writeFile(join(lane.stateRoot, "paid-sessions", SESSION_ID), "work");
  assert.deepEqual(lane.list({ ...AGENT, paid_record: "unmatched" }), { key: undefined, record: "unmatched" }, "found off its key already");
});

void test("a paid record that cannot be read is said and carried, never read as no key", async (t) => {
  const lane = await paidLane(t);
  await writeFile(join(lane.stateRoot, "paid-sessions", SESSION_ID), "not a key name!");
  assert.deepEqual(lane.list(), { key: undefined, record: "unreadable" });
  await rm(lane.marker);
  assert.deepEqual(lane.list(), { key: undefined, record: "unreadable" }, "with the marker gone too");
  assert.equal(lane.said.filter((message) => message.includes("record could not be read")).length, 1);
  await writeFile(join(lane.routes, SETTINGS), "{");
  await rm(join(lane.routes, SETTINGS));
  await writeFile(join(lane.routes, SETTINGS.replace("000000000000", "000000000001")), "{");
  assert.equal(lane.list().record, "unreadable", "unreadable settings");
});

void test("a machine with no paid lane lists as before", async (t) => {
  const lane = await paidLane(t);
  await rm(lane.routes, { recursive: true });
  await rm(join(lane.stateRoot, "paid-sessions"), { recursive: true });
  assert.deepEqual(lane.list(), { key: undefined, record: undefined });
  assert.deepEqual(lane.said, []);
});

void test("a paid conversation in an agent that was not started on its key is marked, so a switch can refuse it", async (t) => {
  const lane = await paidLane(t);
  const ordinary = { ...AGENT, terminal_id: "term-2", pane_id: "w2:p9" };
  assert.deepEqual(lane.list(ordinary), { key: undefined, record: "unmatched" });
  await writeFile(join(lane.stateRoot, "paid-sessions", SESSION_ID), "other");
  assert.deepEqual(lane.list(), { key: undefined, record: "unmatched" }, "a paid pane on another key's conversation");
  await rm(lane.routes, { recursive: true });
  assert.deepEqual(lane.list(ordinary), { key: undefined, record: "unmatched" }, "with no paid lane left on the machine");
  await writeFile(join(lane.stateRoot, "paid-sessions", SESSION_ID), "not a key name!");
  assert.deepEqual(lane.list(ordinary), { key: undefined, record: "unreadable" });
});
