/**
 * A created pane is closed only after the daemon established that it is empty: an explicit
 * agentPresent: false failure, a readiness timeout before start, or an occupancy read that
 * returned empty. Every other outcome leaves the pane open and names it in the failure. The
 * expected possibly-live set is derived from the input report, independent of the returned plan.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { AgentSpawnMessage, ServerMessage } from "@cairn/contract";
import type {
  CreatedPane,
  DaemonSpawnPort,
  MachineDirectory,
  PaneOccupancy,
  SpawnClock,
  SpawnDelay,
  SpawnDirectoryResolver,
  SpawnTimer,
  StartedAgent,
  StartAgentOptions,
} from "../src/spawn/index.ts";
import { SpawnHandler } from "../src/spawn/index.ts";

const PROPERTY_MESSAGE: AgentSpawnMessage = {
  type: "agent.spawn",
  requestId: "property-request",
  nodeId: "property-machine",
  name: "property-agent",
  kind: "codex",
  workingDirectory: "/workspace/property",
  parentAgentId: null,
};
const PASS_THROUGH_DIRECTORY_RESOLVER: SpawnDirectoryResolver = {
  resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }),
};

const SPAWN_TIMEOUT_MS = 20;
const READINESS_TIMEOUT_MS = 10;
const DAEMON_CALL_TIMEOUT_MS = 7;
const BUSY_RETRY_BACKOFF_MS = 2;

type ScheduledPropertyTimer = {
  dueMs: number;
  callback: () => void;
  cancelled: boolean;
};

class PropertyFakeClock {
  public nowMs = 0;
  public readonly clock: SpawnClock = () => this.nowMs;
  public readonly delay: SpawnDelay = async (delayMs) => {
    this.advance(delayMs);
    await Promise.resolve();
  };
  public readonly timer: SpawnTimer = (callback, delayMs) => {
    const scheduledTimer: ScheduledPropertyTimer = {
      dueMs: this.nowMs + delayMs,
      callback,
      cancelled: false,
    };
    this.scheduledTimers.push(scheduledTimer);
    this.runDueTimers();
    return () => {
      scheduledTimer.cancelled = true;
    };
  };
  private readonly scheduledTimers: ScheduledPropertyTimer[] = [];

  public advance(delayMs: number): void {
    this.nowMs += delayMs;
    this.runDueTimers();
  }

  private runDueTimers(): void {
    while (true) {
      const dueTimer = this.scheduledTimers.find(
        (scheduledTimer) => !scheduledTimer.cancelled && scheduledTimer.dueMs <= this.nowMs,
      );
      if (dueTimer === undefined) {
        return;
      }
      dueTimer.cancelled = true;
      dueTimer.callback();
    }
  }
}

type StartResponse =
  | "started"
  | "busy"
  | "throw"
  | "hang"
  | Readonly<{ kind: "nameTaken"; agentPresent: boolean | undefined }>;

type ReadinessResponse = "ready" | "not-ready" | "throw" | "hang";
type OccupancyResponse = "empty" | "occupied" | "unknown" | "throw" | "hang";
type CloseResponse = "success" | "reject" | "hang";

type SpawnScenario = Readonly<{
  startResponses: readonly StartResponse[];
  readinessResponse: ReadinessResponse;
  occupancyResponse: OccupancyResponse;
  closeResponse: CloseResponse;
}>;

class PropertyMachineDirectory implements MachineDirectory {
  public isConnected(nodeId: string): boolean {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    return true;
  }
}

const PROPERTY_OCCURRENCE_ID = "occurrence-property";

class FullBehaviorPropertyPort implements DaemonSpawnPort {
  public readonly createdPaneId = "property-created-pane";
  public readonly startTimes: number[] = [];
  public readonly closeAttempts: string[] = [];
  public readonly closedPaneIds: string[] = [];
  public readonly occupancyStatuses: PaneOccupancy["status"][] = [];
  public startSuccessCount = 0;
  public sawExplicitEmptyFailure = false;
  private startResponseIndex = 0;
  private readonly scenario: SpawnScenario;
  private readonly clock: SpawnClock;

  public constructor(scenario: SpawnScenario, clock: SpawnClock) {
    this.scenario = scenario;
    this.clock = clock;
  }

  public createPane(nodeId: string, workingDirectory: string): Promise<CreatedPane> {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    assert.equal(workingDirectory, PROPERTY_MESSAGE.workingDirectory);
    return Promise.resolve({
      paneId: this.createdPaneId,
      terminalId: `${this.createdPaneId}-terminal`,
      workspaceId: `${this.createdPaneId}-workspace`,
      ownership: `${this.createdPaneId}-ownership`,
    });
  }

  public isPaneReady(nodeId: string, pane: CreatedPane): ReturnType<DaemonSpawnPort["isPaneReady"]> {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    const paneId = pane.paneId;
    assert.equal(paneId, this.createdPaneId);
    if (this.scenario.readinessResponse === "ready") {
      return Promise.resolve({ kind: "ready" });
    }
    if (this.scenario.readinessResponse === "not-ready") {
      return Promise.resolve({ kind: "waiting" });
    }
    if (this.scenario.readinessResponse === "throw") {
      return Promise.reject(new Error("property readiness failure"));
    }
    return new Promise<Awaited<ReturnType<DaemonSpawnPort["isPaneReady"]>>>(() => undefined);
  }

  public getPaneOccupancy(nodeId: string, pane: CreatedPane): Promise<PaneOccupancy> {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    const paneId = pane.paneId;
    assert.equal(paneId, this.createdPaneId);
    if (this.scenario.occupancyResponse === "empty") {
      this.occupancyStatuses.push("empty");
      return Promise.resolve({ status: "empty" });
    }
    if (this.scenario.occupancyResponse === "occupied") {
      this.occupancyStatuses.push("occupied");
      return Promise.resolve({ status: "occupied", detail: "property agent" });
    }
    if (this.scenario.occupancyResponse === "unknown") {
      this.occupancyStatuses.push("unknown");
      return Promise.resolve({ status: "unknown", detail: "property metadata missing" });
    }
    if (this.scenario.occupancyResponse === "throw") {
      return Promise.reject(new Error("property occupancy failure"));
    }
    return new Promise<PaneOccupancy>(() => undefined);
  }

  public startAgent(
    nodeId: string,
    pane: CreatedPane,
    options: StartAgentOptions,
  ): Promise<StartedAgent> {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    assert.equal(pane.paneId, this.createdPaneId);
    assert.equal(options.name, PROPERTY_MESSAGE.name);
    assert.equal(options.kind, PROPERTY_MESSAGE.kind);
    assert.deepEqual(options.args, []);
    this.startTimes.push(this.clock());
    const startResponse = this.scenario.startResponses[this.startResponseIndex]
      ?? "busy";
    this.startResponseIndex += 1;
    if (startResponse === "started") {
      this.startSuccessCount += 1;
      return Promise.resolve({
        agentId: "property-agent-id",
        sessionId: "property-session-id",
        paneId: this.createdPaneId,
        occurrenceId: PROPERTY_OCCURRENCE_ID,
        startedState: "interactive_ready",
      });
    }
    if (startResponse === "busy") {
      return Promise.reject(Object.assign(new Error("property pane is busy"), {
        error: {
          code: "agent_pane_busy",
          message: "property pane is busy",
        },
      }));
    }
    if (startResponse === "throw") {
      throw new Error("property synchronous start failure");
    }
    if (startResponse === "hang") {
      return new Promise<StartedAgent>(() => undefined);
    }
    if (startResponse.agentPresent === false) {
      this.sawExplicitEmptyFailure = true;
    }
    const presenceField = startResponse.agentPresent === undefined
      ? {}
      : { agentPresent: startResponse.agentPresent };
    return Promise.reject(Object.assign(new Error("property name is taken"), {
      error: {
        code: "agent_name_taken",
        message: "property name is taken",
        ...presenceField,
      },
    }));
  }

  public closePane(nodeId: string, pane: CreatedPane): Promise<void> {
    assert.equal(nodeId, PROPERTY_MESSAGE.nodeId);
    const paneId = pane.paneId;
    assert.equal(paneId, this.createdPaneId);
    this.closeAttempts.push(paneId);
    if (this.scenario.closeResponse === "success") {
      this.closedPaneIds.push(paneId);
      return Promise.resolve();
    }
    if (this.scenario.closeResponse === "reject") {
      return Promise.reject(new Error("property close failure"));
    }
    return new Promise<void>(() => undefined);
  }
}

async function flushPropertyMicrotasks(): Promise<void> {
  for (let pass = 0; pass < 40; pass += 1) {
    await Promise.resolve();
  }
}

async function settleWithPropertyClock(
  responsePromise: Promise<ServerMessage>,
  fakeClock: PropertyFakeClock,
  maximumTimeMs: number,
): Promise<ServerMessage> {
  let response: ServerMessage | undefined;
  let responseError: unknown;
  let settled = false;
  void responsePromise.then(
    (value) => {
      response = value;
      settled = true;
    },
    (error: unknown) => {
      responseError = error;
      settled = true;
    },
  );
  while (!settled && fakeClock.nowMs <= maximumTimeMs) {
    await flushPropertyMicrotasks();
    if (!settled) {
      fakeClock.advance(1);
    }
  }
  await flushPropertyMicrotasks();
  if (responseError !== undefined) {
    if (responseError instanceof Error) {
      throw responseError;
    }
    throw new Error("property handler failed with a non-Error rejection");
  }
  if (response === undefined) {
    throw new Error(`handler remained pending at ${fakeClock.nowMs}ms`);
  }
  return response;
}

function startResponseArbitrary(): fc.Arbitrary<StartResponse> {
  return fc.oneof(
    fc.constant<StartResponse>("started"),
    fc.constant<StartResponse>("busy"),
    fc.constant<StartResponse>("throw"),
    fc.constant<StartResponse>("hang"),
    fc.boolean().map((agentPresent): StartResponse => ({
      kind: "nameTaken",
      agentPresent,
    })),
    fc.constant<StartResponse>({ kind: "nameTaken", agentPresent: undefined }),
  );
}

const spawnScenarioArbitrary: fc.Arbitrary<SpawnScenario> = fc.record({
  startResponses: fc.array(startResponseArbitrary(), { minLength: 1, maxLength: 8 }),
  readinessResponse: fc.constantFrom<ReadinessResponse>("ready", "not-ready", "throw", "hang"),
  occupancyResponse: fc.constantFrom<OccupancyResponse>("empty", "occupied", "unknown", "throw", "hang"),
  closeResponse: fc.constantFrom<CloseResponse>("success", "reject", "hang"),
});

void test("property: every generated start and daemon failure respects the bounded cleanup invariant", async () => {
  await fc.assert(
    fc.asyncProperty(spawnScenarioArbitrary, async (scenario) => {
      const fakeClock = new PropertyFakeClock();
      const port = new FullBehaviorPropertyPort(scenario, fakeClock.clock);
      const diagnostics: string[] = [];
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
        machines: new PropertyMachineDirectory(),
        port,
        directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
        allowedKinds: ["codex"],
        startTimeoutMs: SPAWN_TIMEOUT_MS,
        readinessTimeoutMs: READINESS_TIMEOUT_MS,
        daemonCallTimeoutMs: DAEMON_CALL_TIMEOUT_MS,
        busyRetryBackoffMs: BUSY_RETRY_BACKOFF_MS,
        clock: fakeClock.clock,
        delay: fakeClock.delay,
        timer: fakeClock.timer,
        onDiagnostic: (diagnostic) => {
          diagnostics.push(diagnostic);
        },
      });

      const response = await settleWithPropertyClock(
        handler.handleClientMessage(PROPERTY_MESSAGE),
        fakeClock,
        SPAWN_TIMEOUT_MS + (DAEMON_CALL_TIMEOUT_MS * 2),
      );

      assert.equal(
        fakeClock.nowMs <= SPAWN_TIMEOUT_MS + (DAEMON_CALL_TIMEOUT_MS * 2),
        true,
        `settled at ${fakeClock.nowMs}ms`,
      );
      assert.equal(port.startSuccessCount <= 1, true);
      assert.equal(port.startTimes.every((startTime) => startTime < SPAWN_TIMEOUT_MS), true);
      assert.equal(port.closeAttempts.length <= 1, true);
      if (port.closeAttempts.length > 0) {
        const lastOccupancyStatus = port.occupancyStatuses.at(-1);
        assert.equal(
          port.sawExplicitEmptyFailure
            || lastOccupancyStatus === "empty",
          true,
          "closePane was called without absence evidence",
        );
      }
      if (port.closeAttempts.length > 0 && port.closedPaneIds.length === 0) {
        assert.equal(response.type, "error");
        // Test contract corrected because: CAI-2425 keeps daemon detail off the readiness-timeout
        // line, so a spawn that never reached start warns in plain words and logs the detail.
        if (port.startTimes.length === 0 && scenario.readinessResponse !== "throw") {
          assert.equal(response.message, "The shell on property-machine took too long to start. A pane may still be open.");
          assert.match(diagnostics.join("\n"), /close unconfirmed, pane property-created-pane is possibly live/u);
        } else {
          assert.match(response.message, /close unconfirmed, pane property-created-pane is possibly live/u);
        }
      }
      if (port.startSuccessCount === 1) {
        assert.equal(response.type, "agent.spawned");
      } else {
        assert.equal(response.type, "error");
      }
    }),
    { numRuns: 120 },
  );
});
