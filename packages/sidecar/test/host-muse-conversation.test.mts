import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseHerdrAgentListResponse } from "@cairn/herdr-client";
import { AgentProcessReader, MuseSessions, resolveAgentIdentitiesPath } from "@cairn/connector";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
} from "@cairn/contract/fleet";
import { LocalMetadataFeedSource } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/index.ts";

const FIRST = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const SECOND = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";
const RECORD_ID = "0b8c0eff-e5eb-469c-b79e-c548e775ac3f";

class Scripted implements DaemonFeedSource {
  public readonly nodeId = "host-node";
  public readonly heartbeatIntervalMs = 10_000;
  public refreshes = 0;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;
  private rows: readonly RawAgentSnapshot[] = [];

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    lifecycle.open(1);
    return () => { this.listener = undefined; };
  }

  public refresh(): void {
    this.refreshes += 1;
    this.list(...this.rows);
  }

  public list(...agents: readonly RawAgentSnapshot[]): void {
    this.rows = agents;
    this.listener?.({ event: "agent.list", agents } satisfies RawFeedEvent);
  }

  public dropLink(): void {
    this.lifecycle?.closed("link lost");
    this.lifecycle?.open(2);
  }
}

function row(conversation?: string, agent = "muse"): RawAgentSnapshot {
  return {
    terminal_id: "term_muse", pane_id: "w1:p1", workspace_id: "w1", agent_status: "working", agent, name: "lane",
    ...(conversation === undefined ? {} : { agent_session: { agent: "muse", source: "herdr:muse", kind: "id" as const, value: conversation } }),
  };
}

async function world(context: TestContext, options: Readonly<{ museRead?: boolean; records?: boolean; bypassProcess?: AgentProcessReader }> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-host-muse-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  const identities = { path: resolveAgentIdentitiesPath(rosterPath), herdrSession: "default" };
  if (options.records === true) {
    await writeFile(identities.path, JSON.stringify({ version: 1, records: { [RECORD_ID]: {
      herdrSession: "default", agentKind: "muse", launchPaneId: "w1:p1", launchTerminalId: "term_muse",
      tuple: { agent: "muse", source: "herdr:muse", kind: "id", value: FIRST },
      ...(options.bypassProcess === undefined ? {} : { permissionMode: "bypass", launchProcess: { pid: 4242, startedAtMs: 1_000 } }),
    } } }));
  }
  const herdr = new Scripted();
  const connector = new Scripted();
  const source = new LocalMetadataFeedSource({ source: herdr, connectorFeed: connector, identities,
    museRead: options.museRead ?? true, museProcesses: options.bypassProcess, diagnostics: () => undefined });
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const kinds: string[] = [];
  consumer.subscribe(({ message }) => { kinds.push(message.type); });
  context.after(async () => {
    consumer.close();
    await rm(directory, { recursive: true, force: true });
  });
  herdr.list(row());
  const served = () => consumer.getRoster()[0]?.message;
  return { herdr, connector, kinds, served };
}

void test("a host Muse row gains the connector's conversation and the next one, and no agent leaves", async (context) => {
  const { herdr, connector, kinds, served } = await world(context);
  assert.equal(served()?.sessionId, null, "before the connector has said anything");
  connector.list(row(FIRST));
  assert.equal(served()?.sessionId, FIRST);
  assert.equal(kinds.includes("agent.gone"), false);
  connector.list(row(FIRST));
  assert.equal(herdr.refreshes, 1, "the same list again changes nothing");
  connector.list(row(SECOND));
  assert.equal(served()?.sessionId, SECOND);
  assert.equal(herdr.refreshes, 2);
});

void test("an omitted session keeps a carried conversation until its terminal leaves the connector list", async (context) => {
  const { herdr, connector, served } = await world(context);
  connector.list(row(FIRST));
  connector.dropLink();
  connector.list(row());
  herdr.list(row());
  assert.equal(served()?.sessionId, FIRST, "a restarted connector's bare list is no news");
  assert.equal(herdr.refreshes, 1);
  connector.list(row(FIRST));
  connector.list(row());
  assert.equal(served()?.sessionId, FIRST, "an omitted session is still unread");
  connector.list();
  assert.equal(served()?.sessionId, null, "the connector no longer lists the Muse terminal");
});

void test("explicit no-session and a Herdr reconnect discard the host Muse conversation", async (context) => {
  const { herdr, connector, served } = await world(context);
  connector.list(row(FIRST));
  connector.dropLink();
  const restarted = new MuseSessions(() => true, undefined, "win32");
  const parsed = parseHerdrAgentListResponse({ result: { type: "agent_list", agents: [row()] } });
  assert.equal(parsed[0]?.agent_session, null);
  const send = () => {
    const event = restarted.shown({ event: "agent.list", agents: parsed });
    assert.equal(event.event, "agent.list");
    connector.list(...event.agents);
  };
  send();
  assert.equal(served()?.sessionId, FIRST, "the first parsed list from a restarted connector has no proof");
  restarted.reportWindows({ terminalId: row().terminal_id, pid: process.pid, startedAtMs: 1_000 }, { kind: "none", startedAtMs: 1_000 }, performance.now());
  send();
  assert.equal(served()?.sessionId, null);
  connector.list(row(SECOND));
  herdr.dropLink();
  herdr.list(row());
  assert.equal(served()?.sessionId, null);
});

