/**
 * Shared fixture for the kill tests. It drives the REAL feed consumer and the REAL lease registry,
 * because the pending-kill set, the reconnect decision table and the epoch fence are the things
 * under test; only the daemon socket is a double.
 */
import {
  FeedConsumer,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import {
  SessionKillHandler,
  type KillCloseOutcome,
  type KillCloseRequest,
  type KillDaemonPort,
} from "../src/kill/index.ts";
import type { AgentKillStalledMessage } from "@cairn/contract";

export const NODE_ID = "node-1";
export const OTHER_NODE_ID = "node-2";
export const KILL_DEADLINE_MS = 10_000;

export class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private eventListener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.eventListener = listener;
    this.lifecycle = lifecycle;
    return () => {
      if (this.eventListener === listener) {
        this.eventListener = undefined;
        this.lifecycle = undefined;
      }
    };
  }

  public open(generation?: number): void {
    this.requireLifecycle().open(generation);
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  public emit(event: RawFeedEvent): void {
    const listener = this.eventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no feed listener`);
    }
    listener(event);
  }

  public list(agents: readonly RawAgentSnapshot[]): void {
    this.emit({ event: "agent.list", agents });
  }

  public closePane(paneId: string, workspaceId = "workspace-1"): void {
    this.emit({ event: "pane.closed", data: { pane_id: paneId, workspace_id: workspaceId } });
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no feed lifecycle`);
    }
    return this.lifecycle;
  }
}

