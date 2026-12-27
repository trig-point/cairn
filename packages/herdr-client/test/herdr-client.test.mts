import assert from "node:assert/strict";
import  { createServer, type Server } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import type { FeedSourceLifecycle, RawFeedEvent } from "@cairn/contract/fleet";
import {
  HerdrSocketFeedSource,
  decodeUnixSocketPath,
  parseHerdrAgentAndPaneListResponses,
  parseHerdrAgentListResponse,
  parseHerdrFeedEvent,
} from "../src/index.ts";
import { EventStreamReceiver } from "../src/event-stream-receiver.ts";
import { parseHerdrListedPanes } from "../src/events.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const AGENT_LIST_METHOD = "agent.list";
const PANE_LIST_METHOD = "pane.list";
const EVENT_SUBSCRIBE_METHOD = "events.subscribe";
const COMMAND_WAIT_TIMEOUT_MS = 5_000;
const CONDITION_WAIT_TIMEOUT_MS = 5_000;
const EVENT_STREAM_ASSERTION_TIMEOUT_MS = 1_000;

type HerdrCommand = Readonly<{
  id: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
  respond(value: unknown): void;
  write(data: string | Buffer): void;
  closed(): boolean;
}>;

type FakeHerdrSocketServerOptions = Readonly<{
  holdCommandProcessingAfterConnectionNumber?: number;
}>;

class FakeHerdrSocketServer {
  private readonly server: Server;
  private readonly commands: HerdrCommand[] = [];
  private readonly commandWaiters: Array<() => void> = [];
  private readonly sockets = new Set<import("node:net").Socket>();

  public constructor(
    socketPath: string,
    options: FakeHerdrSocketServerOptions = {},
  ) {
    let connectionNumber = 0;
    this.server = createServer((socket) => {
      connectionNumber += 1;
      const shouldHoldCommandProcessing = options.holdCommandProcessingAfterConnectionNumber !== undefined
        && connectionNumber > options.holdCommandProcessingAfterConnectionNumber;
      this.sockets.add(socket);
      let isClosed = false;
      socket.on("error", () => undefined);
      socket.once("close", () => {
        isClosed = true;
        this.sockets.delete(socket);
      });
      socket.setEncoding("utf8");
      let requestBuffer = "";
      socket.on("data", (chunk: string) => {
        if (shouldHoldCommandProcessing) {
          return;
        }
        requestBuffer += chunk;
        let newlineIndex = requestBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = requestBuffer.slice(0, newlineIndex).trim();
          requestBuffer = requestBuffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            const parsedCommand = JSON.parse(line) as {
              id: string;
              method: string;
              params?: Readonly<Record<string, unknown>>;
            };
            this.commands.push({
              id: parsedCommand.id,
              method: parsedCommand.method,
              params: parsedCommand.params ?? {},
              respond: (value) => socket.write(`${JSON.stringify(value)}\n`),
              write: (data) => socket.write(data),
              closed: () => isClosed,
            });
            for (const waiter of this.commandWaiters.splice(0)) {
              waiter();
            }
          }
          newlineIndex = requestBuffer.indexOf("\n");
        }
      });
    });
    this.server.listen(socketPath);
  }

  public async ready(): Promise<void> {
    if (this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("listening", resolve);
      this.server.once("error", reject);
    });
  }

  public async nextCommand(
    method: string,
    options: Readonly<{
      timeoutMilliseconds?: number;
      failure?: () => Error | undefined;
    }> = {},
  ): Promise<HerdrCommand> {
    const timeoutMilliseconds = options.timeoutMilliseconds ?? COMMAND_WAIT_TIMEOUT_MS;
    const startedAt = Date.now();
    while (true) {
      const existingCommand = this.commands.find((command) => command.method === method);
      if (existingCommand !== undefined) {
        this.commands.splice(this.commands.indexOf(existingCommand), 1);
        return existingCommand;
      }
      const lifecycleError = options.failure?.();
      if (lifecycleError !== undefined) {
        throw new Error(
          `waiting for ${method} command failed because the source reported ${lifecycleError.message}`,
          { cause: lifecycleError },
        );
      }
      const remainingMilliseconds = timeoutMilliseconds - (Date.now() - startedAt);
      if (remainingMilliseconds <= 0) {
        throw new Error(
          `timed out waiting for ${method} command after ${timeoutMilliseconds} ms`,
        );
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const waiter = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          const waiterIndex = this.commandWaiters.indexOf(waiter);
          if (waiterIndex >= 0) {
            this.commandWaiters.splice(waiterIndex, 1);
          }
          reject(new Error(
            `timed out waiting for ${method} command after ${timeoutMilliseconds} ms`,
          ));
        }, remainingMilliseconds);
        this.commandWaiters.push(waiter);
      });
    }
  }

  public reportFailure(): void {
    for (const waiter of this.commandWaiters.splice(0)) {
      waiter();
    }
  }

  public async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) {
          resolve();
          return;
        }
        reject(error);
      });
    });
  }
}