void test("a Windows Muse process exit clears the host conversation", async context => {
  const { connector, served } = await world(context);
  let alive = true;
  const muse = new MuseSessions(() => alive, undefined, "win32");
  const raw = row();
  muse.reportWindows({ terminalId: raw.terminal_id, pid: process.pid, startedAtMs: 1_000 }, { kind: "bound", conversation: FIRST, startedAtMs: 1_000 }, performance.now());
  const send = () => {
    const event = muse.shown({ event: "agent.list", agents: [raw] });
    assert.equal(event.event, "agent.list");
    connector.list(...event.agents);
  };
  send();
  assert.equal(served()?.sessionId, FIRST);
  alive = false;
  send();
  assert.equal(served()?.sessionId, null);
  alive = true;
  send();
  assert.equal(served()?.sessionId, null, "a reused PID cannot restore the old conversation");
});

void test("a restarted macOS connector preserves a parsed Muse row until it proves the process left", async context => {
  const { connector, served } = await world(context);
  const parsed = parseHerdrAgentListResponse({ result: { type: "agent_list", agents: [row()] } });
  assert.equal(parsed[0]?.agent_session, null);
  const publish = (muse: MuseSessions) => {
    const event = muse.shown({ event: "agent.list", agents: parsed });
    assert.equal(event.event, "agent.list");
    connector.list(...event.agents);
  };
  let alive = true;
  const dataHome = await mkdtemp(join(tmpdir(), "cairn-muse-registry-"));
  context.after(async () => await rm(dataHome, { recursive: true, force: true }));
  const restarted = new MuseSessions(() => alive, dataHome, "darwin");
  connector.list(row(FIRST));
  connector.dropLink();
  publish(restarted);
  assert.equal(served()?.sessionId, FIRST);
  const { terminal_id: terminalId, pane_id: paneId } = row();
  restarted.front(paneId, terminalId, process.pid, 1_000);
  restarted.report(paneId, FIRST);
  publish(restarted);
  const agent = restarted.answer("agent.get", { agent: parsed[0] }).agent;
  assert.equal(agent.agent_session, undefined, "an unavailable registry withdraws the action answer");
  assert.equal(served()?.sessionId, FIRST);
  restarted.front(paneId, terminalId, undefined, undefined);
  publish(restarted);
  assert.equal(served()?.sessionId, null);
  restarted.front(paneId, terminalId, process.pid, 2_000);
  restarted.report(paneId, SECOND);
  publish(restarted);
  assert.equal(served()?.sessionId, SECOND);
  alive = false;
  publish(restarted);
  assert.equal(served()?.sessionId, null);
});

void test("a terminal the host's own list shows without a Muse loses the conversation", async (context) => {
  const { herdr, connector, served } = await world(context);
  connector.list(row(FIRST));
  herdr.list(row(undefined, "codex"));
  assert.equal(served()?.sessionId, null);
  herdr.list(row());
  assert.equal(served()?.sessionId, null, "a new Muse there starts bare");
});

void test("a Muse record binds the host's row where Muse conversations are read, and only there", async (context) => {
  const mac = await world(context, { records: true });
  mac.connector.list(row(FIRST));
  assert.equal(mac.served()?.cairnAgentId, RECORD_ID);
  const elsewhere = await world(context, { records: true, museRead: false });
  elsewhere.connector.list(row(FIRST));
  assert.equal(elsewhere.served()?.cairnAgentId ?? null, null);
});

void test("a host Muse bypass row loses its mark once another process is read on its launch terminal", async (context) => {
  const panes: string[] = [];
  const bypassProcess = new AgentProcessReader({
    readProcessInfo: (paneId) => {
      panes.push(paneId);
      return Promise.resolve({ foreground_process_group_id: 5151, foreground_processes: [{ pid: 5151, argv: ["muse"] }] });
    },
    readStartedAtMs: () => Promise.resolve(2_000),
  });
  const { herdr, served } = await world(context, { records: true, bypassProcess });
  assert.equal(served()?.permissionMode, "bypass", "before any reading the launch stands");
  await new Promise<void>((resolve) => setImmediate(resolve));
  herdr.list(row());
  assert.equal(served()?.permissionMode, undefined);
  const reads = panes.length;
  herdr.list(row(undefined, "claude"));
  assert.equal(panes.length, reads, "only a Muse row is read");
});
