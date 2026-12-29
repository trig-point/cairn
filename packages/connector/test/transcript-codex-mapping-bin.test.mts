import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createUnixServer, type Server as UnixServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, serializeFrame } from "@cairn/contract/fleet";
import { unlistedHostState } from "@cairn/contract/host-state-list";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

import { buildConnector } from "../src/bin.ts";
import type { TranscriptReader } from "../src/transcript/registry.ts";
import { FAKE_THREAD_ID, fakeAppServerWorld, standardReply } from "./support/fake-app-server.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { waitUntil } from "./support/settle.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const LOOPBACK_HOST = "127.0.0.1";
const THREAD_ID = "00000000-0000-4000-8000-000000000003";
const CLAUDE_SESSION_ID = "00000000-0000-4000-8000-000000000004";
const KEYS_SESSION_ID = "00000000-0000-4000-8000-000000000005";
const [MACHINE_SECRET, GATEWAY_KEY] = ["transcript-limits-secret-16", "made-up.gateway.key.value"];
const KEYS_TEXT = `${MACHINE_SECRET} and ${GATEWAY_KEY}`;
// Both below the defaults (32768 and 131072), so a connector that ignores them reads differently.
const CONFIGURED_CLIP_BYTES = 16_384;
const CONFIGURED_FRAME_BYTES = 40_000;
const OUTPUT_BYTES = 20_000;

type Frame = Readonly<Record<string, unknown>>;

/** Runs every step even when one throws, so a refused close cannot leave listeners open or the fixture behind. */
async function tearDown(steps: ReadonlyArray<() => void | Promise<void>>, testFailure: unknown): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(testFailure === undefined ? failures : [testFailure, ...failures], "fixture teardown failed");
}

function daemonServer(): Readonly<{ server: UnixServer; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createUnixServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffered = "";
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        if (line.length === 0) {
          continue;
        }
        const request = JSON.parse(line) as { id: string; method: string };
        const result = {
          "agent.list": { type: "agent_list", agents: [] },
          "pane.list": { type: "pane_list", panes: [] },
          "events.subscribe": { type: "subscription_started" },
          ping: { type: "pong", protocol: 22 },
        }[request.method];
        if (result !== undefined) {
          socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
        }
      }
    });
  });
  return { server, sockets };
}

function rawText(rawData: RawData): string {
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }
  return rawData instanceof ArrayBuffer ? Buffer.from(rawData).toString("utf8") : rawData.toString("utf8");
}

function commandEntry(index: number): Readonly<Record<string, unknown>> {
  return {
    turnId: "00000000-0000-4000-8000-0000000000f1",
    item: {
      type: "commandExecution",
      id: `call_${String(index)}`,
      command: "seq 1 5000",
      commandActions: [{ type: "unknown", command: "seq 1 5000" }],
      status: "completed",
      aggregatedOutput: "y".repeat(OUTPUT_BYTES),
      exitCode: 0,
    },
    startedAtMs: 1_790_737_630_877 + index,
    completedAtMs: 1_790_737_636_761 + index,
  };
}