export function rawAgent(
  suffix: string,
  overrides: Partial<RawAgentSnapshot> = {},
): RawAgentSnapshot {
  return {
    terminal_id: `terminal-${suffix}`,
    agent_status: "idle",
    agent: "claude",
    name: `agent-${suffix}`,
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${suffix}`,
    },
    pane_id: `pane-${suffix}`,
    workspace_id: "workspace-1",
    ...overrides,
  };
}

/**
 * A record the consumer retains but never announces: it carries a session, so it is not a
 * starting row, but its status classifies as none, so the mapper produces no agent.state and no
 * subscriber has ever been told the row exists.
 */
export function unannouncedAgent(suffix: string): RawAgentSnapshot {
  return rawAgent(suffix, { agent_status: "unknown" });
}

export type CloseContext = Readonly<{
  request: KillCloseRequest;
  /**
   * Runs the admission and the write in the order the real client does. It returns the refusal
   * outcome when admission fails, and undefined once the write marker has been flipped.
   */
  attemptWrite(minimumWaitMs?: number): KillCloseOutcome | undefined;
}>;

export type CloseBehaviour = (context: CloseContext) => KillCloseOutcome | Promise<KillCloseOutcome>;

/** Accepts the close the way the daemon does: admit, write, then answer success. */
export const acceptClose: CloseBehaviour = (context) =>
  context.attemptWrite() ?? { kind: "accepted" };

export class FakeKillPort implements KillDaemonPort {
  public readonly requests: KillCloseRequest[] = [];
  public writeCount = 0;
  readonly #behaviours: CloseBehaviour[];
  readonly #fallback: CloseBehaviour;

  public constructor(behaviours: readonly CloseBehaviour[], fallback: CloseBehaviour = acceptClose) {
    this.#behaviours = [...behaviours];
    this.#fallback = fallback;
  }

  /** Queues one more behaviour, so a test can script a second close after the fixture exists. */
  public push(behaviour: CloseBehaviour): void {
    this.#behaviours.push(behaviour);
  }

  public async closePane(request: KillCloseRequest): Promise<KillCloseOutcome> {
    this.requests.push(request);
    const behaviour = this.#behaviours.shift() ?? this.#fallback;
    return await behaviour({
      request,
      attemptWrite: (minimumWaitMs) => {
        const verdict = request.admission.admit();
        if (verdict.kind !== "ok") {
          return { kind: "admission-refused", verdict, message: `refused: ${verdict.kind}` };
        }
        this.writeCount += 1;
        request.onWriteAttempted(minimumWaitMs);
        return undefined;
      },
    });
  }
}

type ScheduledKillTimer = { readonly callback: () => void; readonly dueAt: number; fired: boolean };

/** A clock the tests move by hand, so a deadline is exercised without waiting for one. */
export class ManualClock {
  #nowMs = 0;
  readonly #timers = new Set<ScheduledKillTimer>();

  public get nowMs(): number {
    return this.#nowMs;
  }

  public now = (): number => this.#nowMs;

  public schedule = (callback: () => void, delayMs: number): (() => void) => {
    const timer: ScheduledKillTimer = { callback, dueAt: this.#nowMs + delayMs, fired: false };
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  };

  public get armedTimerCount(): number {
    return this.#timers.size;
  }

  public advance(milliseconds: number): void {
    this.#nowMs += milliseconds;
    for (const timer of [...this.#timers]) {
      if (timer.dueAt <= this.#nowMs && !timer.fired) {
        this.#timers.delete(timer);
        timer.fired = true;
        timer.callback();
      }
    }
  }
}

export type KillFixture = Readonly<{
  source: ScriptedFeedSource;
  consumer: FeedConsumer;
  leases: LeaseRegistry;
  port: FakeKillPort;
  handler: SessionKillHandler;
  clock: ManualClock;
  published: AgentFeedMessage[];
  stalled: Array<{ ownerId: string; message: AgentKillStalledMessage }>;
  /** Sends the report for one request, recording the owner the way the controller's context does. */
  stalledSenderFor(ownerId: string): (message: AgentKillStalledMessage) => void;
  /** Every owner that claimed a lease here, so close can hand them all back. */
  leaseOwners: Set<string>;
  close(): void;
}>;

export function createKillFixture(options: Readonly<{
  behaviours?: readonly CloseBehaviour[];
  fallback?: CloseBehaviour;
  subscribe?: boolean;
}> = {}): KillFixture {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const port = new FakeKillPort(options.behaviours ?? [], options.fallback ?? acceptClose);
  const clock = new ManualClock();
  const published: AgentFeedMessage[] = [];
  const stalled: Array<{ ownerId: string; message: AgentKillStalledMessage }> = [];
  const leaseOwners = new Set<string>();
  // Subscription is explicit on the wire, so a fixture that leaves it off proves the correlated
  // result reaches a requester who never subscribed.
  const removeSubscription = options.subscribe === false
    ? undefined
    : consumer.subscribe((message) => published.push(message));
  const handler = new SessionKillHandler({
    feed: consumer,
    leases,
    port,
    deadlineMs: KILL_DEADLINE_MS,
    clock: clock.now,
    timer: clock.schedule,
  });
  return {
    source,
    consumer,
    leases,
    port,
    handler,
    clock,
    published,
    stalled,
    stalledSenderFor: (ownerId) => (message) => stalled.push({ ownerId, message }),
    leaseOwners,
    close: () => {
      removeSubscription?.();
      // A claimed lease arms a real expiry timer, and an unreleased one holds the event loop for
      // its whole TTL after the test has finished: 60s per file rather than 1s. Releasing here
      // cancels it, which is what the registry does on any release.
      for (const ownerId of leaseOwners) {
        leases.disconnect(ownerId);
      }
      consumer.close();
    },
  };
}

export function goneMessages(published: readonly AgentFeedMessage[]): AgentFeedMessage[] {
  return published.filter((entry) => entry.message.type === "agent.gone");
}

export type KillRequestOverrides = Partial<Readonly<{
  requestId: string;
  nodeId: string;
  sessionId: string;
  agentId: string;
  occurrenceId: string;
  paneId: string;
  epoch: number;
}>>;

/** Builds a well-formed request against the record the consumer currently retains. */
export function killRequestFor(
  consumer: FeedConsumer,
  agentId: string,
  epoch: number,
  overrides: KillRequestOverrides = {},
): {
  type: "agent.kill";
  requestId: string;
  nodeId: string;
  sessionId: string;
  agentId: string;
  occurrenceId: string;
  paneId: string;
  epoch: number;
} {
  const record = consumer.lookupKillTarget(NODE_ID, agentId);
  return {
    type: "agent.kill",
    requestId: "request-1",
    nodeId: NODE_ID,
    sessionId: record?.sessionId ?? "session-unknown",
    agentId,
    occurrenceId: record?.occurrenceId ?? "occurrence-unknown",
    paneId: record?.paneId ?? "pane-unknown",
    epoch,
    ...overrides,
  };
}

export function claimLease(fixture: KillFixture, sessionId: string, ownerId: string): number {
  fixture.leaseOwners.add(ownerId);
  const granted = fixture.leases.claim({ nodeId: NODE_ID, sessionId }, ownerId, `claim-${ownerId}`);
  if (granted.type !== "lease.granted") {
    throw new Error(`the claim for ${sessionId} was rejected`);
  }
  return granted.epoch;
}