function capturedAgentListResponse(requestId: string, agents: readonly unknown[] = []) {
  return {
    id: requestId,
    result: {
      type: "agent_list",
      agents,
    },
  };
}

function capturedPaneListResponse(requestId: string, panes: readonly unknown[] = []) {
  return {
    id: requestId,
    result: {
      type: "pane_list",
      panes,
    },
  };
}

function capturedAgent(paneId = "pane-a", workspaceId = "workspace-a") {
  return {
    terminal_id: "terminal-a",
    agent_status: "working",
    name: "lane-a",
    pane_id: paneId,
    workspace_id: workspaceId,
  };
}

function capturedPane(paneId = "pane-a", viewportRows = 61) {
  return {
    pane_id: paneId,
    scroll: { viewport_rows: viewportRows },
  };
}

function subscriptionStartedResponse(requestId: string) {
  return { id: requestId, result: { type: "subscription_started" } };
}

async function waitForCondition(
  condition: () => boolean,
  description: string,
  options: Readonly<{
    timeoutMilliseconds?: number;
    failure?: () => Error | undefined;
  }> = {},
): Promise<void> {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? CONDITION_WAIT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    const failure = options.failure?.();
    if (failure !== undefined) {
      throw new Error(
        `${description} failed because the source reported ${failure.message}`,
        { cause: failure },
      );
    }
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${description} after ${timeoutMilliseconds} ms`);
}

async function nextCommandWithAssertion(
  fakeServer: FakeHerdrSocketServer,
  method: string,
  assertionMessage: string,
  options: Readonly<{
    timeoutMilliseconds?: number;
    failure?: () => Error | undefined;
  }> = {},
): Promise<HerdrCommand> {
  try {
    return await fakeServer.nextCommand(method, options);
  } catch (error: unknown) {
    assert.fail(`${assertionMessage}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function partitionText(text: string, chunkSizes: readonly number[]): string[] {
  const chunks: string[] = [];
  let offset = 0;
  for (const chunkSize of chunkSizes) {
    if (offset >= text.length) {
      break;
    }
    const nextOffset = Math.min(offset + chunkSize, text.length);
    chunks.push(text.slice(offset, nextOffset));
    offset = nextOffset;
  }
  if (offset < text.length) {
    chunks.push(text.slice(offset));
  }
  return chunks;
}

void test("a unix socket url decodes to its absolute path", () => {
  const socketName = ["herdr", "sock"].join(".");
  assert.equal(decodeUnixSocketPath(`unix:///tmp/${socketName}`), `/tmp/${socketName}`);
  const spacedName = ["with", "space"].join(" ");
  assert.equal(
    decodeUnixSocketPath(`unix:///tmp/${encodeURIComponent(spacedName)}`),
    `/tmp/${spacedName}`,
  );
});

void test("an agent list reply parses into snapshots and a malformed one is refused", () => {
  const agents = parseHerdrAgentListResponse({
    id: "agent-list",
    result: {
      type: "agent_list",
      agents: [
        {
          terminal_id: "term_1",
          agent_status: "working",
          name: "lane-a",
          parent_agent_id: "corpus-orchestrator",
          parent_label: "fable-corpus-orch",
          pane_id: "w0P:p1",
          workspace_id: "w0P",
        },
      ],
    },
  });
  assert.equal(agents.length, 1);
  assert.equal(agents[0]?.terminal_id, "term_1");
  assert.equal(agents[0]?.parent_agent_id, "corpus-orchestrator");
  assert.equal(agents[0]?.parent_label, "fable-corpus-orch");
  assert.equal(agents[0]?.native_rows, undefined);
  assert.equal(agents[0]?.native_columns, undefined);
  assert.throws(
    () => parseHerdrAgentListResponse({ result: { type: "workspace_list", agents: [] } }),
    /agent_list/u,
  );
  assert.throws(
    () => parseHerdrAgentListResponse({ result: { type: "agent_list", agents: [{}] } }),
  );
});

void test("captured agent and pane lists join native rows by pane id", async () => {
  const [agentListJson, paneListJson] = await Promise.all([
    readFile(new URL("./fixtures/read-345-r2-agent-list.json", import.meta.url), "utf8"),
    readFile(new URL("./fixtures/read-345-r2-pane-list.json", import.meta.url), "utf8"),
  ]);
  const agentListResponse = JSON.parse(agentListJson) as unknown;
  const paneListResponse = JSON.parse(paneListJson) as {
    result: { panes: Array<{ pane_id: string }> };
  };
  const agentsWithoutPaneGeometry = parseHerdrAgentListResponse(agentListResponse);
  const targetWithoutPaneGeometry = agentsWithoutPaneGeometry.find(
    (agent) => agent.pane_id === "pane-target",
  );
  assert.equal(targetWithoutPaneGeometry?.agent, "codex");
  assert.equal(targetWithoutPaneGeometry?.native_rows, undefined);

  const enrichedAgents = parseHerdrAgentAndPaneListResponses(
    agentListResponse,
    paneListResponse,
  );
  const targetAgent = enrichedAgents.find((agent) => agent.pane_id === "pane-target");
  assert.equal(targetAgent?.native_rows, 61);
  assert.equal(targetAgent?.native_columns, undefined);

  paneListResponse.result.panes = paneListResponse.result.panes.filter(
    (pane) => pane.pane_id !== "pane-target",
  );
  const agentsWithMissingPane = parseHerdrAgentAndPaneListResponses(
    agentListResponse,
    paneListResponse,
  );
  const targetWithMissingPane = agentsWithMissingPane.find(
    (agent) => agent.pane_id === "pane-target",
  );
  assert.equal(targetWithMissingPane?.native_rows, undefined);
});

void test("the feed event parser names the events it knows and drops the rest", () => {
  assert.deepEqual(parseHerdrFeedEvent({ result: { type: "subscription_started" } }), {
    event: "subscription.started",
  });
  const statusChange = parseHerdrFeedEvent({
    event: "pane.agent_status_changed",
    data: { pane_id: "w0P:p1", workspace_id: "w0P", agent_status: "blocked" },
  });
  assert.equal(statusChange?.event, "pane.agent_status_changed");
  assert.equal(parseHerdrFeedEvent({ event: "workspace_updated", data: {} }), undefined);
});

/** Proves the package works against a real unix socket without any sidecar module present. */
void test("smoke: the socket source reaches a live daemon socket and reports its agents", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-client-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  let listings = 0;
  const server: Server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const line of chunk.split("\n").filter((entry) => entry.trim().length > 0)) {
        const request = JSON.parse(line) as { id: string; method: string };
        if (request.method === "agent.list") {
          listings += 1;
          socket.write(
            `${JSON.stringify({
              id: request.id,
              result: {
                type: "agent_list",
                agents: [
                  {
                    terminal_id: "term_1",
                    agent_status: "working",
                    name: "lane-a",
                    role: "director",
                    pane_id: "w0P:p1",
                    workspace_id: "w0P",
                  },
                ],
              },
            })}\n`,
          );
        } else if (request.method === "pane.list") {
          socket.write(
            `${JSON.stringify(capturedPaneListResponse(request.id, [capturedPane("w0P:p1")]))}\n`,
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  const events: RawFeedEvent[] = [];
  const lifecycleErrors: Error[] = [];
  const opened: Array<number | undefined> = [];
  const lifecycle: FeedSourceLifecycle = {
    open: (generation) => opened.push(generation),
    closed: () => undefined,
    error: (error) => lifecycleErrors.push(error),
  };
  const source = new HerdrSocketFeedSource({
    nodeId: "node-a",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 60_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 1,
  });
  const unsubscribe = source.subscribe((event) => events.push(event), lifecycle);
  try {
    await waitForCondition(
      () => events.some((event) => event.event === "agent.list"),
      "the live daemon agent.list event",
      { failure: () => lifecycleErrors[0] },
    );
    const listed = events.find((event) => event.event === "agent.list");
    assert.ok(listed !== undefined, "the source delivered the daemon's agent list");
    assert.equal(listed.event === "agent.list" ? listed.agents[0]?.pane_id : undefined, "w0P:p1");
    assert.equal(listed.event === "agent.list" ? listed.agents[0]?.native_rows : undefined, 61);
    assert.equal(listed.event === "agent.list" ? listed.agents[0]?.role : undefined, "director");
    assert.deepEqual(opened, [1]);
    source.refresh(); source.refresh(); source.refresh();
    await waitForCondition(() => events.filter((event) => event.event === "agent.list").length >= 3,
      "the explicit refresh and its coalesced replay", { failure: () => lifecycleErrors[0] });
    assert.equal(listings, 3);
    const refreshed = events.filter((event) => event.event === "agent.list").at(-1);
    assert.ok(refreshed?.event === "agent.list");
    assert.equal(refreshed.agents[0]?.native_rows, 61);
    assert.equal(refreshed.agents[0]?.role, "director");
  } finally {
    unsubscribe();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("a pane list gives every pane's IDs, or nothing when one is missing", async () => {
  const captured = JSON.parse(await readFile(new URL("./fixtures/read-345-r2-pane-list.json", import.meta.url), "utf8")) as
    { result: { panes: Record<string, unknown>[] } };
  const ids = captured.result.panes.map((pane) => ({ paneId: pane.pane_id, terminalId: pane.terminal_id }));
  assert.ok(ids.length > 1);
  assert.deepEqual(parseHerdrListedPanes(captured)?.map(({ paneId, terminalId }) => ({ paneId, terminalId })), ids);
  delete captured.result.panes[1]!.terminal_id;
  assert.equal(parseHerdrListedPanes(captured), undefined);
});

void test("a restored dead pane keeps its terminal, workspace and restore error in the whole list", async () => {
  for (const platform of ["mac", "windows"]) {
    const dead = JSON.parse(await readFile(new URL(`./fixtures/restored-dead-pane-${platform}.json`, import.meta.url), "utf8")) as Record<string, unknown>;
    const other = { pane_id: "w2:p1", terminal_id: "another-terminal", workspace_id: "w2" };
    assert.deepEqual(parseHerdrListedPanes({ result: { panes: [dead, other] } }), [
      { paneId: dead.pane_id, terminalId: dead.terminal_id, workspaceId: dead.workspace_id, cwd: dead.cwd, restoreError: dead.restore_error },
      { paneId: other.pane_id, terminalId: other.terminal_id, workspaceId: other.workspace_id },
    ]);
  }
});

void test("an agent list keeps the folder of the agent's own process", () => {
  const listed = { terminal_id: "term_1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", cwd: "/work/one", foreground_cwd: "/work/one/wt" };
  const [agent] = parseHerdrAgentListResponse({ result: { type: "agent_list", agents: [listed] } });
  assert.equal(agent?.foreground_cwd, "/work/one/wt");
});

// Panes as Herdr 0.9.5 listed them after a restart with its own resume off: one with a saved session, one without.
void test("a pane list gives each pane's folder, agent and session where Herdr lists them", () => {
  const session = { agent: "claude", kind: "id", source: "herdr:claude", value: "11111111-2222-4333-8444-555555555555" };
  const restored = { pane_id: "w1:p1", terminal_id: "term_6634eaeabb34f1", cwd: "/work/one", agent_status: "unknown", agent_session: session };
  const running = { ...restored, pane_id: "w2:p1", terminal_id: "term_6634eadd29d391", agent: "claude" };
  const bare = { pane_id: "w3:p1", terminal_id: "term_6634eaeabcb5e2", agent_status: "unknown" };
  const odd = { pane_id: "w4:p1", terminal_id: "term_6634eaeabb99999", cwd: "", agent: 7, agent_session: { agent: "claude", kind: "id", source: "herdr:claude" } };
  assert.deepEqual(parseHerdrListedPanes({ result: { panes: [restored, running, bare, odd] } }), [
    { paneId: "w1:p1", terminalId: "term_6634eaeabb34f1", cwd: "/work/one", session },
    { paneId: "w2:p1", terminalId: "term_6634eadd29d391", cwd: "/work/one", agent: "claude", session },
    { paneId: "w3:p1", terminalId: "term_6634eaeabcb5e2" },
    { paneId: "w4:p1", terminalId: "term_6634eaeabb99999" },
  ]);
});

void test("the internal event stream receiver dispatches acknowledgement, blank line, and event in one chunk", () => {
  const receivedLines: string[] = [];
  const receiver = new EventStreamReceiver((line) => {
    receivedLines.push(line);
    return false;
  });
  const acknowledgement = subscriptionStartedResponse("acknowledgement");
  const statusEvent = {
    event: "pane_agent_status_changed",
    data: {
      pane_id: "pane-a",
      workspace_id: "workspace-a",
      agent_status: "blocked",
    },
  };
  receiver.receive(`${JSON.stringify(acknowledgement)}\n\n${JSON.stringify(statusEvent)}\n`);
  assert.deepEqual(receivedLines, [JSON.stringify(acknowledgement), JSON.stringify(statusEvent)]);
  assert.deepEqual(
    receivedLines.map((line) => parseHerdrFeedEvent(JSON.parse(line) as unknown)),
    [{ event: "subscription.started" }, {
      event: "pane.agent_status_changed",
      data: statusEvent.data,
    }],
  );
});

void test("property: receiver output is invariant under string chunk partitioning", () => {
  const lineArbitrary = fc.string({ minLength: 1, maxLength: 40 })
    .filter((line) => !line.includes("\n") && line.trim().length > 0);
  const chunkSizesArbitrary = fc.array(fc.integer({ min: 1, max: 16 }), {
    minLength: 1,
    maxLength: 16,
  });
  fc.assert(
    fc.property(
      fc.array(lineArbitrary, { minLength: 1, maxLength: 6 }),
      chunkSizesArbitrary,
      (lines, chunkSizes) => {
        const stream = `${lines.join("\n")}\n`;
        const receiveChunks = (chunks: readonly string[]): string[] => {
          const receivedLines: string[] = [];
          const receiver = new EventStreamReceiver((line) => {
            receivedLines.push(line);
            return false;
          });
          for (const chunk of chunks) {
            receiver.receive(chunk);
          }
          return receivedLines;
        };
        assert.deepEqual(
          receiveChunks(partitionText(stream, chunkSizes)),
          receiveChunks([stream]),
        );
      },
    ),
  );
});

void test("smoke: Node's socket decoder preserves a multibyte event across two real socket writes", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-client-utf8-smoke-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const events: RawFeedEvent[] = [];
  const lifecycleErrors: Error[] = [];
  const source = new HerdrSocketFeedSource({
    nodeId: "node-utf8-smoke",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 1_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 0,
  });
  const unsubscribe = source.subscribe(
    (event) => events.push(event),
    {
      open: () => undefined,
      closed: () => undefined,
      error: (error) => {
        lifecycleErrors.push(error);
        fakeServer.reportFailure();
      },
    },
  );

  try {
    const initialList = await fakeServer.nextCommand(AGENT_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    initialList.respond(capturedAgentListResponse(initialList.id));
    const initialPaneList = await fakeServer.nextCommand(PANE_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    initialPaneList.respond(capturedPaneListResponse(initialPaneList.id));
    const eventSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD, {
      failure: () => lifecycleErrors[0],
      timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
    });
    const paneClosedEvent = {
      event: "pane_closed",
      data: {
        pane_id: "pane-café",
        workspace_id: "workspace-a",
      },
    };
    const eventFrame = Buffer.from(`${JSON.stringify(paneClosedEvent)}\n`);
    const multibyteCharacter = Buffer.from("é");
    const multibyteCharacterStart = eventFrame.indexOf(multibyteCharacter);
    const secondWriteOffset = multibyteCharacterStart + 1;
    assert.ok(
      multibyteCharacterStart >= 0 && secondWriteOffset < eventFrame.length,
      "the real socket writes must split the UTF-8 character",
    );
    eventSubscription.respond(subscriptionStartedResponse(eventSubscription.id));
    eventSubscription.write(eventFrame.subarray(0, secondWriteOffset));
    await new Promise<void>((resolve) => setImmediate(resolve));
    eventSubscription.write(eventFrame.subarray(secondWriteOffset));

    await waitForCondition(
      () => events.some(
        (event) => event.event === "pane.closed" && event.data.pane_id === "pane-café",
      ),
      "the pane closed event after a real socket UTF-8 split",
      {
        failure: () => lifecycleErrors[0],
        timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
      },
    );
    assert.deepEqual(lifecycleErrors, []);
  } finally {
    unsubscribe();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("the socket source stops a missing pane stream before its trailing frame", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-client-missing-pane-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const events: RawFeedEvent[] = [];
  const lifecycleErrors: Error[] = [];
  const source = new HerdrSocketFeedSource({
    nodeId: "node-missing-pane",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 1_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 0,
    reconnectDelayMs: 10,
  });
  const unsubscribe = source.subscribe(
    (event) => events.push(event),
    {
      open: () => undefined,
      closed: () => undefined,
      error: (error) => {
        lifecycleErrors.push(error);
        fakeServer.reportFailure();
      },
    },
  );

  try {
    const initialList = await fakeServer.nextCommand(AGENT_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    initialList.respond(capturedAgentListResponse(initialList.id, [capturedAgent()]));
    const initialPaneList = await fakeServer.nextCommand(PANE_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    initialPaneList.respond(capturedPaneListResponse(initialPaneList.id, [capturedPane()]));
    const firstSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD, {
      failure: () => lifecycleErrors[0],
      timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
    });
    const secondSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD, {
      failure: () => lifecycleErrors[0],
      timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
    });
    const subscriptions = [firstSubscription, secondSubscription];
    const fleetSubscription = subscriptions.find((command) =>
      JSON.stringify(command.params).includes("pane.agent_detected"),
    );
    const paneSubscription = subscriptions.find((command) =>
      JSON.stringify(command.params).includes("pane.agent_status_changed"),
    );
    assert.ok(fleetSubscription !== undefined);
    assert.ok(paneSubscription !== undefined);
    fleetSubscription.respond(subscriptionStartedResponse(fleetSubscription.id));
    paneSubscription.write(
      `${JSON.stringify({
        id: paneSubscription.id,
        error: { code: "pane_not_found", message: "pane disappeared" },
      })}\n${JSON.stringify({
        event: "pane_agent_status_changed",
        data: {
          pane_id: "pane-a",
          workspace_id: "workspace-a",
          agent_status: "blocked",
        },
      })}\n`,
    );

    await waitForCondition(
      () => events.some((event) => event.event === "pane.closed"),
      "the pane closed event from the missing-pane response",
      {
        failure: () => lifecycleErrors[0],
        timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
      },
    );
    await waitForCondition(
      () => paneSubscription.closed(),
      "the missing pane stream to close",
      {
        failure: () => lifecycleErrors[0],
        timeoutMilliseconds: EVENT_STREAM_ASSERTION_TIMEOUT_MS,
      },
    );
    const reconciliationList = await fakeServer.nextCommand(AGENT_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    reconciliationList.respond(capturedAgentListResponse(reconciliationList.id));
    const reconciliationPaneList = await fakeServer.nextCommand(PANE_LIST_METHOD, {
      failure: () => lifecycleErrors[0],
    });
    reconciliationPaneList.respond(capturedPaneListResponse(reconciliationPaneList.id));
    assert.equal(
      events.some(
        (event) => event.event === "pane.agent_status_changed" && event.data.agent_status === "blocked",
      ),
      false,
      "the frame after pane_not_found is not delivered",
    );
  } finally {
    unsubscribe();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("a subscriber that returns after a stop cut an agent list short gets the list again", async () => {
  // The clock never moves, so no heartbeat or request timeout can issue the relist this asserts.
  const inertHandle = setTimeout(() => undefined, 0);
  clearTimeout(inertHandle);
  const heldClock = {
    setTimeout: () => inertHandle,
    clearTimeout: () => undefined,
    setInterval: () => inertHandle,
    clearInterval: () => undefined,
  };
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "herdr-client-resubscribe-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const source = new HerdrSocketFeedSource({
    nodeId: "node-resubscribe",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 1_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 0,
    timer: heldClock,
  });
  const lifecycleErrors: Error[] = [];
  const lifecycle = (opened: number[]): FeedSourceLifecycle => ({
    open: (generation) => opened.push(generation ?? 0),
    closed: () => undefined,
    error: (error) => lifecycleErrors.push(error),
  });
  const unsubscribeFirst = source.subscribe(() => undefined, lifecycle([]));
  let unsubscribeSecond: (() => void) | undefined;

  try {
    const cutShort = await fakeServer.nextCommand(AGENT_LIST_METHOD);
    unsubscribeFirst();
    await waitForCondition(() => cutShort.closed(), "the stopped source to drop its agent list");

    const reopened: number[] = [];
    const events: RawFeedEvent[] = [];
    unsubscribeSecond = source.subscribe((event) => events.push(event), lifecycle(reopened));
    const relist = await nextCommandWithAssertion(
      fakeServer,
      AGENT_LIST_METHOD,
      "the returning subscriber asked the daemon for its agents",
      { failure: () => lifecycleErrors[0] },
    );
    relist.respond(capturedAgentListResponse(relist.id, [capturedAgent()]));
    const paneList = await fakeServer.nextCommand(PANE_LIST_METHOD);
    paneList.respond(capturedPaneListResponse(paneList.id, [capturedPane()]));
    await waitForCondition(
      () => reopened.length === 1 && events.some((event) => event.event === "agent.list"),
      "the returning subscriber to be opened with the agent list",
      { failure: () => lifecycleErrors[0] },
    );
  } finally {
    unsubscribeSecond?.();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});
