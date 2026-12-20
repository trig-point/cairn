import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, serializeFrame,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "@cairn/contract/fleet";
import { recordAgentIdentity, resolveAgentIdentitiesPath } from "../src/agent-identities.ts";
import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import { DispatchRosterReader, mergeDispatchRoster, parseDispatchRoster } from "../src/dispatch-roster.ts";
import { FleetConnector } from "../src/index.ts";
import { readWritableDispatchRoster, setDispatchRosterParent } from "../src/roster-mutation.ts";
import { CodexAppServer } from "../src/transcript/codex/app-server.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const NODE = "node-a";
const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const LANE_ID = "22222222-2222-4222-8222-222222222222";
const PARENT_SESSION = "0c0ffee0-0000-4000-8000-000000000001";

function snapshot(fields: Partial<RawAgentSnapshot> & Pick<RawAgentSnapshot, "terminal_id" | "pane_id">): RawAgentSnapshot {
  return { agent_status: "idle", workspace_id: "w1", ...fields };
}

function listOf(...agents: RawAgentSnapshot[]): RawFeedEvent {
  return { event: "agent.list", agents };
}

function agentAt(event: RawFeedEvent, index: number): RawAgentSnapshot {
  assert.equal(event.event, "agent.list");
  const agent = event.agents[index];
  assert.ok(agent !== undefined);
  return agent;
}

const laneRoster = parseDispatchRoster(JSON.stringify({
  version: 2,
  agents: {
    lane: { parentName: "claude-cairn-orch", pane: "w1:p2", cairnAgentId: LANE_ID, parentAgentId: PARENT_ID },
  },
}));

void test("a lane's parent resolves by its bound Cairn agent ID after the parent is renamed", () => {
  const merged = mergeDispatchRoster(listOf(
    snapshot({
      terminal_id: "parent-terminal",
      pane_id: "w1:p1",
      name: "renamed-orch",
      cairn_agent_id: PARENT_ID,
      cairn_agent_id_status: "bound",
    }),
    snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" }),
  ), laneRoster, NODE);
  const lane = agentAt(merged, 1);
  assert.equal(lane.parent_agent_id, "parent-terminal");
  assert.equal(lane.parent_name, "renamed-orch");
});

void test("a parent ID nobody is bound to falls back to the parent's name", () => {
  const diagnostics: string[] = [];
  const merged = mergeDispatchRoster(listOf(
    snapshot({ terminal_id: "parent-terminal", pane_id: "w1:p1", name: "claude-cairn-orch", cairn_agent_id: null, cairn_agent_id_status: "unproven" }),
    snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" }),
  ), laneRoster, NODE, (message) => diagnostics.push(message));
  assert.equal(agentAt(merged, 1).parent_agent_id, "parent-terminal");
  assert.equal(agentAt(merged, 1).parent_name, "claude-cairn-orch");

  const renamedAndUnbound = mergeDispatchRoster(listOf(
    snapshot({ terminal_id: "parent-terminal", pane_id: "w1:p1", name: "renamed-orch" }),
    snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" }),
  ), laneRoster, NODE, (message) => diagnostics.push(message));
  assert.equal(agentAt(renamedAndUnbound, 1).parent_agent_id, PARENT_ID);
  assert.equal(agentAt(renamedAndUnbound, 1).parent_name, undefined);
  assert.ok(diagnostics.some((message) => /claude-cairn-orch.*not live/u.test(message)));
});

void test("a parent on another node never resolves by an ID bound here", () => {
  const entries = parseDispatchRoster(JSON.stringify({
    version: 2,
    agents: { lane: { parentName: "claude-cairn-orch", parentNode: "node-b", parentAgentId: PARENT_ID } },
  }));
  const merged = mergeDispatchRoster(listOf(
    snapshot({ terminal_id: "parent-terminal", pane_id: "w1:p1", name: "renamed-orch", cairn_agent_id: PARENT_ID, cairn_agent_id_status: "bound" }),
    snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" }),
  ), entries, NODE);
  assert.equal(agentAt(merged, 1).parent_agent_id, "name:claude-cairn-orch");
  assert.equal(agentAt(merged, 1).parent_node, "node-b");
});

