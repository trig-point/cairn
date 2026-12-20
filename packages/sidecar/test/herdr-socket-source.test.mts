import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HerdrSocketFeedSource,
  type FeedSourceLifecycle,
  type RawFeedEvent,
} from "../src/feed/index.ts";
import {
  withTestDeadline,
} from "./helpers.mts";
import { ManualSourceTimer } from "./support/manual-source-timer.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const AGENT_LIST_METHOD = "agent.list";
const EVENT_SUBSCRIBE_METHOD = "events.subscribe";

type HerdrCommand = Readonly<{
  id: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
  respond(value: unknown): void;
  closeConnection(): void;
}>;

class FakeHerdrSocketServer {
  private readonly server: Server;
  private readonly commands: HerdrCommand[] = [];
  private readonly commandWaiters: Array<() => void> = [];
  private readonly sockets = new Set<Socket>();

  public constructor(socketPath: string) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on("error", () => undefined);
      socket.once("close", () => this.sockets.delete(socket));
      socket.setEncoding("utf8");
      let requestBuffer = "";
      socket.on("data", (chunk: string) => {
        requestBuffer += chunk;
        let newlineIndex = requestBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = requestBuffer.slice(0, newlineIndex).trim();
          requestBuffer = requestBuffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            const command = JSON.parse(line) as Omit<HerdrCommand, "respond" | "closeConnection">;
            if (command.method === "pane.list") {
              socket.write(`${JSON.stringify({
                id: command.id,
                result: { type: "pane_list", panes: [] },
              })}\n`);
              newlineIndex = requestBuffer.indexOf("\n");
              continue;
            }
            this.commands.push({
              ...command,
              respond: (value) => socket.write(`${JSON.stringify(value)}\n`),
              closeConnection: () => socket.end(),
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
    await withTestDeadline(
      new Promise<void>((resolve, reject) => {
        this.server.once("listening", resolve);
        this.server.once("error", reject);
      }),
      "fake Herdr socket listen",
    );
  }

  public async nextCommand(method: string): Promise<HerdrCommand> {
    const existingCommand = this.commands.find((command) => command.method === method);
    if (existingCommand !== undefined) {
      this.commands.splice(this.commands.indexOf(existingCommand), 1);
      return existingCommand;
    }
    await withTestDeadline(
      new Promise<void>((resolve) => this.commandWaiters.push(resolve)),
      `Herdr ${method} command`,
    );
    return await this.nextCommand(method);
  }

  public queuedCommandCount(method: string): number {
    return this.commands.filter((command) => command.method === method).length;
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

function capturedAgentListResponse(requestId: string) {
  return {
    id: requestId,
    result: {
      type: "agent_list",
      agents: [{
        terminal_id: "term_65ab1836205a465",
        name: "nite4-cai-1483",
        agent: "codex",
        agent_status: "working",
        agent_session: {
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: "01a06f2c-f75c-7d42-b069-d8a994910052",
        },
        workspace_id: "wNK",
        pane_id: "wNK:p1",
        interactive_ready: true,
      }],
    },
  };
}

function subscriptionStartedResponse(requestId: string) {
  return { id: requestId, result: { type: "subscription_started" } };
}

function createLifecycle(
  closedReasons: string[],
  errors: Error[],
  openEvents: number[] = [],
): FeedSourceLifecycle {
  return {
    open: () => openEvents.push(openEvents.length + 1),
    closed: (reason) => closedReasons.push(reason),
    error: (error) => errors.push(error),
  };
}

async function openConnectionCycle(fakeServer: FakeHerdrSocketServer): Promise<HerdrCommand> {
  const initialList = await fakeServer.nextCommand(AGENT_LIST_METHOD);
  initialList.respond(capturedAgentListResponse(initialList.id));
  const firstSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD);
  const secondSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD);
  const subscriptions = [firstSubscription, secondSubscription];
  const fleetSubscription = subscriptions.find((command) =>
    JSON.stringify(command.params).includes("pane.agent_detected"),
  );
  assert.ok(fleetSubscription !== undefined);
  for (const subscription of subscriptions) {
    subscription.respond(subscriptionStartedResponse(subscription.id));
  }
  return fleetSubscription;
}

async function waitForEvent(
  events: readonly RawFeedEvent[],
  eventName: RawFeedEvent["event"],
): Promise<RawFeedEvent> {
  let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
  try {
    return await withTestDeadline(
      new Promise<RawFeedEvent>((resolve) => {
        const poll = (): void => {
          const event = events.find((candidate) => candidate.event === eventName);
          if (event !== undefined) {
            resolve(event);
            return;
          }
          scheduledPoll = setImmediate(poll);
        };
        poll();
      }),
      `feed event ${eventName}`,
    );
  } finally {
    if (scheduledPoll !== undefined) {
      clearImmediate(scheduledPoll);
    }
  }
}

async function waitForCount(
  values: readonly unknown[],
  expectedCount: number,
  label: string,
): Promise<void> {
  let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
  try {
    await withTestDeadline(
      new Promise<void>((resolve) => {
        const poll = (): void => {
          if (values.length >= expectedCount) {
            resolve();
            return;
          }
          scheduledPoll = setImmediate(poll);
        };
        poll();
      }),
      label,
    );
  } finally {
    if (scheduledPoll !== undefined) {
      clearImmediate(scheduledPoll);
    }
  }
}


void test("socket source reports a new generation after connection recovery", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-herdr-generation-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const generations: Array<number | undefined> = [];
  const timer = new ManualSourceTimer();
  const source = new HerdrSocketFeedSource({
    nodeId: "node-generation",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 1_000,
    agentListTimeoutMs: 200,
    maxReconnectAttempts: 1,
    reconnectDelayMs: 5,
    timer,
    onConnectionGenerationChange: (generation) => generations.push(generation),
  });
  const unsubscribe = source.subscribe(
    () => undefined,
    createLifecycle([], []),
  );
  try {
    const firstFleetSubscription = await openConnectionCycle(fakeServer);
    await waitForCount(generations, 1, "first feed generation");
    firstFleetSubscription.closeConnection();
    await waitForCount(generations, 2, "feed generation unavailable");
    timer.advance(5);
    await openConnectionCycle(fakeServer);
    await waitForCount(generations, 3, "second feed generation");
    assert.deepEqual(generations, [1, undefined, 2]);
  } finally {
    unsubscribe();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("timed-out agent list reconnects and reopens only after a fresh snapshot", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-herdr-timeout-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const events: RawFeedEvent[] = [];
  const openEvents: number[] = [];
  const closedReasons: string[] = [];
  const errors: Error[] = [];
  const timer = new ManualSourceTimer();
  const source = new HerdrSocketFeedSource({
    nodeId: "node-timeout",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 20,
    agentListTimeoutMs: 50,
    maxReconnectAttempts: 1,
    reconnectDelayMs: 10,
    timer,
  });
  const unsubscribe = source.subscribe(
    (event) => events.push(event),
    createLifecycle(closedReasons, errors, openEvents),
  );

  try {
    await openConnectionCycle(fakeServer);
    await waitForCount(openEvents, 1, "initial feed open");
    timer.advance(20);
    await fakeServer.nextCommand(AGENT_LIST_METHOD);
    timer.advance(50);
    await waitForCount(closedReasons, 1, "feed close after list timeout");
    timer.advance(10);
    const reconnectList = await fakeServer.nextCommand(AGENT_LIST_METHOD);
    assert.match(closedReasons[0] ?? "", /agent\.list request timed out/u);
    assert.equal(openEvents.length, 1);
    reconnectList.respond(capturedAgentListResponse(reconnectList.id));
    await waitForCount(openEvents, 2, "feed reopen after fresh list");
    assert.deepEqual(errors, []);
  } finally {
    unsubscribe();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("pane not found emits pane closed and re-lists", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-herdr-pane-missing-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  const fakeServer = new FakeHerdrSocketServer(socketPath);
  await fakeServer.ready();
  const events: RawFeedEvent[] = [];
  const closedReasons: string[] = [];
  const errors: Error[] = [];
  const timer = new ManualSourceTimer();
  const source = new HerdrSocketFeedSource({
    nodeId: "node-pane-missing",
    stateFeedUrl: socketAddress.socketUrl,
    heartbeatIntervalMs: 1_000,
    agentListTimeoutMs: 500,
    maxReconnectAttempts: 0,
    reconnectDelayMs: 10,
    timer,
  });
  const unsubscribe = source.subscribe(
    (event) => events.push(event),
    createLifecycle(closedReasons, errors),
  );

  try {
    const initialList = await fakeServer.nextCommand(AGENT_LIST_METHOD);
    initialList.respond(capturedAgentListResponse(initialList.id));
    const firstSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD);
    const secondSubscription = await fakeServer.nextCommand(EVENT_SUBSCRIBE_METHOD);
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
    paneSubscription.respond({
      id: paneSubscription.id,
      error: { code: "pane_not_found", message: "pane disappeared" },
    });

    const paneClosed = await waitForEvent(events, "pane.closed");
    assert.equal(paneClosed.event, "pane.closed");
    if (paneClosed.event === "pane.closed") {
      assert.equal(paneClosed.data.pane_id, "wNK:p1");
    }
    const reconciliationList = await fakeServer.nextCommand(AGENT_LIST_METHOD);
    assert.equal(reconciliationList.method, AGENT_LIST_METHOD);
    reconciliationList.respond(capturedAgentListResponse(reconciliationList.id));
    assert.deepEqual(closedReasons, []);
    assert.deepEqual(errors, []);
  } finally {
    unsubscribe();
    await fakeServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});
