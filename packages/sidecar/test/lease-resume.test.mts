import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import {
  LEASE_RENEW_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
} from "@cairn/contract";
import {
  FeedConsumer,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
} from "../src/feed/index.ts";
import { LeaseRegistry, type LeaseCancel } from "../src/lease/index.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { OwnerIdentityRegistry } from "../src/handshake/owner-identity.ts";
import {
  FeedLeaseRouterController,
  MessageRouter,
  type RouterHandlerContext,
} from "../src/router/index.ts";
import {
  closeTestSidecar,
  closeWebSocket,
  openWebSocket,
  sidecarConfig,
  startHandshakeTestSidecar,
  TEST_OPERATOR_ACCESS,
  waitForTestCondition,
} from "./helpers.mts";

const NODE_ID = "node-lease-resume";
const SESSION_ID = "session-lease-resume";
const LEASE_KEY = { nodeId: NODE_ID, sessionId: SESSION_ID };
const RESUME_WINDOW_MS = 5_000;
const LEASE_TTL_MS = 30_000;
const LEASE_GRANTED_TYPE = "lease.granted";
const LEASE_RELEASED_TYPE = "lease.released";

class QuietFeedSource implements DaemonFeedSource {
  public readonly nodeId = NODE_ID;
  public readonly heartbeatIntervalMs = 10_000;
  #lifecycle: FeedSourceLifecycle | undefined;
  #listener: FeedEventListener | undefined;

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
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

  /** One agent on the session the lease key names, so a subscription has a roster to order. */
  public emitAgent(sessionId: string): void {
    this.#lifecycle?.open(1);
    this.#listener?.({
      event: "agent.list",
      agents: [{
        terminal_id: `terminal-${sessionId}`,
        agent_status: "working",
        agent: "codex",
        name: `agent-${sessionId}`,
        agent_session: {
          source: "herdr:codex",
          agent: "codex",
          kind: "id",
          value: sessionId,
        },
        pane_id: `pane-${sessionId}`,
        workspace_id: `workspace-${sessionId}`,
      }],
    });
  }
}

interface ScheduledWindow {
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class TestClock {
  public nowMs = 0;
  readonly #scheduled: ScheduledWindow[] = [];

  public readonly schedule = (delayMs: number, callback: () => void): LeaseCancel => {
    const scheduledWindow: ScheduledWindow = {
      dueAt: this.nowMs + delayMs,
      callback,
      cancelled: false,
      fired: false,
    };
    this.#scheduled.push(scheduledWindow);
    return () => {
      scheduledWindow.cancelled = true;
    };
  };

  public advanceBy(delayMs: number): void {
    this.nowMs += delayMs;
    for (;;) {
      const due = this.#scheduled.find(
        (scheduledWindow) =>
          !scheduledWindow.cancelled && !scheduledWindow.fired && scheduledWindow.dueAt <= this.nowMs,
      );
      if (due === undefined) {
        return;
      }
      due.fired = true;
      due.callback();
    }
  }
}

function createContext(ownerId: string, messages: ServerMessage[]): RouterHandlerContext {
  return {
    ownerId,
    nodeIdDefault: NODE_ID,
    version: PROTOCOL_VERSION_MAX,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: (message) => {
      messages.push(message);
      return Promise.resolve();
    },
    terminate: () => undefined,
  };
}

interface ResumeHarness {
  readonly feedSource: QuietFeedSource;
  readonly clock: TestClock;
  readonly leases: LeaseRegistry;
  readonly controller: FeedLeaseRouterController;
  readonly consumer: FeedConsumer;
  readonly leaseEvents: string[];
  close(): void;
}