/** A Claude Code session of four assistant replies, each longer than the configured clip. */
async function writeClaudeSession(claudeHome: string): Promise<void> {
  const projectDirectory = join(claudeHome, "projects", "transcript-limits");
  await mkdir(projectDirectory, { recursive: true });
  const records = [0, 1, 2, 3].map((index) => ({
    type: "assistant",
    uuid: `00000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
    parentUuid: index === 0 ? null : `00000000-0000-4000-8000-0000000001${String(index - 1).padStart(2, "0")}`,
    isSidechain: false,
    sessionId: CLAUDE_SESSION_ID,
    timestamp: "2026-09-30T03:20:55.127Z",
    message: { id: `msg_limits_${String(index)}`, role: "assistant", content: [{ type: "text", text: "y".repeat(OUTPUT_BYTES) }] },
  }));
  await writeFile(join(projectDirectory, `${CLAUDE_SESSION_ID}.jsonl`), records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
}

/** A Claude and a Gemini session whose one reply holds the machine's credential and its gateway key, and the key's file. */
async function writeSessionsWithKeys(fixtureRoot: string): Promise<void> {
  const claudeProject = join(fixtureRoot, "claude", "projects", "keys");
  const geminiLogs = join(fixtureRoot, "gemini", "brain", KEYS_SESSION_ID, ".system_generated", "logs");
  await mkdir(claudeProject, { recursive: true });
  await mkdir(geminiLogs, { recursive: true });
  await writeFile(join(fixtureRoot, "client-key"), GATEWAY_KEY, { mode: 0o600 });
  await writeFile(join(claudeProject, `${KEYS_SESSION_ID}.jsonl`), `${JSON.stringify({ type: "assistant", uuid: "a", message: { id: "m", content: [{ type: "text", text: KEYS_TEXT }] } })}\n`);
  await writeFile(join(geminiLogs, "transcript_full.jsonl"), `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", content: KEYS_TEXT })}\n`);
}

function configInput(uplinkPort: number, credentialPath: string, stateRoot: string, fixtureRoot: string): CairnConfigInput {
  return {
    sidecar: { bindHost: "127.0.0.1", port: 0, helloTimeoutMilliseconds: 2_000, allowedOrigins: ["https://127.0.0.1"], authToken: null },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: "unix:///daemon-socket", nodeId: "node-1" },
    lease: { ttlMilliseconds: 30_000 },
    attach: { maxQueueBytes: 262_144, stalledSendTimeoutMilliseconds: 15_000, maxFrameRingBytes: 524_288, rebaselineTimeoutMilliseconds: 5_000 },
    input: { daemonCallDeadlineMilliseconds: 2_000, maxReplyFrameBytes: 1_048_576, deliveryTimeoutMilliseconds: 30_000, pollIntervalMilliseconds: 250, observationLines: 40 },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 15_000, heartbeatIntervalMilliseconds: 5_000 },
    fleet: { dispatchRosterPath: join(fixtureRoot, "dispatch-roster.json") },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
    connector: {
      paths: { stateRoot },
      uplink: {
        url: `ws://127.0.0.1:${String(uplinkPort)}/connector`,
        bindHost: "127.0.0.1",
        port: uplinkPort,
        credentialPath,
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 50,
        reconnectMaxDelayMilliseconds: 50,
      },
      daemon: {
        clientSocketUrl: "unix:///daemon-client-socket",
        protocolVersion: 22,
        forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 8,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 5_000,
      },
      modelGateway: { mode: "client", relayUrl: "ws://127.0.0.1:18454", clientKeyPath: join(fixtureRoot, "client-key"), codex: { port: 18_455 } },
      transcript: { claudeHome: join(fixtureRoot, "claude"), geminiHome: join(fixtureRoot, "gemini"), inlineClipBytes: CONFIGURED_CLIP_BYTES, replyFrameBytes: CONFIGURED_FRAME_BYTES },
    },
  };
}

void test("a connector built from config serves transcript.read at the configured clip and frame limits, not the defaults", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "cairn-transcript-limits-"));
  const apiSocket = socketFixtureAddress(process.platform);
  const credentialPath = join(fixtureRoot, "machine.json");
  const nodeId = "transcript-limits-node";
  const daemon = daemonServer();
  let uplink: WebSocketServer | undefined;
  const frames: Frame[] = [];
  let control: WebSocket | undefined;
  const itemsReply = (data: readonly unknown[]) => standardReply({ "thread/items/list": (id) => JSON.stringify({ id, result: { data, nextCursor: null } }) });
  const [commands, keys] = [itemsReply([0, 1, 2, 3].map(commandEntry)), itemsReply([{ item: { type: "agentMessage", id: "reply", text: KEYS_TEXT } }])];
  const world = fakeAppServerWorld((request) => (JSON.stringify(request).includes(KEYS_SESSION_ID) ? keys : commands)(request));
  let connector: Awaited<ReturnType<typeof buildConnector>> | undefined;
  let testFailure: unknown;
  try {
    await writeFile(credentialPath, JSON.stringify({ nodeId, secret: MACHINE_SECRET }), "utf8");
    await writeClaudeSession(join(fixtureRoot, "claude"));
    await writeSessionsWithKeys(fixtureRoot);
    await new Promise<void>((resolve, reject) => {
      daemon.server.once("error", reject);
      daemon.server.listen(apiSocket.socketPath, resolve);
    });
    // Created only now, so its listening event cannot fire before the wait below is attached.
    uplink = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
    const listening = new Promise<void>((resolve) => uplink?.once("listening", resolve));
    uplink.on("connection", (socket) => {
      control = socket;
      socket.on("message", (message) => {
        const frame = JSON.parse(rawText(message)) as Frame;
        frames.push(frame);
        if (frame.type === "connector.hello") {
          socket.send(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId, fence: 0 }));
        }
      });
    });
    await listening;
    const address = uplink.address();
    assert.ok(address !== null && typeof address !== "string");
    const parsed = configSchema.parse(configInput(address.port, credentialPath, join(fixtureRoot, "state"), fixtureRoot));
    assert.ok(parsed.connector);
    connector = await buildConnector(
      { ...parsed, daemon: { ...parsed.daemon, stateFeedUrl: apiSocket.socketUrl, nodeId } },
      () => undefined,
      () => Promise.resolve({ kind: "failed", reason: "no codex catalog in this test" }),
      undefined,
      world.server,
    );
    const { readers } = (connector as unknown as { options: { transcript: { readers: Record<string, TranscriptReader> } } }).options.transcript;
    await context.test("the readers of a connector built from config mask its own credential and its gateway key", async () => {
      for (const vendor of ["claude", "codex", "gemini"]) {
        const page = await readers[vendor]?.read({ sessionId: KEYS_SESSION_ID, direction: "before", limit: 5, signal: context.signal });
        assert.deepEqual(page?.entries.map(({ item }) => item.kind === "agent" && item.text), ["‹redacted› and ‹redacted›"], vendor);
      }
    });
    connector.start();
    assert.ok(await waitUntil(() => frames.some((frame) => frame.type === "connector.feed.status"), CONNECTOR_TEST_HANG_CEILING_MS), "the connector reached its feed");
    const hello = frames.find((frame) => frame.type === "connector.hello");
    assert.ok(JSON.stringify(hello).includes("transcript.read"), "the hello advertises transcript.read");
    control?.send(serializeFrame({ type: "connector.fence", nodeId, fence: 1 }));
    assert.ok(await waitUntil(() => frames.some((frame) => frame.type === "connector.fence.ack"), CONNECTOR_TEST_HANG_CEILING_MS));
    // Clip and frame limits must not depend on how long the readers take.
    context.mock.method(performance, "now", () => 0);
    context.mock.timers.enable({ apis: ["setTimeout"] });
    control?.send(serializeFrame({
      type: "connector.action.request",
      requestId: "transcript-limits-read",
      nodeId,
      budgetMs: 1_000,
      fence: 1,
      daemonGeneration: 1,
      action: "transcript.read",
      payload: { sessionId: THREAD_ID, vendor: "codex", direction: "after", limit: 50 },
    }));
    while (!frames.some((frame) => frame.requestId === "transcript-limits-read")) await nextTurn(undefined, { signal: context.signal });
    const reply = frames.find((frame) => frame.requestId === "transcript-limits-read") as {
      outcome: string;
      result?: { items: Array<{ clip: { clipped: boolean; shownBytes?: number; totalBytes?: number } }>; reachedEnd: boolean };
    };
    assert.equal(reply.outcome, "ok", JSON.stringify(reply).slice(0, 300));
    const items = reply.result?.items ?? [];
    assert.ok(items.length > 0);
    for (const item of items) {
      assert.deepEqual(item.clip, { clipped: true, shownBytes: CONFIGURED_CLIP_BYTES, totalBytes: OUTPUT_BYTES });
    }
    assert.ok(items.length < 4, `four clipped items fit the default frame but not ${String(CONFIGURED_FRAME_BYTES)} bytes`);
    assert.equal(reply.result?.reachedEnd, false);

    control?.send(serializeFrame({
      type: "connector.action.request",
      requestId: "transcript-limits-read-claude",
      nodeId,
      budgetMs: 1_000,
      fence: 1,
      daemonGeneration: 1,
      action: "transcript.read",
      payload: { sessionId: CLAUDE_SESSION_ID, vendor: "claude", direction: "after", limit: 50 },
    }));
    while (!frames.some((frame) => frame.requestId === "transcript-limits-read-claude")) await nextTurn(undefined, { signal: context.signal });
    const claudeReply = frames.find((frame) => frame.requestId === "transcript-limits-read-claude") as typeof reply;
    assert.equal(claudeReply.outcome, "ok", JSON.stringify(claudeReply).slice(0, 300));
    const claudeItems = claudeReply.result?.items ?? [];
    assert.ok(claudeItems.length > 0 && claudeItems.length < 4, `the Claude reader fits ${String(CONFIGURED_FRAME_BYTES)} bytes, not the default frame`);
    for (const item of claudeItems) {
      assert.deepEqual(item.clip, { clipped: true, shownBytes: CONFIGURED_CLIP_BYTES, totalBytes: OUTPUT_BYTES });
    }
  } catch (error: unknown) {
    testFailure = error;
    throw error;
  } finally {
    context.mock.timers.reset();
    context.mock.restoreAll();
    await tearDown([
      () => connector?.stop(),
      () => { world.server.stop(); },
      async () => {
        const server = uplink;
        if (server === undefined) return;
        for (const socket of server.clients) {
          socket.terminate();
        }
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
      async () => {
        for (const socket of daemon.sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
      },
      () => {
        assert.deepEqual(unlistedHostState({ connector: join(fixtureRoot, "state") }), [], "add these to packages/contract/src/host-state-list.ts");
      },
      () => rm(fixtureRoot, { force: true, recursive: true }),
    ], testFailure);
  }
});