void test("the writer records both IDs, keeps them through another agent's write, and keeps the lane's own ID on a same-pane regroup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cai2035-roster-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  try {
    await setDispatchRosterParent({ rosterPath }, {
      agentName: "lane", parentName: "orch", pane: "w1:p2", cairnAgentId: LANE_ID, parentAgentId: PARENT_ID,
    });
    await setDispatchRosterParent({ rosterPath }, { agentName: "other", parentName: "orch" });
    assert.deepEqual((await readWritableDispatchRoster(rosterPath)).agents.lane, {
      parentName: "orch", pane: "w1:p2", cairnAgentId: LANE_ID, parentAgentId: PARENT_ID,
    });

    await setDispatchRosterParent({ rosterPath }, { agentName: "lane", parentName: "second-orch", pane: "w1:p2" });
    assert.deepEqual((await readWritableDispatchRoster(rosterPath)).agents.lane, {
      parentName: "second-orch", pane: "w1:p2", cairnAgentId: LANE_ID,
    });

    await setDispatchRosterParent({ rosterPath, isAgentLive: () => Promise.resolve(false) }, {
      agentName: "lane", parentName: "orch", pane: "w1:p9",
    });
    assert.deepEqual((await readWritableDispatchRoster(rosterPath)).agents.lane, { parentName: "orch", pane: "w1:p9" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("the writer refuses a roster whose stored ID is malformed rather than dropping it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cai2035-roster-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  try {
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: { lane: { parentName: "orch", parentAgentId: "x" } } }));
    await assert.rejects(
      setDispatchRosterParent({ rosterPath }, { agentName: "other", parentName: "orch" }),
      /dispatch roster version 2 entry "lane" is invalid/u,
    );
    assert.match(await readFile(rosterPath, "utf8"), /"parentAgentId":"x"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

class CapturedFeedSource implements DaemonFeedSource {
  public readonly nodeId = NODE;
  private listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener): FeedUnsubscribe {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }

  public emit(event: RawFeedEvent): void {
    this.listener?.(event);
  }
}

void test("the connector stamps identities before the roster merge, so a renamed parent keeps its lanes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cai2035-connector-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  const identitiesPath = resolveAgentIdentitiesPath(rosterPath);
  await writeFile(rosterPath, JSON.stringify({
    version: 2,
    agents: { lane: { parentName: "claude-cairn-orch", pane: "w1:p2", cairnAgentId: LANE_ID, parentAgentId: PARENT_ID } },
  }));
  const parentTuple = { agent: "claude", source: "herdr:claude", kind: "id", value: PARENT_SESSION };
  assert.deepEqual(await recordAgentIdentity(identitiesPath, {
    cairnAgentId: PARENT_ID, herdrSession: "default", agentKind: "claude", tuple: parentTuple,
  }, []), { kind: "recorded" });

  const feedSource = new CapturedFeedSource();
  const socket = fakeSocket();
  const rosterReader = new DispatchRosterReader({ path: rosterPath, nodeId: NODE });
  const agentIdentities = createAgentIdentities({
    path: identitiesPath,
    herdrSession: "default",
    // Never called: this test does not open or archive any Codex thread.
    startCodexThreadServer: () => new CodexAppServer({
      executablePath: join(directory, "no-such-codex"),
      codexHome: directory,
      codexHomeSource: "config",
      workingDirectory: directory,
      idleStopMilliseconds: 60_000,
      clientVersion: "test",
      timer: { setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) },
      onDiagnostic: () => undefined,
    }),
    startMuseSessionServer: () => { throw new Error("no muse serve in this test"); },
    timer: { setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) },
    onDiagnostic: () => undefined,
  });
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector",
    credential: { nodeId: NODE, secret: "node-a-secret-value-here" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource,
    dispatchRoster: rosterReader,
    agentIdentities,
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
  });
  try {
    rosterReader.start();
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE, fence: 0 }));
    feedSource.emit(listOf(
      snapshot({ terminal_id: "parent-terminal", pane_id: "w1:p1", name: "renamed-orch", agent: "claude", agent_session: parentTuple }),
      snapshot({ terminal_id: "lane-terminal", pane_id: "w1:p2", name: "lane" }),
    ));
    const feedFrame = socket.sent
      .map((frameText) => parseConnectorFrame(frameText))
      .find((frame) => frame.type === "connector.feed");
    assert.ok(feedFrame !== undefined && feedFrame.type === "connector.feed");
    const event = feedFrame.event as RawFeedEvent;
    assert.equal(agentAt(event, 0).cairn_agent_id, PARENT_ID);
    const lane = agentAt(event, 1);
    assert.equal(lane.parent_agent_id, "parent-terminal");
    assert.equal(lane.parent_name, "renamed-orch");
  } finally {
    await connector.stop();
    rosterReader.stop();
    await agentIdentities.hintWriter.idle();
    await rm(directory, { recursive: true, force: true });
  }
});
