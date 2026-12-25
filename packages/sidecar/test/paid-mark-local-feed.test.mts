import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { DaemonFeedSource, FeedEventListener, FeedSourceLifecycle, RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";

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
  const seen: RawAgentSnapshot[] = [];
  const source = new LocalMetadataFeedSource({ source: daemon, connectorStateRoot: stateRoot, diagnostics: (message) => said.push(String(message)) });
  const consumer = new FeedConsumer([{
    nodeId: source.nodeId, heartbeatIntervalMs: source.heartbeatIntervalMs,
    subscribe: (next, lifecycle) => source.subscribe((event: RawFeedEvent, position) => {
      if (event.event === "agent.list") seen.push(...event.agents);
      next(event, position);
    }, lifecycle),
  }], { heartbeatSilenceMs: 60_000 });
  consumer.start();
  t.after(() => consumer.close());
  const list = (agent: RawAgentSnapshot = AGENT) => {
    seen.length = 0;
    listener?.({ event: "agent.list", agents: [agent] });
    return { key: consumer.getRoster()[0]?.message.paidKey, record: seen[0]?.paid_record };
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
  assert.equal(lane.list().key, undefined, "a session that was never recorded in this pane");
});

void test("a paid record that cannot be read is said and carried, never read as no key", async (t) => {
  const lane = await paidLane(t);
  await writeFile(join(lane.stateRoot, "paid-sessions", SESSION_ID), "not a key name!");
  assert.deepEqual(lane.list(), { key: undefined, record: "unreadable" });
  lane.list();
  assert.equal(lane.said.filter((message) => message.includes("record could not be read")).length, 1);
  await writeFile(join(lane.routes, SETTINGS), "{");
  await rm(join(lane.routes, SETTINGS));
  await writeFile(join(lane.routes, SETTINGS.replace("000000000000", "000000000001")), "{");
  assert.equal(lane.list().record, "unreadable", "unreadable settings");
});

void test("a machine with no paid lane lists as before", async (t) => {
  const lane = await paidLane(t);
  await rm(lane.routes, { recursive: true });
  assert.deepEqual(lane.list(), { key: undefined, record: undefined });
  assert.deepEqual(lane.said, []);
});
