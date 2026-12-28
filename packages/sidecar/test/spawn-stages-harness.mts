import type { AgentSpawnDeliveredMessage, AgentSpawnMessage, ServerMessage } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { SpawnHandler, type SpawnClock, type SpawnDelay, type SpawnTimer } from "../src/spawn/index.ts";
import { spawnHarness, SPAWN_NODE_ID, type SpawnHarness } from "./fleet-spawn-harness.mts";

export const STAGE_START_TIMEOUT_MS = 1_000;

export const STAGE_SPAWN_MESSAGE: AgentSpawnMessage = {
  type: "agent.spawn",
  requestId: "stage-request",
  nodeId: SPAWN_NODE_ID,
  name: "agent-one",
  kind: "codex",
  workingDirectory: "/repo",
  parentAgentId: null,
};

type ScheduledTimer = { dueMs: number; callback: () => void; cancelled: boolean };

/** One clock for the handler and the remote port, stepped by the test and never by real time. */
export class SteppedClock {
  public nowMs = 0;
  public readonly clock: SpawnClock = () => this.nowMs;
  public readonly delay: SpawnDelay = async (delayMs) => {
    this.advance(delayMs);
    await Promise.resolve();
  };
  public readonly timer: SpawnTimer = (callback, delayMs) => {
    const scheduled: ScheduledTimer = { dueMs: this.nowMs + delayMs, callback, cancelled: false };
    this.scheduled.push(scheduled);
    this.runDue();
    return () => {
      scheduled.cancelled = true;
    };
  };
  private readonly scheduled: ScheduledTimer[] = [];

  public advance(delayMs: number): void {
    this.nowMs += delayMs;
    this.runDue();
  }

  private runDue(): void {
    for (;;) {
      const due = this.scheduled.find((entry) => !entry.cancelled && entry.dueMs <= this.nowMs);
      if (due === undefined) {
        return;
      }
      due.cancelled = true;
      due.callback();
    }
  }
}

export type StageRun = Readonly<{
  clock: SteppedClock;
  harness: SpawnHarness;
  delivered: AgentSpawnDeliveredMessage[];
  /** Every frame in the order the browser would receive it, the final reply last once settled. */
  frames: ServerMessage[];
  settled: () => ServerMessage | undefined;
  finished: Promise<ServerMessage>;
  emit: (overrides?: Partial<RawAgentSnapshot>, occurrenceId?: string) => void;
}>;

/** Lets every already-queued promise continuation run; it waits on the event loop, not a clock. */
export async function drainMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function startStageRun(configure?: (harness: SpawnHarness) => void,
  options: Partial<ConstructorParameters<typeof SpawnHandler>[0]> = {}): Promise<StageRun> {
  const clock = new SteppedClock();
  const harness = spawnHarness(SPAWN_NODE_ID, { clock: clock.clock, timer: clock.timer });
  configure?.(harness);
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: STAGE_START_TIMEOUT_MS,
    readinessTimeoutMs: 500,
    daemonCallTimeoutMs: 100,
    clock: clock.clock,
    delay: clock.delay,
    timer: clock.timer,
    ...options,
  });
  const delivered: AgentSpawnDeliveredMessage[] = [];
  const frames: ServerMessage[] = [];
  let finalMessage: ServerMessage | undefined;
  const finished = handler.handleClientMessage(
    STAGE_SPAWN_MESSAGE,
    { ownerId: "spawn-owner" },
    (message) => {
      delivered.push(message);
      frames.push(message);
    },
  ).then((message) => {
    finalMessage = message;
    frames.push(message);
    return message;
  });
  await drainMicrotasks();
  return {
    clock,
    harness,
    delivered,
    frames,
    settled: () => finalMessage,
    finished,
    emit: (overrides, occurrenceId) => {
      harness.records.emit(harness.observation(overrides, occurrenceId));
    },
  };
}

/** A record the feed would show once the agent itself is up: its session and a working state. */
export const SESSION_RECORD: Partial<RawAgentSnapshot> = {
  interactive_ready: false,
  agent_status: "working",
  agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "session-1" },
};

/** The same pane before the agent shows anything the feed can qualify as started. */
export const NOT_STARTED_RECORD: Partial<RawAgentSnapshot> = {
  interactive_ready: false,
  agent_status: "idle",
};