void test("a Codex conversation arrives even when the app server never answers thread/read", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "cairn-transcript-no-thread-read-"));
  const credentialPath = join(fixtureRoot, "machine.json");
  const codexHome = join(fixtureRoot, "codex");
  const projectDir = join(fixtureRoot, "project");
  const controller = new AbortController();
  let threadReadCalls = 0;
  const world = fakeAppServerWorld(standardReply({
    "thread/read": () => {
      threadReadCalls += 1;
      queueMicrotask(() => controller.abort());
      return undefined;
    },
    "thread/items/list": (id) => JSON.stringify({
      id,
      result: {
        data: [{ turnId: "turn-1", item: { type: "userMessage", id: "msg-1", content: [{ type: "text", text: "$past-skill" }] } }],
        nextCursor: null,
      },
    }),
  }));
  let connector: Awaited<ReturnType<typeof buildConnector>> | undefined;
  let testFailure: unknown;
  try {
    await writeFile(credentialPath, JSON.stringify({ nodeId: "no-thread-read-node", secret: MACHINE_SECRET }), "utf8");
    const startedAt = new Date(Number.parseInt(FAKE_THREAD_ID.replace("-", "").slice(0, 12), 16));
    const dayFolder = join(codexHome, "sessions", String(startedAt.getFullYear()),
      String(startedAt.getMonth() + 1).padStart(2, "0"), String(startedAt.getDate()).padStart(2, "0"));
    await mkdir(dayFolder, { recursive: true });
    await writeFile(join(dayFolder, `rollout-2026-10-01-${FAKE_THREAD_ID}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { cwd: projectDir } })}\n`, "utf8");
    await mkdir(join(projectDir, ".agents", "skills", "past-skill"), { recursive: true });
    await writeFile(join(projectDir, ".agents", "skills", "past-skill", "SKILL.md"), "---\nname: past-skill\ndescription: Past\n---\n", "utf8");
    const base = configInput(1, credentialPath, join(fixtureRoot, "state"), fixtureRoot);
    const parsed = configSchema.parse({ ...base, connector: { ...base.connector, transcript: { ...base.connector?.transcript, codexHome } } });
    connector = await buildConnector(
      parsed,
      () => undefined,
      () => Promise.resolve({ kind: "failed", reason: "no codex catalog in this test" }),
      undefined,
      world.server,
    );
    const { readers } = (connector as unknown as { options: { transcript: { readers: Record<string, TranscriptReader> } } }).options.transcript;
    const page = await readers.codex?.read({ sessionId: FAKE_THREAD_ID, direction: "before", limit: 5, signal: controller.signal });
    assert.equal(threadReadCalls, 0);
    assert.deepEqual(page?.entries.map(({ item }) => item.kind === "you" ? item.text : null), ["/past-skill"]);
  } catch (error: unknown) {
    testFailure = error;
    throw error;
  } finally {
    await tearDown([
      () => connector?.stop(),
      () => { world.server.stop(); },
      () => rm(fixtureRoot, { force: true, recursive: true }),
    ], testFailure);
  }
});
