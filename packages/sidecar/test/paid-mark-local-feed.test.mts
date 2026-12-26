import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { DaemonFeedSource, FeedEventListener, FeedSourceLifecycle, RawAgentSnapshot } from "@cairn/contract/fleet";

import { PaidPaneReader } from "@cairn/connector";

import { LocalMetadataFeedSource } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/index.ts";

const SESSION_ID = "88da7fb0-deae-48f4-b825-84330a299c75";
const AGENT: RawAgentSnapshot = {
  terminal_id: "term-1", agent_status: "idle", agent: "claude", pane_id: "w1:p1", workspace_id: "w1", name: "paid-lane",
  agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
};

/** A paid conversation's record and a paid settings file, read by the host's own feed. */
async function paidLane(t: TestContext) {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-paid-mark-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const conversations = join(stateRoot, "paid-sessions");
  await mkdir(conversations, { recursive: true });
  await writeFile(join(conversations, SESSION_ID), "work");
  const settings = join(stateRoot, "paid.json");
  await writeFile(settings, JSON.stringify({ cairnPaidKey: "work", cairnPaidMarker: join(stateRoot, "marker") }));
  const process = { pid: 20, argv: ["claude", "--settings", settings] };

  let listener: FeedEventListener | undefined;
  const daemon: DaemonFeedSource = {
    nodeId: "host-node", heartbeatIntervalMs: 2_000,
    subscribe: (next: FeedEventListener, lifecycle: FeedSourceLifecycle) => { listener = next; lifecycle.open(1); return () => undefined; },
  };
  const said: string[] = [];
  const paidPanes = new PaidPaneReader({ conversations, onDiagnostic: (message) => said.push(message),
    readProcessInfo: () => Promise.resolve({ shell_pid: 10, foreground_process_group_id: process.pid, foreground_processes: [{ ...process }] }) });
  const source = new LocalMetadataFeedSource({ source: daemon, paneReaders: { paidPanes } as never, diagnostics: (message) => said.push(String(message)) });
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  consumer.start();
  t.after(() => consumer.close());
  const list = async (agent: RawAgentSnapshot = AGENT) => {
    for (let pass = 0; pass < 2; pass += 1) {
      listener?.({ event: "agent.list", agents: [agent] });
      await new Promise((done) => setImmediate(done));
    }
    // What the page gets, not the raw listing.
    const row = consumer.getRoster()[0]?.message;
    return { key: row?.paidKey, record: row?.paidRecord };
  };
  return { conversations, settings, process, said, list };
}

void test("a paid agent on the host's own machine is marked from its process", async (t) => {
  const lane = await paidLane(t);
  assert.deepEqual(await lane.list(), { key: "work", record: undefined });
  Object.assign(lane.process, { pid: 30, argv: ["claude"] });
  assert.deepEqual(await lane.list(), { key: undefined, record: "unmatched" }, "the same conversation, pane and terminal, another process");
  await rm(join(lane.conversations, SESSION_ID));
  assert.deepEqual(await lane.list(), { key: undefined, record: undefined }, "a session that was never recorded");
});

void test("a paid record that cannot be read is said and carried, never read as no key", async (t) => {
  const lane = await paidLane(t);
  await writeFile(join(lane.conversations, SESSION_ID), "not a key name!");
  assert.deepEqual(await lane.list(), { key: undefined, record: "unreadable" });
  assert.equal(lane.said.filter((message) => message.includes("record could not be read")).length, 1);
});

void test("a machine with no paid conversation lists as before", async (t) => {
  const lane = await paidLane(t);
  await rm(lane.conversations, { recursive: true });
  assert.deepEqual(await lane.list(), { key: undefined, record: undefined });
  assert.deepEqual(lane.said, []);
});

void test("a saved switch on the listed agent reaches its row", async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), "cairn-switch-row-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  let listener: FeedEventListener | undefined;
  const daemon: DaemonFeedSource = { nodeId: "host-node", heartbeatIntervalMs: 2_000,
    subscribe: (next: FeedEventListener, lifecycle: FeedSourceLifecycle) => { listener = next; lifecycle.open(1); return () => undefined; } };
  const consumer = new FeedConsumer([daemon], { heartbeatSilenceMs: 60_000 });
  consumer.start();
  t.after(() => consumer.close());
  const saved = { id: "switch-1", permissionMode: "bypass", state: "waiting" } as const;
  listener?.({ event: "agent.list", agents: [{ ...AGENT, agent_switch: saved }] });
  assert.deepEqual(consumer.getRoster()[0]?.message.agentSwitch, saved);
});
