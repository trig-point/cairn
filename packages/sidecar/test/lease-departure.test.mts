import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import { LEASE_RENEW_CAPABILITY, PROTOCOL_VERSION_MAX } from "@cairn/contract";
import {
  FeedConsumer,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
} from "../src/feed/index.ts";
import { LeaseRegistry, type LeaseCancel } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";

const NODE_ID = "node-lease-departure";
const LEASE_TTL_MS = 60_000;
const OLD_SESSION = "session-before-clear";
const NEW_SESSION = "session-after-clear";

type RosterAgent = Readonly<{ terminal: string; session: string | undefined }>;

class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId = NODE_ID;
  public readonly heartbeatIntervalMs = 10_000;
  #lifecycle: FeedSourceLifecycle | undefined;
  #listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.#listener = listener;
    this.#lifecycle = lifecycle;
    return () => {
      this.#lifecycle = undefined;
      this.#listener = undefined;
    };
  }

  public open(): void {
    this.#lifecycle?.open(1);
  }

  public drop(): void {
    this.#lifecycle?.closed("upstream reconnecting");
  }

  public list(agents: readonly RosterAgent[]): void {
    this.#listener?.({
      event: "agent.list",
      agents: agents.map((agent) => ({
        terminal_id: agent.terminal,
        agent_status: "working",
        agent: "claude",
        name: `agent-${agent.terminal}`,
        ...(agent.session === undefined
          ? {}
          : {
              agent_session: {
                source: "herdr:claude",
                agent: "claude",
                kind: "id",
                value: agent.session,
              },
            }),
        pane_id: `pane-${agent.terminal}`,
        workspace_id: `workspace-${agent.terminal}`,
      })),
    });
  }

  public closePane(terminal: string): void {
    this.#listener?.({
      event: "pane.closed",
      data: { pane_id: `pane-${terminal}`, workspace_id: `workspace-${terminal}` },
    });
  }
}

interface ScheduledExpiry {
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class SteppedClock {
  public nowMs = 0;
  readonly #scheduled: ScheduledExpiry[] = [];

  public readonly schedule = (delayMs: number, callback: () => void): LeaseCancel => {
    const scheduledExpiry: ScheduledExpiry = {
      dueAt: this.nowMs + delayMs,
      callback,
      cancelled: false,
      fired: false,
    };
    this.#scheduled.push(scheduledExpiry);
    return () => {
      scheduledExpiry.cancelled = true;
    };
  };

  public advanceBy(delayMs: number): void {
    this.nowMs += delayMs;
    for (;;) {
      const due = this.#scheduled.find((scheduledExpiry) => (
        !scheduledExpiry.cancelled && !scheduledExpiry.fired && scheduledExpiry.dueAt <= this.nowMs
      ));
      if (due === undefined) {
        return;
      }
      due.fired = true;
      due.callback();
    }
  }
}

interface Connection {
  readonly ownerId: string;
  readonly context: RouterHandlerContext;
  readonly messages: ServerMessage[];
}

interface DepartureHarness {
  readonly source: ScriptedFeedSource;
  readonly clock: SteppedClock;
  readonly leases: LeaseRegistry;
  readonly controller: FeedLeaseRouterController;
  readonly connect: () => Connection;
  readonly subscribe: (connection: Connection) => void;
  readonly claim: (connection: Connection, target: Readonly<{ sessionId: string } | { occurrenceId: string }>) => ServerMessage | undefined;
  readonly close: () => void;
}

function openHarness(): DepartureHarness {
  const clock = new SteppedClock();
  const leases = new LeaseRegistry({
    ttlMs: LEASE_TTL_MS,
    clock: () => clock.nowMs,
    schedule: clock.schedule,
  });
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined);
  const dispositions = controller.createDispositionTable();
  let requestCounter = 0;
  return {
    source,
    clock,
    leases,
    controller,
    connect: () => {
      const ownerId = controller.resolveIdentity(undefined).ownerId;
      const messages: ServerMessage[] = [];
      const context: RouterHandlerContext = {
        ownerId,
        inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
        nodeIdDefault: NODE_ID,
        version: PROTOCOL_VERSION_MAX,
        peerCapabilities: [LEASE_RENEW_CAPABILITY],
        send: (message) => messages.push(message),
        sendWithCompletion: (message) => {
          messages.push(message);
          return Promise.resolve();
        },
        terminate: () => undefined,
      };
      controller.openConnection(context);
      return { ownerId, context, messages };
    },
    subscribe: (connection) => {
      const disposition = dispositions["agent.feed.subscribe"];
      assert.equal(disposition.kind, "handler");
      if (disposition.kind === "handler") {
        void disposition.handle({ type: "agent.feed.subscribe", requestId: "feed" }, connection.context);
      }
    },
    claim: (connection, target) => {
      const disposition = dispositions["lease.claim"];
      if (disposition.kind !== "handler") {
        throw new Error("lease.claim is not routed");
      }
      requestCounter += 1;
      const requestId = `claim-${String(requestCounter)}`;
      void disposition.handle({ type: "lease.claim", requestId, nodeId: NODE_ID, ...target }, connection.context);
      return connection.messages.find((message) => "requestId" in message && message.requestId === requestId);
    },
    close: () => {
      controller.close();
      consumer.close();
    },
  };
}

