import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SlashCommandReader } from "../src/slash-commands.ts";
import { ActiveRunReader, activeRunDirectory } from "../src/active-runs.ts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import type { RawFeedEvent } from "@cairn/contract/fleet";

import {
  CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, serializeFrame,
  parseRawFeedEvent,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FleetConnector } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = {
  nodeId: "node-a",
  secret: "node-a-secret-value-here",
};

class CapturedFeedSource implements DaemonFeedSource {
  public readonly nodeId = CREDENTIAL.nodeId;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
        this.lifecycle = undefined;
      }
    };
  }

  public emit(event: Parameters<FeedEventListener>[0]): void {
    this.listener?.(event);
  }
}

function harness(slashCommands: SlashCommandReader, activeRuns?: ActiveRunReader) {
  const feedSource = new CapturedFeedSource();
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector",
    credential: CREDENTIAL,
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
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    slashCommands,
    ...(activeRuns === undefined ? {} : { activeRuns }),
  });
  connector.start();
  socket.open();
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
  return { connector, socket, feedSource };
}

const listing = (cwd: string): RawFeedEvent => ({ event: "agent.list", agents: [{ terminal_id: "terminal", agent_status: "working", pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd }] });

void test("project reader completion publishes without another daemon event and releases its listener on stop", async () => {
  let listener: ((event: RawFeedEvent) => void) | undefined;
  let applyCalls = 0;
  const reader = {
    current: () => undefined,
    apply: (event: RawFeedEvent) => { applyCalls += 1; return event; },
    stop: () => undefined,
    subscribe: (next: (event: RawFeedEvent) => void) => {
      listener = next;
      return () => { listener = undefined; };
    },
  } as unknown as SlashCommandReader;
  const { connector, socket, feedSource } = harness(reader);
  try {
    const initial = listing("/project");
    feedSource.emit(initial);
    assert.ok(listener, "connector must subscribe to project read completion");
    const completed: RawFeedEvent = { ...initial, event: "agent.list", agents: initial.event === "agent.list" ? initial.agents.map((agent) => ({ ...agent, slash_commands: [{ name: "/deploy", description: "Deploy" }] })) : [] };
    listener(completed);
    const frames = socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
    assert.equal(frames.length, 2);
    assert.deepEqual(parseRawFeedEvent(frames[0]?.event), { ...initial, fresh: true });
    assert.deepEqual(frames[1]?.event, { ...completed, fresh: false });
    assert.equal(applyCalls, 1);
  } finally { await connector.stop(); }
  assert.equal(listener, undefined);
});

void test("real project scan publishes completion and clean removal without another agent.list", async () => {
  const root = await mkdtemp(join(tmpdir(), "slash-publish-"));
  const cwd = join(root, "project");
  const commands = join(cwd, ".claude", "commands");
  await mkdir(commands, { recursive: true });
  await writeFile(join(commands, "deploy.md"), "---\ndescription: Deploy\n---\n");
  const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: join(root, "claude"), codexHome: join(root, "codex"), onDiagnostic: () => undefined });
  const { connector, socket, feedSource } = harness(reader);
  try {
    feedSource.emit(listing(cwd));
    await reader.refresh();
    let frames = socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
    const populated = parseRawFeedEvent(frames.at(-1)?.event);
    assert.equal(populated?.event, "agent.list");
    assert.deepEqual(populated?.event === "agent.list" ? populated.agents[0]?.slash_commands : undefined, [{ name: "/deploy", description: "Deploy" }]);
    await rm(commands, { recursive: true });
    await reader.refresh();
    frames = socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
    const cleared = frames.at(-1)?.event;
    assert.deepEqual(cleared, { ...listing(cwd), fresh: false });
    assert.ok(frames.length >= 3);
  } finally {
    await connector.stop();
    await rm(root, { recursive: true, force: true });
  }
});

void test("a project entry whose link starts escaping leaves the feed without another agent.list", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slash-publish-refused-")));
  const cwd = join(root, "project");
  const commands = join(cwd, ".claude", "commands");
  await mkdir(join(cwd, "shared"), { recursive: true });
  await mkdir(join(root, "outside"));
  await mkdir(commands, { recursive: true });
  await writeFile(join(cwd, "shared", "deploy.md"), "---\ndescription: Deploy\n---\n");
  await writeFile(join(root, "outside", "deploy.md"), "---\ndescription: Deploy\n---\n");
  await linkDirectory(join(cwd, "shared"), join(commands, "team"));
  const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: join(root, "claude"), codexHome: join(root, "codex"), onDiagnostic: () => undefined });
  const { connector, socket, feedSource } = harness(reader);
  const lastFeed = () => socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed").at(-1)?.event;
  try {
    feedSource.emit(listing(cwd));
    await reader.refresh();
    const populated = parseRawFeedEvent(lastFeed());
    assert.deepEqual(populated?.event === "agent.list" ? populated.agents[0]?.slash_commands : undefined, [{ name: "/team:deploy", description: "Deploy" }]);
    await rm(join(commands, "team"));
    await linkDirectory(join(root, "outside"), join(commands, "team"));
    await reader.refresh();
    assert.deepEqual(lastFeed(), { ...listing(cwd), fresh: false });
  } finally {
    await connector.stop();
    await rm(root, { recursive: true, force: true });
  }
});

void test("slash-command refresh keeps the active-run stamp", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "slash-publish-active-run-"));
  context.after(async () => { await rm(home, { recursive: true, force: true }); });
  const directory = activeRunDirectory({}, home);
  await mkdir(directory, { recursive: true });
  const startedAt = "2026-12-17T12:10:04.512Z";
  const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");
  await writeFile(join(directory, `${hex("default")}-${hex("pane")}.json`), JSON.stringify({
    pid: 41236, runId: "3f9a0c1d2e4b5a67", session: "default", pane: "pane", label: "web tests", ceilingMs: 5_400_000, startedAt, logPath: "web-tests.log",
  }));
  const activeRuns = new ActiveRunReader({
    directory, session: "default", onDiagnostic: () => undefined, isAlive: (pid) => pid === 41236, now: () => Date.parse(startedAt) + 60_000,
  });
  let listener: ((event: RawFeedEvent) => void) | undefined;
  let saved: RawFeedEvent | undefined;
  const slashCommands = {
    current: () => undefined,
    apply: (event: RawFeedEvent) => { saved = event; return event; },
    stop: () => undefined,
    subscribe: (next: (event: RawFeedEvent) => void) => {
      listener = next;
      return () => { listener = undefined; };
    },
  } as unknown as SlashCommandReader;
  const { connector, socket, feedSource } = harness(slashCommands, activeRuns);
  try {
    feedSource.emit(listing("/project"));
    assert.ok(listener !== undefined && saved?.event === "agent.list");
    listener({ ...saved, agents: saved.agents.map((agent) => ({ ...agent, slash_commands: [{ name: "/deploy", description: "Deploy" }] })) });
    const republished = parseRawFeedEvent(socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed").at(-1)?.event);
    assert.equal(republished?.event, "agent.list");
    const pane = republished?.event === "agent.list" ? republished.agents[0] : undefined;
    assert.deepEqual(pane?.slash_commands, [{ name: "/deploy", description: "Deploy" }]);
    assert.deepEqual(pane?.active_run, { label: "web tests", started_at: startedAt });
  } finally { await connector.stop(); }
});