function createResumeHarness(): ResumeHarness {
  const clock = new TestClock();
  const leases = new LeaseRegistry({
    ttlMs: LEASE_TTL_MS,
    clock: () => clock.nowMs,
    schedule: clock.schedule,
  });
  const leaseEvents: string[] = [];
  leases.onLeaseEvent((event) => {
    leaseEvents.push(event.kind === "released" ? `released:${event.reason}` : event.kind);
  });
  const feedSource = new QuietFeedSource();
  const consumer = new FeedConsumer([feedSource], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    leaseResumeWindowMs: RESUME_WINDOW_MS,
    ownerIdentityScheduler: clock.schedule,
  });
  return {
    feedSource,
    clock,
    leases,
    controller,
    consumer,
    leaseEvents,
    close: () => {
      controller.close();
      consumer.close();
    },
  };
}

function subscribeToFeed(
  controller: FeedLeaseRouterController,
  context: RouterHandlerContext,
  requestId: string,
): void {
  const disposition = controller.createDispositionTable()["agent.feed.subscribe"];
  if (disposition.kind !== "handler") {
    throw new Error("the feed subscription is not routed");
  }
  void disposition.handle({ type: "agent.feed.subscribe", requestId }, context);
}

void test("a connection presenting the same resume token inside the window keeps the lease it held", () => {
  const harness = createResumeHarness();
  try {
    const firstIdentity = harness.controller.resolveIdentity(undefined);
    const firstOwnerId = firstIdentity.ownerId;
    const firstMessages: ServerMessage[] = [];
    const firstContext = createContext(firstOwnerId, firstMessages);
    harness.controller.openConnection(firstContext);
    harness.leases.claim(LEASE_KEY, firstOwnerId, "claim-1");
    harness.controller.closeConnection(firstContext);

    harness.clock.advanceBy(RESUME_WINDOW_MS - 1);
    assert.deepEqual(harness.leaseEvents, ["granted"]);

    const resumedIdentity = harness.controller.resolveIdentity(firstIdentity.resumeToken);
    assert.equal(resumedIdentity.ownerId, firstOwnerId);
    assert.equal(resumedIdentity.resumeToken, firstIdentity.resumeToken);
    const resumedMessages: ServerMessage[] = [];
    const resumedContext = createContext(resumedIdentity.ownerId, resumedMessages);
    harness.controller.openConnection(resumedContext);
    subscribeToFeed(harness.controller, resumedContext, "feed-resume");

    const replayedGrants = resumedMessages.filter(
      (message) => message.type === LEASE_GRANTED_TYPE,
    );
    assert.equal(replayedGrants.length, 1);
    const replayedGrant = replayedGrants[0];
    assert.ok(replayedGrant !== undefined && replayedGrant.type === LEASE_GRANTED_TYPE);
    assert.equal(replayedGrant.ownerId, firstOwnerId);
    assert.equal(replayedGrant.epoch, 1);
    assert.equal(replayedGrant.nodeId, NODE_ID);

    // Past the original window with the resumed connection live: nothing is released.
    harness.clock.advanceBy(RESUME_WINDOW_MS * 2);
    assert.deepEqual(harness.leaseEvents, ["granted"]);
    assert.ok(harness.leases.authorizeInput(LEASE_KEY, firstOwnerId, 1).ok);
  } finally {
    harness.close();
  }
});

void test("the lease is released as a disconnect when the resume window passes with nobody claiming it", () => {
  const harness = createResumeHarness();
  try {
    const firstIdentity = harness.controller.resolveIdentity(undefined);
    const firstOwnerId = firstIdentity.ownerId;
    const firstContext = createContext(firstOwnerId, []);
    harness.controller.openConnection(firstContext);
    harness.leases.claim(LEASE_KEY, firstOwnerId, "claim-1");

    const observerOwnerId = harness.controller.resolveIdentity(undefined).ownerId;
    const observerMessages: ServerMessage[] = [];
    const observerContext = createContext(observerOwnerId, observerMessages);
    harness.controller.openConnection(observerContext);

    harness.controller.closeConnection(firstContext);
    harness.clock.advanceBy(RESUME_WINDOW_MS);

    assert.deepEqual(harness.leaseEvents, ["granted", "released:disconnected"]);
    const released = observerMessages.filter((message) => message.type === LEASE_RELEASED_TYPE);
    assert.equal(released.length, 1);
    const releasedFrame = released[0];
    assert.ok(releasedFrame !== undefined && releasedFrame.type === LEASE_RELEASED_TYPE);
    assert.equal(releasedFrame.reason, "disconnected");

    const staleIdentity = harness.controller.resolveIdentity(firstIdentity.resumeToken);
    assert.notEqual(staleIdentity.ownerId, firstOwnerId);
    assert.notEqual(staleIdentity.resumeToken, firstIdentity.resumeToken);
  } finally {
    harness.close();
  }
});