function heldSessionIds(leases: LeaseRegistry): string[] {
  return leases.heldLeases().map((heldLease) => heldLease.key.sessionId);
}

function releasesOf(connection: Connection, sessionId: string): ServerMessage[] {
  return connection.messages.filter((message) => (
    message.type === "lease.released" && "sessionId" in message && message.sessionId === sessionId
  ));
}

function replayedGrants(connection: Connection): string[] {
  return connection.messages
    .filter((message) => message.type === "lease.granted" && message.requestId === "lease-replay")
    .map((message) => ("sessionId" in message ? String(message.sessionId) : "occurrence"));
}

const SESSION_ENDINGS: ReadonlyArray<Readonly<{ name: string; end: (source: ScriptedFeedSource) => void }>> = [
  { name: "a /clear replacing the session", end: (source) => source.list([{ terminal: "terminal-a", session: NEW_SESSION }]) },
  { name: "the agent leaving the roster", end: (source) => source.list([]) },
  { name: "the pane closing", end: (source) => source.closePane("terminal-a") },
];

for (const ending of SESSION_ENDINGS) {
  void test(`a lease claimed directly on a session ends with ${ending.name}, and the holder is told`, () => {
    const harness = openHarness();
    try {
      harness.source.open();
      harness.source.list([{ terminal: "terminal-a", session: OLD_SESSION }]);
      const holder = harness.connect();
      const observer = harness.connect();
      harness.subscribe(holder);
      harness.subscribe(observer);
      assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");

      ending.end(harness.source);

      assert.deepEqual(heldSessionIds(harness.leases), []);
      assert.equal(releasesOf(holder, OLD_SESSION).length, 1, "the holder was not told its hold ended");
      assert.equal(releasesOf(observer, OLD_SESSION).length, 1, "another connection was not told");
      const freshPage = harness.connect();
      harness.subscribe(freshPage);
      assert.deepEqual(replayedGrants(freshPage), [], "a fresh page was replayed the departed hold");
    } finally {
      harness.close();
    }
  });
}

void test("a stale renewal and a fresh claim on a departed session are refused, and no hold returns past its expiry", () => {
  const harness = openHarness();
  try {
    harness.source.open();
    harness.source.list([{ terminal: "terminal-a", session: OLD_SESSION }]);
    const holder = harness.connect();
    const other = harness.connect();
    assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");
    harness.source.list([{ terminal: "terminal-a", session: NEW_SESSION }]);

    const staleRenewal = harness.claim(holder, { sessionId: OLD_SESSION });
    const freshClaim = harness.claim(other, { sessionId: OLD_SESSION });
    harness.clock.advanceBy(LEASE_TTL_MS * 2);

    assert.equal(staleRenewal?.type, "lease.rejected");
    assert.equal(staleRenewal?.type === "lease.rejected" ? staleRenewal.reason : undefined, "no-lease");
    assert.equal(freshClaim?.type, "lease.rejected");
    assert.deepEqual(heldSessionIds(harness.leases), []);
    // The old hold is not moved: the successor session is free for whoever claims it.
    assert.equal(harness.claim(other, { sessionId: NEW_SESSION })?.type, "lease.granted");
  } finally {
    harness.close();
  }
});

void test("a hold survives the feed dropping and reopening when the returning roster still lists it", () => {
  const harness = openHarness();
  try {
    harness.source.open();
    harness.source.list([{ terminal: "terminal-a", session: OLD_SESSION }]);
    const holder = harness.connect();
    harness.subscribe(holder);
    assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");

    harness.source.drop();
    assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");
    harness.source.open();
    // Feed available with no roster yet is not a completed roster, so nothing is judged absent.
    assert.deepEqual(heldSessionIds(harness.leases), [OLD_SESSION]);
    assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");
    harness.source.list([{ terminal: "terminal-a", session: OLD_SESSION }]);

    assert.deepEqual(heldSessionIds(harness.leases), [OLD_SESSION]);
    assert.equal(harness.claim(holder, { sessionId: OLD_SESSION })?.type, "lease.granted");
    assert.deepEqual(releasesOf(holder, OLD_SESSION), []);
  } finally {
    harness.close();
  }
});