void test("a hello presenting a resume token is acknowledged with that identity, over a real socket", async () => {
  const identities = new OwnerIdentityRegistry({
    resumeWindowMs: RESUME_WINDOW_MS,
    onResumeWindowClosed: () => undefined,
  });
  const presentedTokens: (string | undefined)[] = [];
  const handle = await startHandshakeTestSidecar(sidecarConfig(), {
    resolveIdentity: (presentedResumeToken) => {
      presentedTokens.push(presentedResumeToken);
      return identities.resolveIdentity(presentedResumeToken);
    },
  });
  try {
    const firstSocket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
    let issued;
    try {
      issued = await runClientHello(firstSocket, {
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        timeoutMilliseconds: 2_000,
        requestId: "hello-first",
      });
      assert.ok(issued.resumeToken !== undefined && issued.resumeToken.length >= 32);
      assert.notEqual(issued.resumeToken, issued.ownerId);
    } finally {
      await closeWebSocket(firstSocket);
    }

    const resumingSocket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
    try {
      const resumed = await runClientHello(resumingSocket, {
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        timeoutMilliseconds: 2_000,
        requestId: "hello-resume",
        resumeToken: issued.resumeToken,
      });
      assert.equal(resumed.ownerId, issued.ownerId);
      assert.equal(resumed.resumeToken, issued.resumeToken);
    } finally {
      await closeWebSocket(resumingSocket);
    }

    // The same socket presenting the public owner id instead is a new visitor.
    const copierSocket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
    try {
      const copier = await runClientHello(copierSocket, {
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        timeoutMilliseconds: 2_000,
        requestId: "hello-copier",
        resumeToken: issued.ownerId,
      });
      assert.notEqual(copier.ownerId, issued.ownerId);
    } finally {
      await closeWebSocket(copierSocket);
    }
    assert.deepEqual(presentedTokens, [undefined, issued.resumeToken, issued.ownerId]);
  } finally {
    identities.close();
    await closeTestSidecar(handle);
  }
});

void test("an owner id copied out of a broadcast lease frame does not resume that identity", () => {
  const harness = createResumeHarness();
  try {
    const holderOwnerId = harness.controller.resolveIdentity(undefined).ownerId;
    const holderContext = createContext(holderOwnerId, []);
    harness.controller.openConnection(holderContext);

    const bystanderMessages: ServerMessage[] = [];
    const bystanderOwnerId = harness.controller.resolveIdentity(undefined).ownerId;
    const bystanderContext = createContext(bystanderOwnerId, bystanderMessages);
    harness.controller.openConnection(bystanderContext);
    subscribeToFeed(harness.controller, bystanderContext, "feed-bystander");

    harness.leases.claim(LEASE_KEY, holderOwnerId, "claim-1");

    // The control: the bystander really can read the holder's owner id off the wire, so the
    // refusal below is about the credential and not about the id being unavailable.
    const observedGrant = bystanderMessages.find(
      (message) => message.type === LEASE_GRANTED_TYPE,
    );
    assert.ok(observedGrant !== undefined && observedGrant.type === LEASE_GRANTED_TYPE);
    assert.equal(observedGrant.ownerId, holderOwnerId);

    const copiedOwnerId = observedGrant.ownerId;
    const resolvedForCopier = harness.controller.resolveIdentity(copiedOwnerId);
    assert.notEqual(
      resolvedForCopier.ownerId,
      holderOwnerId,
      "a connection presenting the holder's public owner id was given that identity",
    );
    assert.equal(
      harness.leases.authorizeInput(LEASE_KEY, resolvedForCopier.ownerId, 1).ok,
      false,
      "the copier's identity authorizes the holder's lease",
    );
  } finally {
    harness.close();
  }
});

void test("no frame the server sends carries the resume token except the hello acknowledgement", async () => {
  const clock = new TestClock();
  const leases = new LeaseRegistry({
    ttlMs: LEASE_TTL_MS,
    clock: () => clock.nowMs,
    schedule: clock.schedule,
    onListenerError: () => undefined,
  });
  const consumer = new FeedConsumer([new QuietFeedSource()], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    leaseResumeWindowMs: RESUME_WINDOW_MS,
    ownerIdentityScheduler: clock.schedule,
  });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(),
    nodeIdDefault: NODE_ID,
    diagnostics: () => undefined,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
  const handle = await startHandshakeTestSidecar(sidecarConfig(), {
    resolveIdentity: (presentedResumeToken) => controller.resolveIdentity(presentedResumeToken),
    // Pin authorization here so the real socket still issues and resumes anonymous wire identities.
    onConnection: (connection) => router.onConnection({
      ...connection, inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS, peerCapabilities: [LEASE_RENEW_CAPABILITY],
    }),
  });
  try {
    const holderSocket = await openWebSocket(handle, [SIDECAR_AUTH_SUBPROTOCOL]);
    const receivedFrames: string[] = [];
    let acknowledgementFrame = "";
    holderSocket.on("message", (data: unknown) => {
      const frame = String(data);
      if (frame.includes('"hello.ack"')) {
        acknowledgementFrame = frame;
        return;
      }
      receivedFrames.push(frame);
    });
    try {
      const identity = await runClientHello(holderSocket, {
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [LEASE_RENEW_CAPABILITY],
        timeoutMilliseconds: 2_000,
        requestId: "hello-wire-grep",
      });
      const resumeToken = identity.resumeToken;
      assert.ok(resumeToken !== undefined);

      holderSocket.send(JSON.stringify({
        type: "agent.feed.subscribe",
        requestId: "feed-wire-grep",
      }));
      holderSocket.send(JSON.stringify({
        type: "lease.claim",
        requestId: "claim-wire-grep",
        nodeId: NODE_ID,
        sessionId: SESSION_ID,
      }));
      await waitForTestCondition(
        () => receivedFrames.some((frame) => frame.includes(LEASE_GRANTED_TYPE)),
        "the lease grant frame",
      );
      // A second subscription replays the held lease, which is the frame most likely to leak it.
      holderSocket.send(JSON.stringify({
        type: "agent.feed.subscribe",
        requestId: "feed-wire-grep-replay",
      }));
      await waitForTestCondition(
        () => receivedFrames.filter((frame) => frame.includes(LEASE_GRANTED_TYPE)).length >= 2,
        "the replayed lease grant frame",
      );

      // The control: the grep is looking for a string that is genuinely on this wire, in the one
      // frame that is allowed to carry it. Without this, an empty haystack would read clean.
      assert.ok(acknowledgementFrame.includes(resumeToken));
      assert.ok(receivedFrames.length > 0);
      const leakingFrames = receivedFrames.filter((frame) => frame.includes(resumeToken));
      assert.deepEqual(leakingFrames, []);
      // The public owner id is on the wire, which is why it cannot also be the credential.
      assert.ok(receivedFrames.some((frame) => frame.includes(identity.ownerId)));
    } finally {
      await closeWebSocket(holderSocket);
    }
  } finally {
    router.close();
    controller.close();
    consumer.close();
    await closeTestSidecar(handle);
  }
});
