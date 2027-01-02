import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import type { AgentStateMessage, ClientMessage, ServerMessage, TranscriptPageMessage } from "@cairn/contract";
import { isValidAgentName } from "@cairn/contract";
import { FEED_LOST_BEFORE_KILL_WRITE, GATEWAY_UNREACHABLE_FAILURE, GEMINI_REFUSED_FAILURE, GEMINI_UNCONFIRMED_FAILURE, STARTUP_SCREEN_LINES } from "@cairn/sidecar";
import { checkPlaneAgent, currentTarget, planeAgentCheckName, replyReadFailure } from "../src/setup-plane-agent.ts";
import { openPlaneConnection, type OpenPlaneConnection } from "@cairn/host-service/plane-client";
import { REMOTE_NODE, startFakePlane, type FakePlane, type FakePlaneOptions } from "./support/setup-plane.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { INPUT_READING_WAIT_MILLISECONDS } from "../src/setup-plane-input.ts";
import { parseSetupPlaneReport } from "../src/setup-final-types.ts";
import { startRefusalFault } from "../src/setup-check-fault.ts";

const INPUT = { machine: REMOTE_NODE, kind: "codex", workingDirectory: "C:/cairn" } as const;
const NONCE = "test-unique";
const MARKER = `CAIRN_CHECK_${NONCE}`;
const SOCKET_TEST = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const GONE = { type: "agent.gone", nodeId: INPUT.machine, agentId: "agent-lane", occurrenceId: "occurrence-lane",
  sessionId: "session-lane", paneId: "w9:p1", reason: "pane-closed" } as const;
function observeStartupReads() {
  const listeners: Array<() => void> = [];
  const open: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await openPlaneConnection(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      const result = match(message);
      if (result !== undefined && "requestId" in message && typeof message.requestId === "string"
        && message.requestId.startsWith("setup-startup-screen-")) listeners.shift()?.();
      return result;
    }, waitSignal, fromIndex) };
  };
  return { open, next: () => new Promise<void>(resolve => { listeners.push(resolve); }) };
}
type Item = TranscriptPageMessage["items"][number];
function reply(overrides: Partial<Extract<Item, { kind: "agent" | "you" }>> = {}): Item {
  return { itemId: "answer", revision: 0, recordedAt: null, kind: "agent", text: MARKER,
    clip: { clipped: false }, abandoned: false, ...overrides };
}
type World = Readonly<{ plane: FakePlane; runtime: Parameters<typeof checkPlaneAgent>[2] }>;
async function withPlane(options: Partial<FakePlaneOptions>, body: (world: World) => Promise<void>): Promise<void> {
  const plane = await startFakePlane({ statuses: [{ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available",
    launchModels: { claude: ["claude-haiku-5-5"], codex: ["gpt-6-luna"], gemini: ["gemini-4-hydrogen"] } }],
    transcript: { items: [reply()] }, ...options });
  try { await body({ plane, runtime: { nonce: () => NONCE, signal: AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS),
      loadEndpoint: () => Promise.resolve(plane.endpoint), pause: () => Promise.reject(new Error("No exact assistant reply")) } });
  } finally { await plane.close(); }
}
function failure(result: Awaited<ReturnType<typeof checkPlaneAgent>>, stage: string, reason: string): void {
  assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.stage, stage, result.reason);
  assert.ok(result.reason?.startsWith(`${INPUT.machine} ${INPUT.kind} ${stage}:`), result.reason); assert.ok(result.reason?.includes(reason), result.reason);
}
function kills(plane: FakePlane): Extract<ClientMessage, { type: "agent.kill" }>[] { return plane.received.filter(message => message.type === "agent.kill"); }
function releases(plane: FakePlane): ClientMessage[] { return plane.received.filter(message => message.type === "lease.release" && message.requestId.startsWith("check-release")); }
function markers(plane: FakePlane): ClientMessage[] { return plane.received.filter(message => message.type === "session.prompt" && message.requestId === "setup-check-prompt"); }

void test("setup checks pin each cheap model and effort", SOCKET_TEST, async context => {
  for (const [kind, model] of [["claude", "claude-haiku-5-5"], ["codex", "gpt-6-luna"], ["gemini", "gemini-4-hydrogen"]] as const) {
    await context.test(kind, async () => withPlane({}, async ({ plane, runtime }) => {
      await checkPlaneAgent({ ...INPUT, kind }, {}, runtime);
      const spawn = plane.received.find(message => message.type === "agent.spawn");
      assert.ok(spawn?.type === "agent.spawn");
      assert.deepEqual([spawn.model, spawn.effort], [model, "low"]);
    }));
  }
});

void test("setup checks start when models are unreported and refuse unavailable models", SOCKET_TEST, async context => {
  for (const launchModels of [{ codex: ["gpt-6.1-terra"] }, undefined]) {
    await context.test(launchModels === undefined ? "unreported" : "unavailable", async () => withPlane({ statuses: [{ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available",
      ...(launchModels === undefined ? {} : { launchModels }) }] }, async ({ plane, runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, runtime);
      const spawn = plane.received.find(message => message.type === "agent.spawn");
      if (launchModels === undefined) {
        assert.equal(result.ok, true, result.reason);
        assert.deepEqual([spawn?.model, spawn?.effort], ["gpt-6-luna", "low"]);
      } else {
        assert.equal(result.code, "check-model-unavailable");
        assert.equal(result.reason, `${INPUT.machine} codex start: gpt-6-luna is not available on ${INPUT.machine}. Update codex on ${INPUT.machine}, then restart Cairn there.`);
        assert.equal(spawn, undefined);
      }
    }));
  }
});
function observeClaimRefusal(refused: PromiseWithResolvers<void>): OpenPlaneConnection {
  return async (endpoint, signal) => {
    const connection = await openPlaneConnection(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      const result = match(message);
      if ((message.type === "error" || message.type === "lease.rejected") && message.requestId?.startsWith("check-lease") === true) refused.resolve();
      return result;
    }, waitSignal, fromIndex) };
  };
}

void test("a reply deadline keeps its original error as the cause", SOCKET_TEST, async () => {
  await withPlane({}, async ({ plane, runtime }) => {
    const connection = await openPlaneConnection(plane.endpoint, runtime.signal!);
    try {
      const original = new Error("original reply failure");
      const deadline = AbortSignal.abort(original);
      for (const disconnected of [false, true]) {
        const failure = replyReadFailure(original, deadline, "read failed", disconnected, connection, GONE);
        assert.ok(failure instanceof Error);
        assert.equal(failure.cause, original);
      }
    } finally { connection.close(); }
  });
});

void test("a reconnected occurrence must match the agent, pane and session", SOCKET_TEST, async () => {
  await withPlane({}, async ({ plane, runtime }) => {
    const connection = await openPlaneConnection(plane.endpoint, runtime.signal!);
    try {
      plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "waiting" });
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
      for (const [field, value] of [["agentId", "another-agent"], ["paneId", "another-pane"], ["sessionId", "another-session"]] as const) {
        const occurrenceId = `unmatched-${field}`;
        plane.broadcast({ ...GONE, type: "agent.state", occurrenceId, name: planeAgentCheckName(NONCE),
          parentAgentId: null, questionId: null, state: "waiting", [field]: value });
        await connection.waitFor(message => message.type === "agent.state" && message.occurrenceId === occurrenceId ? true : undefined, runtime.signal!);
        assert.equal(currentTarget(connection, GONE).occurrenceId, GONE.occurrenceId, field);
      }
    } finally { connection.close(); }
  });
});

void test("a reply read waits through a machine disconnect and resumes the check", SOCKET_TEST, async () => {
  let markerSent = false;
  let disconnected = false;
  let waits = 0;
  await withPlane({ onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true; },
    requestReplies: message => {
      if (message.type !== "transcript.read" || !markerSent || disconnected) return undefined;
      disconnected = true;
      return [{ type: "error", requestId: message.requestId, code: "machine-not-connected", message: "Machine is not connected." }];
    } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, pause: () => { waits += 1; return Promise.resolve(); } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(waits, 1);
    assert.equal(kills(plane).length, 1);
  });
});

for (const stage of ["reply", "kill"] as const) {
  void test(`a machine disconnect at the agent deadline stays named during ${stage}`, SOCKET_TEST, async () => {
    const clock = new SteppedClock();
    let markerSent = false;
    let disconnected = false;
    await withPlane({ onRequest: message => {
      if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true;
    }, requestReplies: message => {
      const reading = stage === "reply" && markerSent && message.type === "transcript.read";
      const claiming = stage === "kill" && message.type === "lease.claim" && message.requestId.startsWith("check-lease");
      if (disconnected || (!reading && !claiming)) return undefined;
      disconnected = true;
      return [{ type: "error", requestId: message.requestId, code: "machine-not-connected", message: "Machine is not connected." }];
    } }, async ({ runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, { ...runtime, agentClock: clock, pause: () => {
        if (!disconnected) return Promise.resolve();
        clock.step();
        return Promise.reject(new Error("The agent deadline passed."));
      } });
      assert.equal(result.stage, stage);
      assert.equal(result.code, "machine-not-connected");
      assert.match(result.reason ?? "", /Machine linux-member is not connected\./u);
    });
  });
}

void test("a terminal read waits through a machine disconnect and resumes the check", SOCKET_TEST, async () => {
  let markerSent = false;
  let refused = false;
  await withPlane({ onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true; },
    requestReplies: message => {
      if (message.type !== "pane.recent.read" || !markerSent || refused) return undefined;
      refused = true;
      return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }];
    } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, pause: () => Promise.resolve() });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "pane.recent.read" && message.requestId === "setup-check-read").length, 2);
  });
});

void test("a terminal read deadline names the disconnected machine and agent", SOCKET_TEST, async () => {
  const deadline = new AbortController();
  let markerSent = false;
  let reads = 0;
  await withPlane({ onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true; },
    requestReplies: message => {
      if (message.type !== "pane.recent.read" || !markerSent) return undefined;
      reads += 1;
      if (reads === 1) return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }];
      deadline.abort(new Error("terminal deadline"));
      return [];
    } }, async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: deadline.signal, pause: () => Promise.resolve() });
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /not connected/u);
    assert.ok(result.reason?.includes(result.name), result.reason);
  });
});

void test("a reconnected agent that exits before its reply fails the check", SOCKET_TEST, async () => {
  let markerSent = false;
  let departed = false;
  let plane!: FakePlane;
  await withPlane({ onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true; },
    requestReplies: message => {
      if (message.type !== "transcript.read" || !markerSent || departed) return undefined;
      departed = true;
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
      plane.broadcast({ ...GONE, type: "agent.state", occurrenceId: "occurrence-resumed", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: null, state: "waiting" });
      plane.broadcast({ ...GONE, occurrenceId: "occurrence-resumed" });
      return undefined;
    } }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent(INPUT, {}, world.runtime);
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /Agent exited before replying/u);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 0);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup skips the lease when the check agent already exited", SOCKET_TEST, async () => {
  await withPlane({ briefTranscript: "gone", killLease: "refused" }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    failure(result, "brief", "Agent exited before replying");
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 0);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup requests a lease after the agent is replaced", SOCKET_TEST, async () => {
  let plane!: FakePlane;
  await withPlane({ initialBriefError: true, onRequest: message => {
    if (message.type === "session.prompt" && message.requestId === "lane-start-brief") {
      plane.broadcast({ ...GONE, reason: "snapshot-absent", replacedBy: { occurrenceId: "replacement", sessionId: "replacement-session" } });
    }
  }, requestReplies: message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")
    ? [{ type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined },
  async world => {
    plane = world.plane;
    const result = await checkPlaneAgent(INPUT, {}, world.runtime);
    assert.equal(result.cleanup, "unconfirmed", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 1);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup does not confirm a switched agent during a lease request", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [{ ...GONE, reason: "snapshot-absent", switched: true },
        { type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined },
  async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.cleanup, "unconfirmed", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 1);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup does not confirm a sessionless agent missing from a snapshot", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [{ ...GONE, sessionId: null, reason: "snapshot-absent" },
        { type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined },
  async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
    assert.equal(result.target?.sessionId, null);
    assert.equal(result.cleanup, "unconfirmed", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 1);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup does not confirm a session agent missing from a snapshot", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [{ ...GONE, reason: "snapshot-absent" },
        { type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined },
  async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.target?.sessionId, GONE.sessionId);
    assert.equal(result.cleanup, "unconfirmed", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")).length, 1);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup confirms departure while waiting for a lease", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [GONE, { type: "error", requestId: message.requestId, code: "not-found", message: "Agent gone" }] : undefined },
  async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup confirms departure when the lease claim has no reply", SOCKET_TEST, async () => {
  const interrupted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const cleanup = new AbortController();
  let claimWaiting = false;
  let claimFinished = false;
  let closedEarly = false;
  const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await openPlaneConnection(endpoint, signal);
    return { ...connection, send: message => {
      connection.send(message);
      if (message.type === "lease.claim" && message.requestId.startsWith("check-lease")) claimWaiting = true;
    }, waitFor: (match, waitSignal, fromIndex) => {
      const pending = connection.waitFor(match, waitSignal, fromIndex);
      if (!claimWaiting) return pending;
      claimWaiting = false;
      return pending.catch(async (error: unknown) => {
        interrupted.resolve();
        await finish.promise;
        claimFinished = true;
        throw error;
      });
    }, close: mode => { closedEarly = !claimFinished; connection.close(mode); } };
  };
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease") ? [GONE] : undefined },
  async ({ plane, runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, openPlane, cleanupSignal: () => cleanup.signal });
    await interrupted.promise;
    finish.resolve();
    const result = await pending;
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(closedEarly, false);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup records an observed departure once", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true }, async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(result.evidence.filter(message => message.type === "agent.gone").length, 1);
  });
});

void test("cleanup keeps the kill acknowledgement when departure arrives first", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message => message.type === "agent.kill"
    ? [GONE, { type: "agent.kill.ack", requestId: message.requestId, nodeId: message.nodeId, agentId: message.agentId,
      occurrenceId: message.occurrenceId, sessionId: message.sessionId, paneId: message.paneId, daemonResult: "accepted" }] : undefined },
  async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(result.cleanupReason, undefined);
    assert.equal(result.evidence.filter(message => message.type === "agent.kill.ack").length, 1);
    assert.equal(result.evidence.filter(message => message.type === "agent.gone").length, 1);
  });
});

void test("cleanup does not accept another agent's departure", SOCKET_TEST, async () => {
  for (const field of ["nodeId", "agentId", "occurrenceId", "paneId"] as const) {
    await withPlane({ initialBriefError: true, requestReplies: message =>
      message.type === "lease.claim" && message.requestId.startsWith("check-lease")
        ? [{ ...GONE, [field]: `another-${field}` }, { type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined },
    async ({ plane, runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, runtime);
      assert.equal(result.cleanup, "unconfirmed", field);
      assert.equal(kills(plane).length, 0);
    });
  }
});

void test("cleanup stays unconfirmed without a departure report", SOCKET_TEST, async () => {
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [{ type: "error", requestId: message.requestId, code: "already-owned", message: "Lease held" }] : undefined }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.equal(result.cleanup, "unconfirmed");
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup returns after a missing target lease refusal", SOCKET_TEST, async () => {
  const refused = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await observeClaimRefusal(refused)(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      const result = match(message);
      if (message.type === "agent.state" && message.agentId === "another-agent") observed.resolve();
      return result;
    }, waitSignal, fromIndex) };
  };
  await withPlane({ initialBriefError: true, requestReplies: message =>
    message.type === "lease.claim" && message.requestId.startsWith("check-lease")
      ? [{ type: "error", requestId: message.requestId, code: "not-found", message: "Agent unavailable" }] : undefined },
  async ({ plane, runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, openPlane, cleanupSignal: () => deadline.signal });
    await refused.promise;
    plane.broadcast({ ...GONE, type: "agent.state", agentId: "another-agent", name: "another-agent",
      parentAgentId: null, questionId: null, state: "waiting" });
    const first = await Promise.race([pending.then(() => "finished"), observed.promise.then(() => "observed")]);
    deadline.abort(new Error("cleanup deadline"));
    const result = await pending;
    assert.equal(first, "finished");
    assert.equal(result.cleanup, "unconfirmed");
    assert.match(result.cleanupReason ?? "", /not-found/u);
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup reports an unidentified agent at the reconnect deadline", SOCKET_TEST, async () => {
  for (const expiry of ["wait", "response"] as const) {
    const deadline = new AbortController();
    let claims = 0;
    await withPlane({ initialBriefError: true, requestReplies: message => {
      if (message.type !== "lease.claim" || !message.requestId.startsWith("check-lease")) return undefined;
      claims += 1;
      if (expiry === "response" && claims === 2) { deadline.abort(new Error("cleanup deadline")); return []; }
      return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "The check's agent could not be identified after the reconnect." }];
    } }, async ({ runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, { ...runtime, cleanupSignal: () => deadline.signal,
        pause: () => { if (expiry === "response") return Promise.resolve(); const error = new Error("cleanup deadline"); deadline.abort(error); return Promise.reject(error); } });
      assert.equal(result.cleanup, "unconfirmed");
      assert.match(`${result.reason} ${result.cleanupReason}`, /could not be identified after the reconnect/u, expiry);
      assert.doesNotMatch(`${result.reason} ${result.cleanupReason}`, /not connected/u, expiry);
      assert.ok(`${result.reason} ${result.cleanupReason}`.includes(result.name));
    });
  }
});

void test("a reply deadline reports the host's unidentified agent message", SOCKET_TEST, async () => {
  const deadline = new AbortController();
  let markerSent = false;
  await withPlane({ onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true; },
    requestReplies: message => message.type === "transcript.read" && markerSent
      ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "The check's agent could not be identified after the reconnect." }] : undefined },
  async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: deadline.signal,
      pause: () => { const error = new Error("reply deadline"); deadline.abort(error); return Promise.reject(error); } });
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /reply: The check's agent could not be identified after the reconnect\./u);
    assert.doesNotMatch(result.reason ?? "", /not connected/u);
    assert.ok(result.reason?.includes(result.name), result.reason);
  });
});


void test("Codex waits for its exact brief reply and a fresh waiting reading before one marker", SOCKET_TEST, async () => {
  const items = [reply({ kind: "you", text: "READY" }), reply({ text: "READY extra" }),
    reply({ text: "READY", abandoned: true }), reply({ text: "READY", clip: { clipped: true, shownBytes: 5, totalBytes: 10 } })];
  await withPlane({ readingAfterBrief: "running", briefTranscript: { items } }, async ({ plane, runtime }) => {
    const { promise: paused, resolve: observedPause } = Promise.withResolvers<void>();
    const { promise: resumed, resolve: resume } = Promise.withResolvers<void>();
    const { promise: waiting, resolve: observedWait } = Promise.withResolvers<void>();
    const open: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return { ...connection, waitFor: (match, waitSignal, fromIndex) => {
        const pending = connection.waitFor(match, waitSignal, fromIndex);
        if (items.some(item => item.kind === "agent" && item.text === "READY" && !item.abandoned && !item.clip.clipped) && fromIndex !== undefined) observedWait();
        return pending;
      } };
    };
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, openPlane: open, pause: () => { observedPause(); return resumed; } });
    await Promise.race([paused, pending.then(result => assert.fail(`Check finished before READY: ${JSON.stringify(result)}`))]);
    assert.equal(markers(plane).length, 0);
    items.push(reply({ text: "READY", itemId: "brief-answer" }));
    resume();
    await Promise.race([waiting, pending.then(result => assert.fail(`Check finished while running: ${JSON.stringify(result)}`))]);
    assert.equal(markers(plane).length, 0);
    plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "waiting" });
    const result = await pending;
    assert.equal(result.ok, true, result.reason); assert.equal(markers(plane).length, 1);
    assert.equal(result.cleanup, "gone", result.cleanupReason); assert.equal(result.evidence.filter(frame => frame.type === "transcript.page").length, 2);
  });
});

void test("Claude's immediate brief reply still completes with one marker", SOCKET_TEST, async () => withPlane({}, async ({ plane, runtime }) => {
  const result = await checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, runtime);
  assert.equal(result.ok, true, result.reason); assert.equal(markers(plane).length, 1);
  assert.equal(plane.received.filter(message => message.type === "transcript.read").length, 2);
}));

void test("Gemini's immediate brief reply completes with one marker and leaves the agent gone", SOCKET_TEST, async () => withPlane({}, async ({ plane, runtime }) => {
  const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.cleanup, "gone", result.cleanupReason);
  const briefKeys = plane.received.filter(message => message.type === "occurrence.keys");
  assert.equal(briefKeys.length, 1);
  assert.equal(briefKeys[0]?.data, "Reply with READY. Do not use tools.\r");
  const checkPrompts = markers(plane);
  assert.equal(checkPrompts.length, 1);
  assert.equal(checkPrompts[0]?.type === "session.prompt" ? checkPrompts[0].prompt : undefined, `Reply with exactly ${MARKER}. Do not use tools.`);
  assert.deepEqual(plane.received.filter(message => message.type === "transcript.read").map(message => message.vendor), ["gemini", "gemini"]);
}));

void test("Gemini accepts whitespace around its initial READY answer", SOCKET_TEST, async () => {
  await withPlane({ briefTranscript: { items: [reply({ text: "  READY\n" })] } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
    assert.equal(result.ok, true, result.reason);
    assert.equal(markers(plane).length, 1);
  });
});

void test("an agent that answers but stays busy is named as not ready", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  let readyRead = false;
  await withPlane({ readingAfterBrief: "running" }, async ({ runtime }) => {
    const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return { ...connection, waitFor: (match, waitSignal, fromIndex) => {
        if (readyRead && fromIndex !== undefined) queueMicrotask(() => clock.step());
        return connection.waitFor(message => {
          const result = match(message);
          if (message.type === "transcript.page" && message.items.some(item => item.kind === "agent" && item.text === "READY")) readyRead = true;
          return result;
        }, waitSignal, fromIndex);
      } };
    };
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, openPlane, agentClock: clock });
    assert.match(result.reason ?? "", /answered but didn't become ready/u);
    assert.doesNotMatch(result.reason ?? "", /didn't answer/u);
  });
});

void test("an answer at 118 seconds gets the full cleanup limit", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const closing = Promise.withResolvers<Extract<ClientMessage, { type: "agent.kill" }>>();
  let prompted = false;
  await withPlane({ onRequest: message => {
    if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") prompted = true;
    if (message.type === "transcript.read" && prompted) clock.advance(118_000);
    if (message.type === "agent.kill") closing.resolve(message);
  }, requestReplies: message => message.type === "agent.kill" ? [] : undefined }, async ({ plane, runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, agentClock: clock });
    const kill = await closing.promise;
    clock.advance(2_000);
    plane.broadcast({ ...kill, type: "agent.kill.ack", daemonResult: "accepted" });
    plane.broadcast({ ...GONE, sessionId: kill.sessionId });
    const result = await pending;
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone");
  });
});

void test("an agent that answered has 30 seconds to close", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const controller = new AbortController();
  const closing = Promise.withResolvers<void>();
  let cleanupCalls = 0;
  await withPlane({ onRequest: message => { if (message.type === "agent.kill") closing.resolve(); },
    requestReplies: message => message.type === "agent.kill" ? [] : undefined }, async ({ runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, signal: controller.signal, agentClock: clock,
      cleanupSignal: () => { cleanupCalls += 1; return AbortSignal.abort(); } });
    try {
      await closing.promise;
      assert.equal([...clock.callbacks.values()][0]?.at, 30_000);
      clock.advance(29_999);
      assert.equal(clock.callbacks.size, 1);
      clock.advance(1);
      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.code, "agent-time-limit");
      assert.match(result.reason ?? "", /did not close in time/u);
      assert.equal(cleanupCalls, 0);
    } finally {
      controller.abort();
      clock.step();
      await pending;
    }
  });
});

void test("a prompt deadline keeps only the screen kind", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const sending = Promise.withResolvers<void>();
  let checking = false;
  await withPlane({ checkPromptError: "held", output: () => checking ? "Do you trust the files in this folder? PRIVATE-SCREEN\n" : "Ready\n",
    onRequest: message => { if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") { checking = true; sending.resolve(); } } },
  async ({ runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, agentClock: clock });
    await sending.promise;
    clock.step();
    const result = await pending;
    assert.equal(JSON.stringify(result).includes("PRIVATE-SCREEN"), false);
    assert.equal(result.screenKind, "folder-trust");
  });
});

void test("a screen read failure at the deadline keeps a fixed reason", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const sending = Promise.withResolvers<void>();
  let checking = false;
  await withPlane({ checkPromptError: "held", onRequest: message => {
    if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") { checking = true; sending.resolve(); }
  }, requestReplies: message => checking && message.type === "pane.recent.read"
    ? [{ type: "error", requestId: message.requestId, code: "not-found", message: "PRIVATE-SCREEN" }] : undefined }, async ({ runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, agentClock: clock });
    await sending.promise;
    clock.step();
    const result = await pending;
    assert.equal(JSON.stringify(result).includes("PRIVATE-SCREEN"), false);
    assert.equal(result.screenKind, "unreadable");
    assert.equal(result.screenReadReason, "Screen read failed");
  });
});

void test("the cleanup limit also bounds the deadline screen read", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const sending = Promise.withResolvers<void>();
  let checking = false;
  let screenReads = 0;
  await withPlane({ checkPromptError: "held", onRequest: message => {
    if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") { checking = true; sending.resolve(); }
    if (checking && message.type === "pane.recent.read") screenReads += 1;
  } }, async ({ runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, agentClock: clock, cleanupSignal: () => AbortSignal.abort() });
    await sending.promise;
    clock.step();
    const result = await pending;
    assert.equal(screenReads, 0);
    assert.equal(result.screenKind, "unreadable");
  });
});

for (const stage of ["start", "brief", "input", "prompt", "reply", "ending"] as const) {
  for (const connectionKind of ["host", "machine"] as const) {
    void test(`a disconnected ${connectionKind} is named at the ${stage} deadline`, SOCKET_TEST, async () => {
      const clock = new SteppedClock();
      const reached = Promise.withResolvers<void>();
      let offline = false;
      let markerSent = false;
      let readyRead = false;
      await withPlane({ ...(stage === "start" ? { spawn: "held" as const } : {}),
        ...(stage === "brief" ? { briefTranscript: "absent" as const } : {}),
        ...(stage === "input" ? { readingAfterBrief: "running" as const } : {}),
        ...(stage === "prompt" ? { checkPromptError: "held" as const } : {}),
        ...(stage === "reply" ? { transcript: "absent" as const } : {}),
        onRequest: message => {
          if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true;
          if ((stage === "start" && message.type === "agent.spawn") || (stage === "brief" && message.type === "transcript.read")
            || (stage === "prompt" && message.type === "session.prompt" && markerSent)
            || (stage === "reply" && message.type === "transcript.read" && markerSent)
            || (stage === "ending" && message.type === "agent.kill")) reached.resolve();
        }, requestReplies: message => stage === "ending" && message.type === "agent.kill" ? [] : undefined,
      }, async ({ runtime }) => {
        const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
          const connection = await openPlaneConnection(endpoint, signal);
          return { ...connection,
            closedError: () => offline && connectionKind === "host" ? new Error("Host connection closed") : connection.closedError(),
            history: () => offline && connectionKind === "machine" ? [...connection.history(),
              { type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable" } as const] : connection.history(),
            waitFor: (match, waitSignal, fromIndex) => {
              if (stage === "input" && readyRead && fromIndex !== undefined) reached.resolve();
              return connection.waitFor(message => {
                const result = match(message);
                if (message.type === "transcript.page" && message.items.some(item => item.kind === "agent" && item.text === "READY")) readyRead = true;
                return result;
              }, waitSignal, fromIndex);
            } };
        };
        const pending = checkPlaneAgent(INPUT, {}, { ...runtime, openPlane, agentClock: clock, cleanupSignal: () => AbortSignal.abort() });
        await reached.promise;
        offline = true;
        clock.step();
        const result = await pending;
        assert.equal(result.code, connectionKind === "host" ? "connection-lost" : "machine-not-connected");
        assert.match(result.reason ?? "", connectionKind === "host" ? /host.*not connected/iu : /machine.*not connected/iu);
      });
    });
  }
}

for (const kind of ["claude", "codex", "gemini"] as const) {
  void test(`${kind} ends its own unanswered check at its limit`, SOCKET_TEST, async () => {
    const polling = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const controller = new AbortController();
    const clock = new SteppedClock();
    await withPlane({ briefTranscript: { items: [] }, onRequest: message => {
      if (message.type === "transcript.read") polling.resolve();
    } }, async ({ runtime }) => {
      const pending = checkPlaneAgent({ ...INPUT, kind }, {}, { ...runtime, signal: controller.signal, agentClock: clock,
        pause: signal => { paused.resolve(); return new Promise((_, reject) => {
          if (signal.aborted) reject(new Error("PRIVATE-CAUSE", { cause: signal.reason }));
          else signal.addEventListener("abort", () => reject(new Error("PRIVATE-CAUSE", { cause: signal.reason })), { once: true });
        }); } });
      try {
        await Promise.race([polling.promise, pending.then(result => assert.fail(`Check ended early: ${result.reason}`))]);
        await Promise.race([paused.promise, pending.then(result => assert.fail(`Check ended early: ${result.reason}`))]);
        assert.equal(clock.callbacks.size, 1, "The agent's deadline was not armed");
        clock.advance(119_999);
        assert.equal(clock.callbacks.size, 1, "The deadline must allow 120 seconds");
        clock.advance(1);
        const result = await pending;
        assert.equal(result.ok, false);
        assert.equal(result.fault, "uncertain");
        assert.equal(result.code, "agent-time-limit");
        assert.match(result.reason ?? "", /started but didn't answer/u);
        assert.ok(result.reason?.includes(({ claude: "claude-haiku-5-5", codex: "gpt-6-luna", gemini: "gemini-4-hydrogen" } as const)[kind]), result.reason);
        assert.equal(JSON.stringify(result).includes("PRIVATE-CAUSE"), false);
        assert.equal(result.cleanup, "gone");
      } finally {
        controller.abort();
        await pending;
      }
    });
  });
}

void test("an unanswered Gemini check records the screen kind without its text", SOCKET_TEST, async () => {
  const polling = Promise.withResolvers<void>();
  const controller = new AbortController();
  const clock = new SteppedClock();
  let readingBrief = false;
  await withPlane({ briefTranscript: { items: [] }, output: () => readingBrief ? "Do you trust the files in this folder? PRIVATE-SCREEN\n" : "Ready\n",
    onRequest: message => { if (message.type === "transcript.read") { readingBrief = true; polling.resolve(); } } }, async ({ runtime }) => {
    const pending = checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...runtime, signal: controller.signal, agentClock: clock,
      pause: signal => new Promise((_, reject) => {
        if (signal.aborted) reject(new Error("Agent check aborted.", { cause: signal.reason }));
        else signal.addEventListener("abort", () => reject(new Error("Agent check aborted.", { cause: signal.reason })), { once: true });
      }) });
    try {
      await Promise.race([polling.promise, pending.then(result => assert.fail(`Check ended early: ${result.reason}`))]);
      assert.equal(clock.callbacks.size, 1);
      clock.step();
      const result = await pending;
      assert.equal(result.screenKind, "folder-trust");
      assert.equal(JSON.stringify(result).includes("PRIVATE-SCREEN"), false);
    } finally {
      controller.abort();
      await pending;
    }
  });
});

void test("Gemini releases its brief lease under the transferred session and epoch", SOCKET_TEST, async () => {
  await withPlane({}, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
    assert.equal(result.ok, true, result.reason);
    const release = plane.received.find(message => message.type === "lease.release" && message.requestId === "lane-start-release");
    assert.ok(release !== undefined && release.type === "lease.release", "Missing lane-start lease release");
    assert.equal("occurrenceId" in release, false, JSON.stringify(release));
    assert.equal("sessionId" in release ? release.sessionId : undefined, GONE.sessionId);
    assert.equal(release.epoch, 8);
  });
});

void test("Gemini waits for a known input reading and resends its initial brief once when refused", SOCKET_TEST, async () => {
  await withPlane({ briefRefusals: { count: 1, readingAfter: "starting" } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.deepEqual(
      plane.received.filter(message => message.type === "occurrence.keys").map(message => message.requestId),
      ["lane-start-brief", "lane-start-brief-resend"],
    );
    assert.equal(markers(plane).length, 1);
  });
});

void test("Gemini confirms a screen question before sending occurrence keys", SOCKET_TEST, async () => {
  for (const [reported, outcome] of [[undefined, "confirm"], ["C:/reported/folder", "confirm"], [".cairn/setup-check", "confirm"], [undefined, "interval"], [undefined, "timeout"], [undefined, "error"]] as const) {
  const clock = new SteppedClock(); const limit = new AbortController();
  let plane!: FakePlane;
  let firstSeen!: () => void;
  const first = new Promise<void>(resolve => { firstSeen = resolve; });
  await withPlane({ output: "Do you trust the contents of this project?\n", onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") {
      if (reported !== undefined) plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null,
        questionId: null, state: "starting", sessionId: null, inputReady: true, cwd: reported });
      firstSeen();
    }
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen-confirm" && outcome === "timeout") limit.abort();
  }, requestReplies: message => message.type === "pane.recent.read" && message.requestId === "lane-start-screen-confirm" && outcome === "error"
    ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Read failed" }] : undefined }, async world => {
  plane = world.plane;
  const pending = checkPlaneAgent({ ...INPUT, kind: "gemini", workingDirectory: ".cairn/setup-check" }, {}, { ...world.runtime, promptStallClock: clock, inputWaitSignal: () => limit.signal });
  await Promise.race([first, pending.then(result => assert.fail(`First read was not reached: ${JSON.stringify(result)}`))]);
  let completed = false;
  void pending.then(() => { completed = true; });
  while (!completed && clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
  if (!completed) { if (outcome === "interval") limit.abort(); else clock.advance(2_000); }
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.stage, "start");
  assert.equal(result.cleanup, "gone", result.cleanupReason);
  assert.equal(plane.received.filter(message => message.type === "occurrence.keys").length, 0);
  assert.equal(markers(plane).length, 0);
  assert.equal(result.code, "folder-trust", result.reason);
  const folder = reported === "C:/reported/folder" ? ` in ${reported}` : "";
  assert.ok(result.reason?.includes(`Start agy there once${folder} and answer`), result.reason);
  if (folder === "") assert.ok(!result.reason?.includes(".cairn/setup-check"), result.reason);
});
  }
});

void test("cleanup kills and confirms departure when a Gemini session appears halfway", SOCKET_TEST, async () => {
  let plane!: FakePlane;
  const onRequest = (message: ClientMessage): void => {
    if (message.type === "lease.claim" && message.requestId.startsWith("check-lease")) {
      plane.broadcast({ type: "agent.state", nodeId: INPUT.machine, agentId: GONE.agentId, occurrenceId: GONE.occurrenceId,
        sessionId: GONE.sessionId, paneId: GONE.paneId, name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "running" });
      plane.broadcast({ type: "lease.transferred", nodeId: INPUT.machine, sessionId: GONE.sessionId, replacedOccurrenceId: GONE.occurrenceId,
        ownerId: "owner-1", epoch: 8, expiresAt: "2026-10-19T18:00:00.000Z", expiresInMilliseconds: 60_000 });
    }
  };
  await withPlane({ initialBriefError: true, delaySessionAfterBrief: true, onRequest }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, world.runtime);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "start");
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(kills(plane).length, 1);
    assert.equal(kills(plane)[0]?.sessionId, GONE.sessionId);
    assert.equal(kills(plane)[0]?.epoch, 8);
  });
});

void test("cleanup waits for the machine to reconnect before claiming its agent", SOCKET_TEST, async () => {
  let claims = 0;
  let waits = 0;
  await withPlane({ initialBriefError: true, requestReplies: message => {
    if (message.type !== "lease.claim" || !message.requestId.startsWith("check-lease")) return undefined;
    claims += 1;
    return claims === 1 ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }] : undefined;
  } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, pause: () => { waits += 1; return Promise.resolve(); } });
    assert.equal(result.ok, false);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(claims, 2);
    assert.equal(waits, 1);
    assert.equal(kills(plane).length, 1);
  });
});

void test("a reconnect wait reports its step and elapsed time", SOCKET_TEST, async () => {
  let claims = 0;
  let now = 0;
  const updates: string[] = [];
  await withPlane({ initialBriefError: true, requestReplies: message => {
    if (message.type !== "lease.claim" || !message.requestId.startsWith("check-lease")) return undefined;
    claims += 1;
    return claims <= 3 ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }] : undefined;
  } }, async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, progressClock: () => now,
      waitProgress: (step: string, seconds: number) => { updates.push(`${step} (${seconds}s)`); },
      pause: () => { now += 1_000; return Promise.resolve(); } });
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.deepEqual(updates, [`Waiting for ${INPUT.machine} during cleanup (0s)`, `Waiting for ${INPUT.machine} during cleanup (2s)`]);
  });
});

void test("cleanup uses the same session in its new occurrence after a feed reconnect", SOCKET_TEST, async () => {
  let claims = 0;
  let plane!: FakePlane;
  await withPlane({ requestReplies: message => {
    if (message.type !== "lease.claim" || !message.requestId.startsWith("check-lease")) return undefined;
    claims += 1;
    if (claims !== 1) return undefined;
    plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
    return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }];
  } }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent(INPUT, {}, { ...world.runtime, pause: () => {
      plane.broadcast({ ...GONE, type: "agent.state", occurrenceId: "occurrence-resumed", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: null, state: "waiting" });
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available", rosterComplete: true });
      return Promise.resolve();
    } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(kills(plane)[0]?.occurrenceId, "occurrence-resumed");
  });
});

void test("a kill refused during a feed drop waits and retries the mapped agent", SOCKET_TEST, async () => {
  let killRequests = 0;
  let plane!: FakePlane;
  await withPlane({ requestReplies: message => {
    if (message.type !== "agent.kill") return undefined;
    killRequests += 1;
    if (killRequests !== 1) return undefined;
    plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
    return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }];
  } }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent(INPUT, {}, { ...world.runtime, pause: () => {
      plane.broadcast({ ...GONE, type: "agent.state", occurrenceId: "occurrence-resumed", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: null, state: "waiting" });
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available", rosterComplete: true });
      return Promise.resolve();
    } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(killRequests, 2);
    assert.equal(kills(plane)[1]?.occurrenceId, "occurrence-resumed");
  });
});

for (const code of ["target-not-found", "no-lease"] as const) {
  void test(`a ${code} kill refusal during a feed drop retries after reconnect`, SOCKET_TEST, async () => {
    let killRequests = 0;
    let plane!: FakePlane;
    await withPlane({ requestReplies: message => {
      if (message.type !== "agent.kill") return undefined;
      killRequests += 1;
      if (killRequests !== 1) return undefined;
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
      return [{ type: "error", requestId: message.requestId, code, daemonCode: FEED_LOST_BEFORE_KILL_WRITE, message: "Close was not sent." }];
    } }, async world => {
      plane = world.plane;
      const result = await checkPlaneAgent(INPUT, {}, { ...world.runtime, pause: () => {
        plane.broadcast({ ...GONE, type: "agent.state", occurrenceId: "occurrence-resumed", name: planeAgentCheckName(NONCE),
          parentAgentId: null, questionId: null, state: "waiting" });
        plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available", rosterComplete: true });
        return Promise.resolve();
      } });
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
      assert.equal(killRequests, 2);
      assert.equal(kills(plane)[1]?.occurrenceId, "occurrence-resumed");
      const refusal = result.evidence.find(message => message.type === "error" && message.code === code);
      assert.equal(refusal?.type === "error" ? refusal.daemonCode : undefined, FEED_LOST_BEFORE_KILL_WRITE);
    });
  });
  void test(`a ${code} kill refusal without a feed drop stays final`, SOCKET_TEST, async () => {
    await withPlane({ requestReplies: message => message.type === "agent.kill"
      ? [{ type: "error", requestId: message.requestId, code, message: "Close was not sent." }] : undefined }, async ({ plane, runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, runtime);
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assert.equal(kills(plane).length, 1);
    });
  });
  void test(`a genuine ${code} kill refusal stays final even if the feed drops`, SOCKET_TEST, async () => {
    let plane!: FakePlane;
    let refused = false;
    await withPlane({ requestReplies: message => {
      if (message.type !== "agent.kill" || refused) return undefined;
      refused = true;
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
      return [{ type: "error", requestId: message.requestId, code, message: "The original refusal was unrelated to the drop." }];
    } }, async world => {
      plane = world.plane;
      const result = await checkPlaneAgent(INPUT, {}, { ...world.runtime, pause: () => Promise.resolve() });
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assert.equal(kills(plane).length, 1);
    });
  });
}

void test("a feed drop during the first reply carries the resumed occurrence into the check", SOCKET_TEST, async () => {
  let firstRead = true;
  let plane!: FakePlane;
  await withPlane({ requestReplies: message => {
    if (message.type === "transcript.read" && firstRead) {
      firstRead = false;
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable", reason: "connection lost" });
      return [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }];
    }
    if (message.type === "session.prompt" && message.requestId === "setup-check-prompt" && message.occurrenceId !== "occurrence-resumed") {
      return [{ type: "error", requestId: message.requestId, code: "target-not-found", message: "Old occurrence." }];
    }
    return undefined;
  } }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent(INPUT, {}, { ...world.runtime, pause: () => {
      plane.broadcast({ ...GONE, type: "agent.state", occurrenceId: "occurrence-resumed", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: null, state: "waiting" });
      plane.broadcast({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-available", rosterComplete: true });
      return Promise.resolve();
    } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    const prompt = markers(plane)[0];
    assert.equal(prompt?.type === "session.prompt" ? prompt.occurrenceId : undefined, "occurrence-resumed");
    assert.equal(kills(plane)[0]?.occurrenceId, "occurrence-resumed");
  });
});

void test("cleanup names the agent when the machine stays disconnected until its deadline", SOCKET_TEST, async () => {
  const deadline = new AbortController();
  await withPlane({ initialBriefError: true, requestReplies: message => message.type === "lease.claim" && message.requestId.startsWith("check-lease")
    ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }] : undefined },
  async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, cleanupSignal: () => deadline.signal,
      pause: () => { const error = new Error("cleanup deadline"); deadline.abort(error); return Promise.reject(error); } });
    assert.equal(result.cleanup, "unconfirmed");
    assert.equal(result.code, "machine-not-connected");
    assert.match(`${result.reason} ${result.cleanupReason}`, /not connected/u);
    assert.ok(`${result.reason} ${result.cleanupReason}`.includes(result.name));
    assert.equal(kills(plane).length, 0);
  });
});

void test("cleanup stops when the reconnected agent cannot be identified", SOCKET_TEST, async () => {
  let claims = 0;
  await withPlane({ initialBriefError: true, requestReplies: message => {
    if (message.type !== "lease.claim" || !message.requestId.startsWith("check-lease")) return undefined;
    claims += 1;
    return claims === 1 ? [{ type: "error", requestId: message.requestId, code: "not-found",
      message: "The check's agent was not found after the reconnect." }] : undefined;
  } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, pause: () => Promise.resolve() });
    assert.equal(result.cleanup, "unconfirmed");
    assert.match(result.cleanupReason ?? "", /agent was not found after the reconnect/u);
    assert.equal(claims, 1);
    assert.equal(kills(plane).length, 0);
  });
});

for (const refused of ["lease.claim", "agent.kill"] as const) {
  void test(`a refused ${refused} keeps its code and redacts its message`, SOCKET_TEST, async () => {
    await withPlane({ requestReplies: message => message.type === refused && (refused !== "lease.claim" || message.requestId.startsWith("check-lease"))
      ? [{ type: "error", requestId: message.requestId, code: "transcript-refused", daemonCode: "fixture-daemon-code", fieldPath: "paneId",
        transcriptRefusal: "reader-unavailable", message: "Target unavailable token=fixture-secret" }] : undefined },
    async ({ runtime }) => {
      const result = await checkPlaneAgent(INPUT, {}, runtime);
      assert.equal(result.ok, false);
      assert.equal(result.code, "transcript-refused");
      assert.match(`${result.reason} ${result.cleanupReason}`, /Target unavailable/u);
      assert.doesNotMatch(JSON.stringify(result), /fixture-secret/u);
      const refusal = result.evidence.find(message => message.type === "error" && message.code === "transcript-refused");
      assert.partialDeepStrictEqual(refusal, { daemonCode: "fixture-daemon-code", fieldPath: "paneId", transcriptRefusal: "reader-unavailable" });
    });
  });
}

void test("cleanup claims and kills once more when a session appears after lease claim and before kill reply", SOCKET_TEST, async () => {
  for (const secondKillFails of [false, true]) {
    let plane!: FakePlane;
    let firstKillSeen = false;
    const onRequest = (message: ClientMessage): void => {
      if (message.type !== "agent.kill" || firstKillSeen) return;
      firstKillSeen = true;
      plane.broadcast({ type: "agent.state", nodeId: INPUT.machine, agentId: GONE.agentId, occurrenceId: GONE.occurrenceId,
        sessionId: GONE.sessionId, paneId: GONE.paneId, name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "running" });
    };
    await withPlane({ initialBriefError: true, delaySessionAfterBrief: true, onRequest, ...(secondKillFails ? { kill: "refused" } : {}) }, async world => {
      plane = world.plane;
      const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, world.runtime);
      assert.equal(result.ok, false);
      assert.equal(result.stage, "start");
      assert.equal(result.cleanup, secondKillFails ? "unconfirmed" : "gone", result.cleanupReason);
      assert.equal(kills(plane).length, 2);
      assert.equal(kills(plane)[1]?.sessionId, GONE.sessionId);
      if (!secondKillFails) assert.equal(result.cleanupReason, undefined);
    });
  }
});

void test("Gemini start is unconfirmed names the machine and agent as possibly running", SOCKET_TEST, async () => {
  for (const message of [
    "Gemini start is unconfirmed (request=spawn-1)",
    `Could not start agent setup-check on ${INPUT.machine} in pane w9:p1: Gemini start is unconfirmed. The daemon did not report whether an agent is present, so pane w9:p1 was left open.`,
  ]) {
    await withPlane({ spawnError: { code: "spawn-failed", daemonCode: GEMINI_UNCONFIRMED_FAILURE, message } }, async ({ runtime }) => {
      const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
      assert.equal(result.ok, false);
      assert.equal(result.stage, "start");
      assert.equal(result.cleanup, "unconfirmed");
      assert.equal(result.cleanupReason, "No kill attempted: spawned identity is unavailable.");
      assert.equal(result.reason?.includes(INPUT.machine), true, result.reason);
      assert.equal(result.reason?.includes(result.name), true, result.reason);
      assert.equal(result.reason?.includes("may still be running"), true, result.reason);
      assert.equal(result.reason?.includes("No agent was started"), false, result.reason);
      assert.equal(result.reason?.includes("spawn not started"), false, result.reason);
    });
  }
});

void test("a pending spawn reports that the agent was not ready and may still be running", SOCKET_TEST, async () => {
  for (const kind of ["claude", "codex", "gemini"] as const) {
    await withPlane({ spawn: "pending" }, async ({ runtime }) => {
      const result = await checkPlaneAgent({ ...INPUT, kind }, {}, runtime);
      assert.equal(result.ok, false);
      assert.equal(result.stage, "start");
      assert.equal(result.cleanup, "unconfirmed");
      assert.equal(result.reason?.includes("was not ready after 30000 ms"), true, result.reason);
      assert.equal(result.reason?.includes("may still be running"), true, result.reason);
      assert.equal(result.reason?.includes("spawn not started"), false, result.reason);
    });
  }
});

void test("Gemini fails within the session wait limit when no session appears after its brief", SOCKET_TEST, async () => {
  await withPlane({ delaySessionAfterBrief: true }, async ({ runtime }) => {
    const controller = new AbortController();
    let calls = 0;
    const inputWaitSignal = () => {
      calls += 1;
      // First call is refuseStartupScreen; second call is the post-brief session wait.
      return calls >= 2 ? controller.signal : new AbortController().signal;
    };
    const open: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return {
        ...connection,
        send(message) {
          connection.send(message);
          if (message.type === "occurrence.keys") {
            void connection.waitFor(reply => "requestId" in reply && reply.requestId === message.requestId && reply.type === "prompt.accepted" ? reply : undefined, signal)
              .then(() => controller.abort(new Error("session wait elapsed")), () => undefined);
          }
        },
      };
    };
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...runtime, openPlane: open, inputWaitSignal });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "start");
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.match(result.reason ?? "", /session was not reported after initial brief/u);
  });
});

for (const [name, briefTranscript, reason] of [
  ["unanswered", { items: [] }, "No exact assistant reply"],
  ["unreadable", "error", "Cannot read this agent's reply"],
  ["wrong session", { items: [reply({ text: "READY" })], sessionId: "other-session" }, "Cannot read this agent's reply"],
  ["departed", "gone", "Agent exited before replying"],
  ["cancelled", { items: [] }, "Brief cancelled"],
  ["changed session", { items: [reply({ text: "READY" })] }, "Initial brief session changed"],
] as const) void test(`${name} brief fails before any marker`, SOCKET_TEST, async () => withPlane({ briefTranscript,
  ...(name === "changed session" ? { readingAfterBrief: "waiting", sessionAfterBrief: "other-session", kill: "refused" } : {}) }, async ({ plane, runtime }) => {
  const controller = new AbortController();
  const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: AbortSignal.any([runtime.signal!, controller.signal]),
    ...(name === "cancelled" ? { pause: () => { controller.abort(new Error("Brief cancelled")); return Promise.resolve(); } } : {}) });
  failure(result, "brief", reason);
  assert.equal(parseSetupPlaneReport({ version: 1, ok: false, machines: [], results: [result],
    failure: { machine: INPUT.machine, kind: INPUT.kind, stage: result.stage, reason: result.reason } }, []).failure?.stage, "brief");
  assert.equal(markers(plane).length, 0); assert.equal(result.reason?.includes("do not resend"), false);
  assert.equal(result.cleanup, name === "changed session" ? "unconfirmed" : "gone", result.cleanupReason);
}));

void test("a brief answer waits for a blocked or questioned agent to be ready", SOCKET_TEST, async () => {
  for (const state of ["blocked", "question"] as const) for (const clears of [true, false]) {
    const clock = new SteppedClock();
    const observed = Promise.withResolvers<void>();
    let pageRead = false;
    let reads = 0;
    let plane!: FakePlane;
    const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
        const result = match(message);
        if (message.type === "transcript.page" && message.items.some(item => item.kind === "agent" && item.text === "READY") && result !== undefined) pageRead = true;
        if (pageRead && message.type === "agent.state" && message.state === state) observed.resolve();
        return result;
      }, waitSignal, fromIndex) };
    };
    await withPlane({ onRequest: message => {
      if (message.type === "transcript.read" && ++reads === 1) plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: state === "question" ? "question-lane" : null, state });
    }, requestReplies: message => message.type === "transcript.read" && reads === 1
      ? [{ type: "transcript.page", requestId: message.requestId, nodeId: message.nodeId, sessionId: message.sessionId,
        items: [reply({ text: "READY" })], cursor: "1", reachedEnd: true }] : undefined }, async world => {
      plane = world.plane;
      const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...world.runtime, openPlane, blockedClock: clock });
      await Promise.race([observed.promise, pending.then(result => assert.fail(`Blocked state was not read: ${JSON.stringify(result)}`))]);
      if (clears) plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "waiting" });
      else {
        clock.advance(INPUT_READING_WAIT_MILLISECONDS - 1);
        assert.equal(clock.callbacks.size, 1);
        clock.advance(1);
      }
      const result = await pending;
      assert.equal(result.ok, clears, result.reason);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
      if (!clears) assert.equal(result.reason, `${INPUT.machine} claude brief: the agent waits for an answer on its screen`);
      assert.equal(markers(plane).length, clears ? 1 : 0);
    });
  }
});

void test("generated run names satisfy Herdr's constraint and differ across full UUID nonces", SOCKET_TEST, async () => {
  const names = new Set<string>();
  for (const nonce of [undefined, "46dfabb2-7e20-4c60-a1a2-adaa44d8b8d4", "46dfabb2-7e20-4c60-a1a2-adaa44d8b8d5"]) {
    const items: Item[] = [];
    await withPlane({ transcript: { items }, onRequest: message => {
      if (message.type === "session.prompt" && message.prompt.startsWith("Reply with exactly ")) {
        items.push(reply({ text: message.prompt.slice("Reply with exactly ".length, -". Do not use tools.".length) }));
      }
    } }, async ({ plane, runtime }) => {
      const ports = { ...runtime };
      delete ports.nonce;
      const result = await checkPlaneAgent(INPUT, {}, { ...ports, ...(nonce === undefined ? {} : { nonce: () => nonce }) });
      assert.equal(result.ok, true, result.reason); assert.equal(result.cleanup, "gone");
      assert.equal(isValidAgentName(result.name), true, result.name); assert.equal(names.has(result.name), false, result.name);
      names.add(result.name);
      const spawn = plane.received.find(frame => frame.type === "agent.spawn");
      assert.equal(spawn?.name, result.name); assert.equal(result.name.length, 32);
      if (nonce !== undefined) assert.equal(result.name, planeAgentCheckName(nonce));
    });
  }
  assert.equal(names.size, 3);
});

void test("same-machine check stays on the plane and requires one exact assistant reply plus matching gone", SOCKET_TEST, async () => withPlane({ leaseEpoch: 17 }, async ({ plane, runtime }) => {
  const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await openPlaneConnection(endpoint, signal);
    return { ...connection, send(message) {
      if (message.type === "lease.claim" && message.requestId.startsWith("setup-check-prompt-claim")) {
        plane.broadcast({ type: "lease.granted", requestId: message.requestId, ownerId: "another-owner", nodeId: INPUT.machine,
          sessionId: GONE.sessionId, epoch: 5, expiresAt: "2026-10-19T18:00:00.000Z" });
      }
      connection.send(message);
    } };
  };
  const result = await checkPlaneAgent(INPUT, {}, { ...runtime, openPlane });
  assert.equal(result.ok, true, result.reason); assert.equal(result.cleanup, "gone");
  assert.equal(result.cleanupReason, undefined); assert.equal(releases(plane).length, 0);
  assert.deepEqual(result.evidence.map(frame => frame.type), ["agent.spawned", "agent.state", "transcript.page", "transcript.page", "agent.kill.ack", "agent.gone"]);
  assert.equal(plane.received.filter(frame => frame.type === "agent.spawn").length, 1);
  assert.equal(plane.received.filter(frame => frame.type === "session.prompt").length, 2); assert.equal(kills(plane).length, 1);
  const marker = markers(plane)[0];
  assert.partialDeepStrictEqual(marker, { type: "session.prompt", epoch: 17 });
  assert.ok(marker !== undefined && !("takeover" in marker));
  const promptIndex = plane.received.indexOf(marker);
  const claim = plane.received[promptIndex - 1];
  assert.partialDeepStrictEqual(claim, { type: "lease.claim", sessionId: GONE.sessionId });
  assert.match(claim!.requestId, /^setup-check-prompt-claim-[0-9a-f-]+$/u);
}));

for (const [stage, options, reason] of [
  ["start", { spawn: "failed" }, "spawn not started"],
  ["prompt", { checkPromptError: true }, "not-found: Prompt refused (error); do not resend."],
  ["prompt", { checkPromptError: "pending" }, "prompt delivery unconfirmed after 15000 ms: Enter sent; activity not observed. (prompt.pending); do not resend."],
  ["reply", { transcript: "error" }, "reply read answered error not-found: Reader unavailable"],
  ["kill", { kill: "refused" }, "Kill was refused"],
  ["gone", { kill: "stalled" }, "Agent departure was not confirmed"],
] as const) {
  void test(`${stage} failure names machine, kind and stage`, SOCKET_TEST, async () => withPlane(options, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    failure(result, stage, reason);
    if (stage === "kill") assert.equal(releases(plane).length, 1);
    if (stage === "reply" || stage === "kill") assert.ok(result.evidence.some(frame => frame.type === "error" && frame.code === "not-found"));
    if (stage === "prompt") {
      assert.equal(result.reason, `${INPUT.machine} ${INPUT.kind} prompt: ${reason}`);
      const promptReply = result.evidence.findLast(frame => "requestId" in frame && frame.requestId === "setup-check-prompt");
      assert.equal(promptReply?.type, options.checkPromptError === "pending" ? "prompt.pending" : "error");
      const screen = result.evidence.find(frame => frame.type === "pane.recent");
      assert.equal(screen?.text, "hello from remote\n");
      assert.ok(result.evidence.indexOf(screen) < result.evidence.findIndex(frame => frame.type === "agent.kill.ack"));
      assert.equal(plane.received.filter(frame => frame.type === "session.prompt" && frame.requestId === "setup-check-prompt").length, 1);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
    }
  }));
}

void test("failed initial brief reports start and cleans up using the latest state session", SOCKET_TEST, async () => withPlane({ initialBriefError: true }, async ({ plane, runtime }) => {
  const result = await checkPlaneAgent(INPUT, {}, runtime);
  failure(result, "start", "Initial brief refused");
  assert.equal(result.cleanup, "gone", result.cleanupReason); assert.equal(kills(plane).length, 1);
  assert.equal(kills(plane)[0]?.sessionId, GONE.sessionId);
}));

void test("cancellation while waiting for a reply still kills the created occurrence", SOCKET_TEST, async () => withPlane({ transcript: { items: [reply({ kind: "you" })] } }, async ({ runtime }) => {
  const controller = new AbortController();
  const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: controller.signal,
    pause: () => { const reason = new Error("Reply cancelled"); controller.abort(reason); return Promise.reject(reason); } });
  failure(result, "reply", "Reply cancelled");
  assert.equal(result.cleanup, "gone", result.cleanupReason);
}));

void test("a probe still starting at 45 seconds reaches waiting within the 60 second prompt-stall budget", SOCKET_TEST, async () => withPlane({ spawn: "at-prompt-starting" }, async ({ plane, runtime }) => {
  const clock = new SteppedClock();
  let observed!: () => void;
  const armed = new Promise<void>(resolve => { observed = resolve; });
  const open: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await openPlaneConnection(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      const result = match(message);
      if (message.type === "agent.state" && message.state === "starting" && message.inputReady === true && [...clock.callbacks.values()].some(timer => timer.at === 60_000)) observed();
      return result;
    }, waitSignal, fromIndex) };
  };
  const pending = checkPlaneAgent(INPUT, {}, { ...runtime, openPlane: open, promptStallClock: clock });
  await Promise.race([armed, pending.then(result => assert.fail(`Probe finished before its stall timer armed: ${JSON.stringify(result)}`))]);
  clock.advance(45_000);
  plane.broadcast({ type: "agent.state", nodeId: INPUT.machine, agentId: GONE.agentId, occurrenceId: GONE.occurrenceId,
    sessionId: GONE.sessionId, paneId: GONE.paneId, name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "waiting" });
  const result = await pending;
  assert.equal(result.ok, true, result.reason); assert.equal(result.cleanup, "gone", result.cleanupReason);
  assert.equal(kills(plane).length, 1); assert.equal(clock.callbacks.size, 0);
}));

const refused = (daemonCode: string, message: string) => ({ spawnError: { code: "spawn-failed" as const, message, daemonCode } });
for (const [name, options, started] of [
  ["a signed-out refusal", refused("claude-signed-out", "Claude Code is not signed in; run claude auth login"), false],
  ["a never-opened refusal", refused("claude-never-opened", "Claude Code was never opened; run claude once"), false],
  ["a not-installed refusal", refused("claude-cli-missing", "Claude Code is not installed on this machine"), false],
  ["a failure with no refusal code", { spawnError: { code: "spawn-failed", message: "Claude Code is not signed in. Pane w9:p1 was left open." } }, true],
  ["a failure with an unlisted code", refused("agent_pane_busy", "The pane is busy"), true],
  ["a pending start", { spawn: "pending" }, true],
  ["a time limit", { cut: "abort" }, true],
  ["a lost connection", { cut: "close" }, true],
] as const) {
  void test(`setup check start: ${name} ${started ? "keeps the warning" : "says no agent was started"}`, SOCKET_TEST, async () => {
    const limit = new AbortController();
    let closePeers = (): void => undefined;
    const onRequest = (message: ClientMessage): void => {
      if (message.type !== "agent.spawn" || !("cut" in options)) return;
      if (options.cut === "abort") limit.abort(); else closePeers();
    };
    // Stopped by the limit, the start is never answered, and the wait for it is over at once.
    const unanswered = "cut" in options && options.cut === "abort";
    await withPlane({ ..."cut" in options ? {} : options, ...(unanswered ? { spawn: "held" as const } : {}), onRequest }, async ({ plane, runtime }) => {
    closePeers = plane.closePeers;
    const result = await checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...runtime, signal: AbortSignal.any([limit.signal, runtime.signal!]),
      ...(unanswered ? { cleanupSignal: () => AbortSignal.abort() } : {}) });
    assert.equal(result.ok, false); assert.equal(result.stage, "start");
    assert.equal(result.cleanup, started ? "unconfirmed" : "not-needed");
    assert.equal(result.cleanupReason, started ? "No kill attempted: spawned identity is unavailable." : "No agent was started.");
    if ("spawnError" in options && !started) assert.equal(result.reason, `${INPUT.machine} claude start: ${options.spawnError.message}`);
    });
  });
}

void test("Gemini without a usable sign-in or gateway refuses immediately without starting", SOCKET_TEST, async () => {
  for (const spawnError of [
    { code: "validation-failed" as const, message: `The gemini launch route on machine ${INPUT.machine} is unusable: Model gateway unreachable.` },
    { code: "machine-not-connected" as const, message: `Machine ${INPUT.machine} is not connected` },
    { code: "spawn-failed" as const, daemonCode: "gemini-signed-out", message: `Gemini is not signed in on ${INPUT.machine}; run agy and sign in` },
    { code: "spawn-failed" as const, daemonCode: "gemini-never-opened", message: `agy was never opened on ${INPUT.machine}; run agy once` },
    { code: "spawn-failed" as const, daemonCode: GEMINI_REFUSED_FAILURE, message: "Model gateway unreachable." },
    { code: "spawn-failed" as const, daemonCode: GATEWAY_UNREACHABLE_FAILURE, message: "Model gateway unreachable (request=spawn-1)" },
  ]) {
    await withPlane({ spawnError }, async ({ runtime }) => {
      const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
      assert.equal(result.ok, false);
      assert.equal(result.stage, "start");
      assert.equal(result.cleanup, "not-needed");
      assert.equal(result.cleanupReason, "No agent was started.");
      assert.equal(result.reason, `${INPUT.machine} gemini start: ${spawnError.message}`);
    });
  }
});

void test("Gemini gateway refusal whose pane failed to close keeps unconfirmed cleanup", SOCKET_TEST, async () => {
  await withPlane({ spawnError: { code: "spawn-failed", message: "Model gateway unreachable. close unconfirmed, pane pane-1 is possibly live." } }, async ({ runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, runtime);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "start");
    assert.equal(result.cleanup, "unconfirmed");
    assert.equal(result.cleanupReason, "No kill attempted: spawned identity is unavailable.");
  });
});

const BLOCK_WAIT = INPUT_READING_WAIT_MILLISECONDS;
const LIMIT_SCREEN = "You've hit your weekly limit · resets Dec 27, 1am (America/New_York)\nWhat do you want to do?\n";

// Holds the brief's reply poll open, so only the check's own limit or the test moves it on.
async function withOpenBrief(options: Partial<FakePlaneOptions>, body: (world: World & {
  pending: ReturnType<typeof checkPlaneAgent>; clock: SteppedClock; armed: Promise<void>; spawnSent: Promise<void>;
  polling: Promise<void>; marked: Promise<void>; heard: (match: (message: ServerMessage) => boolean) => Promise<void>;
  say: (state: AgentStateMessage["state"], unknownReason?: AgentStateMessage["unknownReason"]) => void; answer: () => void;
}) => Promise<void>): Promise<void> {
  const items: Item[] = [];
  const marker = [reply()];
  const spawnSent = Promise.withResolvers<void>();
  const polling = Promise.withResolvers<void>();
  const marked = Promise.withResolvers<void>();
  const onRequest = (message: ClientMessage): void => {
    if (message.type === "agent.spawn") spawnSent.resolve();
    if (message.type === "transcript.read") polling.resolve();
    if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") marked.resolve();
  };
  await withPlane({ briefTranscript: { items }, transcript: { items: marker }, onRequest, ...options }, async ({ plane, runtime }) => {
    const clock = new SteppedClock();
    const armed = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const blockedClock = { set: (callback: () => void, milliseconds: number) => { const handle = clock.set(callback, milliseconds); armed.resolve(); return handle; },
      clear: (handle: unknown) => clock.clear(handle) };
    const pause = (signal: AbortSignal): Promise<void> => Promise.race([resumed.promise, new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("The operation was aborted")), { once: true });
    })]);
    // The check's block watch is offered each new message first, so a resolved wait means it has counted it.
    const offered = new WeakSet<ServerMessage>();
    const listeners = new Set<(message: ServerMessage) => void>();
    const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
        const result = match(message);
        if (!offered.has(message)) { offered.add(message); for (const listener of listeners) listener(message); }
        return result;
      }, waitSignal, fromIndex) };
    };
    const heard = (match: (message: ServerMessage) => boolean): Promise<void> => new Promise(resolve => {
      listeners.add(message => { if (match(message)) resolve(); });
    });
    const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...runtime, openPlane, blockedClock, pause });
    const say = (state: AgentStateMessage["state"], unknownReason?: AgentStateMessage["unknownReason"]): void => plane.broadcast({
      ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null,
      questionId: state === "question" ? "question-lane" : null, state, ...(unknownReason === undefined ? {} : { unknownReason }) });
    const answer = (): void => { items.push(reply({ text: "READY", itemId: "brief-answer" })); resumed.resolve(); };
    await body({ plane, runtime, pending, clock, armed: armed.promise, spawnSent: spawnSent.promise, polling: polling.promise,
      marked: marked.promise, heard, say, answer });
  });
}

async function reached(step: Promise<void>, pending: ReturnType<typeof checkPlaneAgent>): Promise<void> {
  await Promise.race([step, pending.then(result => assert.fail(`Check ended early: ${JSON.stringify(result)}`))]);
}

async function endsBlocked(options: Partial<FakePlaneOptions>, state: AgentStateMessage["state"],
  unknownReason: AgentStateMessage["unknownReason"], expected: string, stage: "brief" | "prompt" = "brief"): Promise<void> {
  await withOpenBrief(options, async ({ plane, pending, clock, armed, polling, marked, say, answer }) => {
    await reached(polling, pending);
    if (stage === "prompt") { answer(); await reached(marked, pending); }
    say(state, unknownReason);
    await armed;
    clock.advance(BLOCK_WAIT);
    const result = await pending;
    assert.equal(result.reason, `${INPUT.machine} claude ${stage}: ${expected}`);
    // Only a usage limit is clearly outside; a screen nobody can read is nobody's known fault.
    assert.equal(result.fault, expected === LIMITED ? "outside" : "uncertain");
    assert.equal(result.cleanup, "gone", result.cleanupReason); assert.equal(kills(plane).length, 1);
    assert.equal(plane.received.filter(message => message.type === "session.prompt").length, stage === "prompt" ? 2 : 1);
  });
}

const WAITS = "the agent waits for an answer on its screen";
const LIMITED = "Claude Code has reached its usage limit; it resets Dec 27, 1am (America/New_York)";

void test("an agent that stays blocked ends the check with what it waits for", SOCKET_TEST, async () =>
  endsBlocked({}, "blocked", undefined, WAITS));

void test("a blocked agent at the usage limit is named with the reset time on its screen", SOCKET_TEST, async () =>
  endsBlocked({ output: LIMIT_SCREEN }, "question", undefined, LIMITED));

void test("a late Claude usage limit names its reset without storing the screen", SOCKET_TEST, async () => {
  const agentClock = new SteppedClock();
  const blockedClock = new SteppedClock();
  const polling = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  let readingBrief = false;
  await withPlane({ briefTranscript: { items: [] }, output: () => readingBrief ? `${LIMIT_SCREEN}PRIVATE-SCREEN\n` : "Ready\n",
    onRequest: message => { if (message.type === "transcript.read") { readingBrief = true; polling.resolve(); } } }, async ({ plane, runtime }) => {
    const openPlane: OpenPlaneConnection = async (endpoint, signal) => {
      const connection = await openPlaneConnection(endpoint, signal);
      return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
        const result = match(message);
        if (message.type === "agent.state" && message.state === "question") observed.resolve();
        return result;
      }, waitSignal, fromIndex) };
    };
    const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...runtime, openPlane, agentClock, blockedClock,
      pause: signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("deadline")), { once: true })) });
    await polling.promise;
    agentClock.advance(100_000);
    plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null,
      questionId: "question-lane", state: "question" });
    await observed.promise;
    agentClock.advance(20_000);
    const result = await pending;
    assert.equal(result.fault, "outside");
    assert.equal(result.code, "usage-limit");
    assert.equal(result.reason, `${INPUT.machine} claude brief: ${LIMITED}`);
    assert.equal(JSON.stringify(result).includes("PRIVATE-SCREEN"), false);
  });
});

void test("a blocked initial brief reports its limit without storing the screen", SOCKET_TEST, async () =>
  withOpenBrief({ output: `${LIMIT_SCREEN}PRIVATE-SCREEN\n` }, async ({ pending, clock, armed, polling, say }) => {
    await reached(polling, pending);
    say("question");
    await armed;
    clock.advance(BLOCK_WAIT);
    const result = await pending;
    assert.equal(result.fault, "outside");
    assert.equal(JSON.stringify(result).includes("PRIVATE-SCREEN"), false);
  }));

void test("a limit with a hyphen in its name is named too", SOCKET_TEST, async () =>
  endsBlocked({ output: LIMIT_SCREEN.replace("weekly", "5-hour") }, "blocked", undefined, LIMITED));

void test("a blocked agent at another screen is not called a usage limit", SOCKET_TEST, async () =>
  endsBlocked({ output: "Do you trust the files in this folder?\n" }, "unknown", "screen-unparsed", WAITS));

void test("a block in the prompt stage still says not to resend", SOCKET_TEST, async () =>
  endsBlocked({ checkPromptError: "held" }, "blocked", undefined, `${WAITS}; do not resend.`, "prompt"));

void test("a block reported before the start is answered still closes the agent", SOCKET_TEST, async () =>
  withOpenBrief({ spawn: "held" }, async ({ plane, pending, clock, armed, spawnSent, heard, say }) => {
    await reached(spawnSent, pending);
    const seen = heard(message => message.type === "agent.state" && message.state === "blocked");
    say("blocked");
    await reached(seen, pending);
    clock.advance(BLOCK_WAIT);
    plane.broadcast({ type: "agent.spawned", requestId: `lane-start-spawn-${planeAgentCheckName(NONCE)}`, nodeId: INPUT.machine,
      agentId: GONE.agentId, name: planeAgentCheckName(NONCE), sessionId: null, paneId: GONE.paneId, parentAgentId: null,
      occurrenceId: GONE.occurrenceId, cairnAgentId: "cai-agent-lane", cairnAgentIdStatus: "recorded" });
    await armed;
    clock.advance(BLOCK_WAIT);
    const result = await pending;
    assert.equal(result.cleanup, "gone", result.cleanupReason); assert.equal(kills(plane).length, 1);
    assert.equal(result.reason, `${INPUT.machine} claude start: ${WAITS}`);
  }));

async function losesTheBlockedAgent(loss: ServerMessage, expected?: string): Promise<void> {
  await withOpenBrief({}, async ({ plane, pending, clock, armed, polling, heard, say, answer }) => {
    await reached(polling, pending);
    say("blocked");
    await armed;
    const lost = heard(message => message.type === loss.type);
    plane.broadcast(loss);
    await reached(lost, pending);
    clock.advance(BLOCK_WAIT);
    answer();
    const result = await pending;
    assert.equal(result.reason, expected);
  });
}

void test("a feed lost after a block stops the count", SOCKET_TEST, async () =>
  losesTheBlockedAgent({ type: "agent.feed.status", nodeId: INPUT.machine, status: "feed-unavailable" }));

void test("an agent that leaves while blocked is not called waiting", SOCKET_TEST, async () =>
  losesTheBlockedAgent(GONE, `${INPUT.machine} claude brief: Agent exited before replying.`));

void test("a block that clears before the limit changes nothing", SOCKET_TEST, async () =>
  withOpenBrief({}, async ({ pending, clock, armed, polling, heard, say, answer }) => {
    await reached(polling, pending);
    say("blocked");
    await armed;
    clock.advance(BLOCK_WAIT - 1);
    const cleared = heard(message => message.type === "agent.state" && message.state === "waiting");
    say("waiting");
    await reached(cleared, pending);
    clock.advance(BLOCK_WAIT);
    answer();
    const result = await pending;
    assert.equal(result.ok, true, result.reason);
  }));

void test("an agent that is only slow keeps its full time", SOCKET_TEST, async () =>
  withOpenBrief({ readingAfterBrief: "running" }, async ({ pending, clock, polling, heard, say, answer }) => {
    await reached(polling, pending);
    const running = heard(message => message.type === "agent.state" && message.state === "running");
    say("running");
    await reached(running, pending);
    clock.advance(BLOCK_WAIT * 20);
    say("waiting");
    answer();
    const result = await pending;
    assert.equal(result.ok, true, result.reason);
  }));

const TOOL_ANSWER = "engine: bm25\ndocs: 12\nembedder: none (0d): DISABLED";
function toolItem(text: string): Item {
  return { itemId: "tool", revision: 1, recordedAt: null, kind: "tool", toolName: "mcp__cairn-corpus__index_status",
    inputSummary: "", text, clip: { clipped: false }, abandoned: false };
}

const asked = (): Item => reply({ kind: "you", itemId: "asked", text: `Then reply with exactly ${MARKER}.` });

for (const toolName of ["mcp__cairn-corpus__index_status", "cairn-corpus.index_status"]) {
  void test(`the check passes on the answer of ${toolName}`, SOCKET_TEST, async () => withPlane({ transcript: { items: [asked(), { ...toolItem(TOOL_ANSWER), toolName } as Item, reply()] } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, runtime);
    assert.equal(result.ok, true, result.reason);
    const [sent] = markers(plane);
    // The install tests' stand-in model knows these words: change toolCheck in packages/journeys/support/stand-in-model.mts with them.
    assert.equal(sent?.type === "session.prompt" ? sent.prompt : undefined, `Call the index_status tool of the cairn-corpus server once and use no other tool. Then reply with exactly ${MARKER}.`);
  }));
}

for (const [name, items, fault, code] of [
  ["no call", [], "uncertain", "tool-not-called"],
  ["an unreachable host", [{ ...toolItem("[host-unreachable] The corpus host cannot be reached."), failed: true } as Item], "uncertain", "tool-unavailable"],
  ["a tool the agent does not have", [toolItem("Error: No such tool available: mcp__cairn-corpus__index_status")], "uncertain", "tool-missing"],
  ["a call with no result yet", [toolItem("")], "uncertain", "tool-no-answer"],
  ["a call recorded as failed", [{ ...toolItem(TOOL_ANSWER), failed: true } as Item], "uncertain", "tool-failed"],
  ["the same tool on another server", [{ ...toolItem(TOOL_ANSWER), toolName: "my-cairn-corpus.index_status" } as Item], "uncertain", "tool-not-called"],
  ["a server that agy does not have", [{ ...toolItem("tool index_status is not enabled for server cairn-corpus"), toolName: "cairn-corpus.index_status", failed: true } as Item], "uncertain", "tool-missing"],
] as const) {
  void test(`a tool check with ${name} fails as ${fault}`, SOCKET_TEST, async () => withPlane({ transcript: { items: [asked(), ...items, reply()] } }, async ({ plane, runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, runtime);
    assert.deepEqual([result.ok, result.fault, result.code, result.cleanup], [false, fault, code, "gone"], result.reason);
    if (code === "tool-unavailable") assert.match(result.reason ?? "", /The corpus host cannot be reached\./u);
    if (code === "tool-failed") assert.match(result.reason ?? "", /Cairn's tool call failed\./u);
    assert.equal(kills(plane).length, 1);
  }));
}

const filler = (count: number): Item[] => Array.from({ length: count }, (_, at) => reply({ itemId: `filler-${String(at)}`, text: "Working." }));
for (const [name, rows] of [
  ["more than one page of rows follows the prompt", [asked(), toolItem(TOOL_ANSWER), ...filler(45)]],
  ["the prompt stands twice with the call between", [asked(), toolItem(TOOL_ANSWER), asked()]],
] as const) {
  void test(`the tool call is found when ${name}`, SOCKET_TEST, async () => withPlane({ transcript: { items: [...rows, reply()] } }, async ({ runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, runtime);
    assert.equal(result.ok, true, result.reason);
  }));
}

void test("a disconnected older transcript page reports the machine and agent at the deadline", SOCKET_TEST, async () => {
  const deadline = new AbortController();
  await withPlane({ transcript: { items: [asked(), toolItem(TOOL_ANSWER), ...filler(45), reply()] }, requestReplies: message =>
    message.type === "transcript.read" && message.cursor !== undefined
      ? [{ type: "error", requestId: message.requestId, code: "feed-unavailable", message: "Machine is not connected." }] : undefined },
  async ({ runtime }) => {
    const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, { ...runtime, signal: deadline.signal,
      pause: () => { const error = new Error("reply deadline"); deadline.abort(error); return Promise.reject(error); } });
    assert.equal(result.code, "machine-not-connected");
    assert.match(result.reason ?? "", /not connected/u);
    assert.ok(result.reason?.includes(result.name));
  });
});

void test("a transcript without the check's own prompt fails as prompt-not-found", SOCKET_TEST, async () => withPlane({ transcript: { items: [toolItem(TOOL_ANSWER), reply()] } }, async ({ runtime }) => {
  const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, runtime);
  assert.deepEqual([result.fault, result.code], ["uncertain", "prompt-not-found"], result.reason);
}));

for (const [code, stop] of [
  ["time-limit", (limit: AbortController) => limit.abort(new DOMException("Too long.", "TimeoutError"))],
  ["interrupted", (limit: AbortController) => limit.abort()],
  ["connection-lost", (_limit: AbortController, closePeers: () => void) => closePeers()],
] as const) {
  void test(`a check that ends by ${code} names that code and its agent`, SOCKET_TEST, async () => {
    const limit = new AbortController();
    let close = (): void => undefined;
    const onRequest = (message: ClientMessage): void => { if (message.type === "transcript.read") stop(limit, close); };
    await withPlane({ briefTranscript: "absent", onRequest }, async ({ plane, runtime }) => {
      close = plane.closePeers;
      const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: AbortSignal.any([limit.signal, runtime.signal!]) });
      assert.deepEqual([result.ok, result.fault, result.code, result.name], [false, "uncertain", code, planeAgentCheckName(NONCE)], result.reason);
    });
  });
}

void test("a tool answer from before the check's prompt does not pass the check", SOCKET_TEST, async () => withPlane({ transcript: { items: [toolItem(TOOL_ANSWER), asked(), reply()] } }, async ({ runtime }) => {
  const result = await checkPlaneAgent({ ...INPUT, tool: true }, {}, runtime);
  assert.deepEqual([result.ok, result.fault, result.code], [false, "uncertain", "tool-not-called"], result.reason);
}));

void test("a usage limit whose agent may still be running is uncertain", SOCKET_TEST, async () => {
  await withOpenBrief({ output: LIMIT_SCREEN, kill: "refused" }, async ({ pending, clock, armed, polling, say }) => {
    await reached(polling, pending);
    say("blocked");
    await armed;
    clock.advance(BLOCK_WAIT);
    const result = await pending;
    assert.deepEqual([result.cleanup, result.fault, result.code], ["unconfirmed", "uncertain", "usage-limit"], result.reason);
  });
});

void test("the plane's own catch-all code is not read as the daemon's", () => {
  assert.deepEqual(startRefusalFault([{ type: "error", requestId: "spawn", code: "internal", message: "refused" }], "spawn"), { code: "internal", fault: "uncertain" });
});

for (const [daemonCode, fault] of [
  ["claude-signed-out", "outside"], ["gateway_unreachable", "uncertain"], ["mcp-list-unavailable", "uncertain"],
] as const) {
  void test(`a start refused with ${daemonCode} is ${fault}`, SOCKET_TEST, async () => withPlane({ spawnError: { code: "spawn-failed", daemonCode, message: "refused" } }, async ({ runtime }) => {
    const result = await checkPlaneAgent(INPUT, {}, runtime);
    assert.deepEqual([result.ok, result.fault, result.code], [false, fault, daemonCode], result.reason);
  }));
}

void test("a machine that disconnects while its reply is read keeps the plane's code", SOCKET_TEST, async () => {
  await withPlane({ transcript: "offline" }, async ({ runtime }) => {
    const deadline = new AbortController();
    const result = await checkPlaneAgent(INPUT, {}, { ...runtime, signal: deadline.signal,
      pause: () => { const error = new Error("reply deadline"); deadline.abort(error); return Promise.reject(error); } });
    assert.deepEqual([result.ok, result.stage, result.fault, result.code], [false, "reply", "uncertain", "machine-not-connected"], result.reason);
    assert.match(result.reason ?? "", /not connected/u);
    assert.ok(result.reason?.includes(result.name), result.reason);
  });
});

void test("CAI-7329: a check stopped during a start kills the agent once the start is answered", SOCKET_TEST, async () => {
  const stop = new AbortController();
  const onRequest = (message: ClientMessage): void => { if (message.type === "agent.spawn") stop.abort(); };
  await withPlane({ spawn: "held", onRequest }, async ({ plane, runtime }) => {
    let limits = 0;
    const cleanupSignal = (): AbortSignal => {
      limits += 1;
      plane.broadcast({ type: "agent.spawned", requestId: `lane-start-spawn-${planeAgentCheckName(NONCE)}`, nodeId: INPUT.machine,
        agentId: GONE.agentId, name: planeAgentCheckName(NONCE), sessionId: null, paneId: GONE.paneId, parentAgentId: null,
        occurrenceId: GONE.occurrenceId, cairnAgentId: "cai-agent-lane", cairnAgentIdStatus: "recorded" });
      return AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
    };
    const result = await checkPlaneAgent({ ...INPUT, kind: "claude" }, {},
      { ...runtime, signal: AbortSignal.any([stop.signal, runtime.signal!]), cleanupSignal });
    assert.deepEqual([result.cleanup, kills(plane).length, limits], ["gone", 1, 1], result.cleanupReason);
  });
});

void test("setup identifies a person-only question while the first prompt is unanswered", SOCKET_TEST, async () => {
  for (const [kind, screen, code, words] of [
    ["claude", "Make auto mode your default permission mode?", "claude-auto-default", "asks about auto mode"],
    ["codex", "Hooks need review", "hooks-review", "asks to review hooks"],
    ["claude", "Do you trust the files in this folder?", "folder-trust", "asks to trust its folder"],
    ["claude", "Detected a custom API key. Do you want to use this key?", "custom-api-key", "asks about an API key"],
    ["codex", "Sign in with ChatGPT", "codex-sign-in", "asks you to sign in"],
    ["claude", "Claude Code: Select login method", "claude-login", "asks you to sign in"],
    ["claude", "Claude Code: Select your theme", "claude-theme-selection", "asks for a theme"],
    ["claude", "Claude Code: Let's get started", "claude-onboarding", "shows its first-run screen"],
    ["claude", "Welcome to Claude Code!", "claude-welcome", "shows its welcome screen"],
  ] as const) {
    const clock = new SteppedClock();
    const reads = observeStartupReads();
    const deadline = new AbortController();
    let briefSeen!: () => void;
    const brief = new Promise<void>(resolve => { briefSeen = resolve; });
    await withPlane({ output: screen, onRequest: message => {
      if (message.type === "session.prompt" && message.requestId === "lane-start-brief") briefSeen();
    }, requestReplies: message => message.type === "agent.spawn" && kind === "codex" ? [
      { type: "agent.spawned", requestId: message.requestId, nodeId: INPUT.machine, agentId: GONE.agentId, name: message.name,
        sessionId: null, paneId: GONE.paneId, parentAgentId: null, occurrenceId: GONE.occurrenceId },
      { ...GONE, type: "agent.state", name: message.name, sessionId: null, parentAgentId: null, questionId: null, state: "starting", inputReady: false },
    ] : message.type === "session.prompt" && message.requestId === "lane-start-brief" ? [] : undefined }, async ({ plane, runtime }) => {
      const pending = checkPlaneAgent({ ...INPUT, kind }, {}, { ...runtime,
        signal: AbortSignal.any([deadline.signal, runtime.signal!]), promptStallClock: clock, openPlane: reads.open });
      if (kind === "codex") { while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve)); }
      else await Promise.race([brief, pending.then(result => assert.fail(`First prompt was not reached: ${JSON.stringify(result)}`))]);
      for (let step = 0; step < 2; step += 1) {
        const observed = reads.next();
        clock.advance(2_000);
        await Promise.race([observed, pending.then(() => undefined)]);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      deadline.abort();
      const result = await pending;
      assert.equal(result.code, code, result.reason);
      assert.equal(result.fault, "outside", result.reason);
      assert.ok(result.reason?.includes(`${kind} on ${INPUT.machine} ${words}. Start ${kind} there once and answer, then run cairn setup check`), result.reason);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
      assert.equal(kills(plane).length, 1);
      assert.equal(markers(plane).length, 0);
      assert.equal(JSON.stringify(result).includes(screen), false);
      assert.equal(clock.callbacks.size, 0);
    });
  }
});

void test("setup keeps waiting when startup reads disagree or fail", SOCKET_TEST, async () => {
  for (const later of ["working", "unreadable", "other-question", "question-returns"] as const) {
    const clock = new SteppedClock();
    const observedReads = observeStartupReads();
    const deadline = new AbortController();
    let briefSeen!: () => void;
    let reads = 0;
    const brief = new Promise<void>(resolve => { briefSeen = resolve; });
    await withPlane({ onRequest: message => {
      if (message.type === "session.prompt" && message.requestId === "lane-start-brief") briefSeen();
    }, requestReplies: message => {
      if (message.type === "session.prompt" && message.requestId === "lane-start-brief") return [];
      if (message.type !== "pane.recent.read" || !message.requestId.startsWith("setup-startup-screen-")) return undefined;
      reads += 1;
      if (reads > 1 && later === "unreadable") return [{ type: "error", requestId: message.requestId, code: "not-found", message: "Cannot read pane" }];
      const text = reads === 1 || later === "question-returns" && reads === 3 ? "Make auto mode your default permission mode?"
        : later === "other-question" && reads % 2 === 0 ? "Hooks need review" : "still starting";
      return [{ type: "pane.recent", requestId: message.requestId, nodeId: message.nodeId, paneId: message.paneId,
        text, truncated: false, coverage: "complete" }];
    } }, async ({ plane, runtime }) => {
      const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...runtime,
        signal: AbortSignal.any([deadline.signal, runtime.signal!]), promptStallClock: clock, openPlane: observedReads.open });
      await Promise.race([brief, pending.then(result => assert.fail(`First prompt was not reached: ${JSON.stringify(result)}`))]);
      for (let step = 0; step < (later === "question-returns" ? 3 : 2); step += 1) {
        const observed = observedReads.next();
        clock.advance(2_000);
        await Promise.race([observed, pending.then(() => undefined)]);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      deadline.abort();
      const result = await pending;
      assert.ok(reads >= 2, `${later}: ${String(reads)} reads`);
      assert.equal(result.code, "interrupted", result.reason);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
      assert.equal(kills(plane).length, 1);
      assert.equal(clock.callbacks.size, 0);
    });
  }
});

void test("setup discards a late screen reply after cancellation", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const deadline = new AbortController();
  const screen = "Make auto mode your default permission mode?";
  let readId = "";
  let readSeen!: () => void;
  const read = new Promise<void>(resolve => { readSeen = resolve; });
  let connection: Awaited<ReturnType<typeof openPlaneConnection>> | undefined;
  let plane!: FakePlane;
  await withPlane({ onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) {
      readId = message.requestId;
      readSeen();
    }
    if (message.type === "lease.claim" && message.requestId.startsWith("check-lease")) {
      plane.broadcast({ type: "pane.recent", requestId: readId, nodeId: INPUT.machine, paneId: GONE.paneId,
        text: screen, truncated: false, coverage: "complete" });
    }
  }, requestReplies: message => (message.type === "session.prompt" && message.requestId === "lane-start-brief")
    || (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) ? [] : undefined }, async world => {
    plane = world.plane;
    const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...world.runtime,
      signal: AbortSignal.any([deadline.signal, world.runtime.signal!]), promptStallClock: clock,
      openPlane: async (endpoint, signal) => { connection = await openPlaneConnection(endpoint, signal); return connection; } });
    while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
    clock.advance(2_000);
    await Promise.race([read, pending.then(result => assert.fail(`Screen read was not reached: ${JSON.stringify(result)}`))]);
    deadline.abort();
    const result = await pending;
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(JSON.stringify(connection?.history()).includes(screen), false);
    assert.equal(clock.callbacks.size, 0);
  });
});

void test("a single sessionless startup question does not stop setup", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  let plane!: FakePlane;
  let firstSeen!: () => void;
  const first = new Promise<void>(resolve => { firstSeen = resolve; });
  await withPlane({ onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") {
      firstSeen();
    }
  }, requestReplies: message => {
    if (message.type !== "pane.recent.read" || !message.requestId.startsWith("lane-start-screen")) return undefined;
    return [{ type: "pane.recent", requestId: message.requestId, nodeId: message.nodeId, paneId: message.paneId,
      text: message.requestId === "lane-start-screen" ? "Do you trust the contents of this project?" : "still starting",
      truncated: false, coverage: "complete" }];
  } }, async world => {
    plane = world.plane;
    const pending = checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...world.runtime, promptStallClock: clock });
    await Promise.race([first, pending.then(result => assert.fail(`First read was not reached: ${JSON.stringify(result)}`))]);
    while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
    clock.advance(2_000);
    const result = await pending;
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(plane.received.filter(message => message.type === "occurrence.keys").length, 1);
  });
});
void test("a sessionless Codex input-ready reading suppresses old questions", SOCKET_TEST, async () => {
  const clock = new SteppedClock(); const reads = observeStartupReads(); const stop = new AbortController();
  await withPlane({ spawn: "at-prompt-starting", output: "Sign in with ChatGPT" }, async ({ runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, promptStallClock: clock, openPlane: reads.open, signal: AbortSignal.any([stop.signal, runtime.signal!]) });
    while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
    for (let step = 0; step < 2; step += 1) { const observed = reads.next(); clock.advance(2_000); await Promise.race([observed, pending.then(() => undefined)]); await new Promise<void>(resolve => setImmediate(resolve)); }
    stop.abort(); assert.equal((await pending).code, "interrupted");
  });
});

void test("setup sends no second screen read while one is unanswered", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const deadline = new AbortController();
  let readSeen!: () => void;
  const firstRead = new Promise<void>(resolve => { readSeen = resolve; });
  await withPlane({ onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) readSeen();
  }, requestReplies: message => (message.type === "session.prompt" && message.requestId === "lane-start-brief")
    || (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) ? [] : undefined }, async ({ plane, runtime }) => {
    const pending = checkPlaneAgent({ ...INPUT, kind: "claude" }, {}, { ...runtime,
      signal: AbortSignal.any([deadline.signal, runtime.signal!]), promptStallClock: clock });
    while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
    clock.advance(2_000);
    await Promise.race([firstRead, pending.then(result => assert.fail(`Screen read was not reached: ${JSON.stringify(result)}`))]);
    clock.advance(20_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    clock.advance(2_000);
    deadline.abort();
    const result = await pending;
    assert.equal(plane.received.filter(message => message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")).length, 1);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(clock.callbacks.size, 0);
  });
});

for (const [title, kind, fixture, readiness] of [
  ["setup ignores old questions on a ready Claude screen", "claude", "idle-effort-badge", {}],
  ["setup ignores old questions above a Claude suggestion", "claude", "idle-suggestion-ansi", {}],
  ["setup ignores old questions on a ready Codex screen", "codex", "codex-0.179.0-empty-ansi", {}],
  ["setup ignores old questions on a ready Gemini screen", "gemini", "agy-1.6.4-empty-ansi", {}],
  ["setup ignores a question above the startup screen", "claude", "history", {}],
] as const) void test(title, SOCKET_TEST, async () => {
    const clock = new SteppedClock();
    const reads = observeStartupReads();
    let briefSeen!: () => void; const brief = new Promise<void>(resolve => { briefSeen = resolve; });
    const screen = fixture === "history" ? Array.from({ length: STARTUP_SCREEN_LINES }, () => "Starting").join("\n")
      : stripVTControlCharacters(readFileSync(new URL(`../../connector/test/fixtures/claude-input/${fixture}.txt`, import.meta.url), "utf8"));
    let plane!: FakePlane;
    let markerSent = false;
    await withPlane({ output: `Make auto mode your default permission mode?\n${screen}`, onRequest: message => {
      if (message.type === "agent.spawn") setImmediate(() => plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE),
        parentAgentId: null, questionId: null, state: "waiting", ...readiness }));
      if (message.type === "session.prompt" && message.requestId === "lane-start-brief") briefSeen();
      if (message.type === "session.prompt" && message.requestId === "setup-check-prompt") markerSent = true;
    }, requestReplies: message => {
      if (message.type === "agent.spawn") return [{ type: "agent.spawned", requestId: message.requestId, nodeId: INPUT.machine,
        agentId: GONE.agentId, name: message.name, sessionId: null, paneId: GONE.paneId, parentAgentId: null, occurrenceId: GONE.occurrenceId }];
      if (message.type === "session.prompt" && message.requestId === "lane-start-brief") return [];
      if (message.type === "transcript.read" && !markerSent) return [{ type: "transcript.page", requestId: message.requestId,
        nodeId: message.nodeId, sessionId: message.sessionId, items: [reply({ text: "READY" })], cursor: "0", reachedEnd: true }];
      return undefined;
    } }, async world => {
      plane = world.plane;
      const pending = checkPlaneAgent({ ...INPUT, kind }, {}, { ...world.runtime, promptStallClock: clock, openPlane: reads.open });
      await Promise.race([brief, pending.then(result => assert.fail(`First prompt was not reached: ${JSON.stringify(result)}`))]);
      for (let step = 0; step < 2; step += 1) {
        const observed = reads.next(); clock.advance(2_000);
        await Promise.race([observed, pending.then(() => undefined)]);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      plane.broadcast({ type: "prompt.accepted", requestId: "lane-start-brief", nodeId: INPUT.machine,
        sessionId: GONE.sessionId, epoch: 7, startedBy: "working" });
      plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null,
        questionId: null, state: "waiting", ...readiness });
      const result = await pending;
      assert.equal(result.ok, true, `${kind}: ${result.reason}`);
      assert.equal(result.cleanup, "gone", result.cleanupReason);
    });
});

void test("setup stops watching once the first prompt is accepted", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const reads = observeStartupReads();
  let accepted!: () => void;
  const received = new Promise<void>(resolve => { accepted = resolve; });
  const open: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await reads.open(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      const result = match(message);
      if (result !== undefined && message.type === "prompt.accepted" && message.requestId === "lane-start-brief") accepted();
      return result;
    }, waitSignal, fromIndex) };
  };
  await withPlane({ prompt: "text-only", output: "Make auto mode your default permission mode?" }, async ({ plane, runtime }) => {
    const pending = checkPlaneAgent(INPUT, {}, { ...runtime, promptStallClock: clock, openPlane: open });
    await Promise.race([received, pending.then(result => assert.fail(`First prompt was not accepted: ${JSON.stringify(result)}`))]);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (let step = 0; step < 2; step += 1) {
      const observed = clock.callbacks.size === 0 ? undefined : reads.next();
      clock.advance(2_000);
      if (observed !== undefined) await Promise.race([observed, pending.then(() => undefined)]);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "running" });
    plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "waiting" });
    const result = await pending;
    assert.equal(result.ok, true, result.reason);
    assert.equal(plane.received.filter(message => message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")).length, 0);
    assert.equal(clock.callbacks.size, 0);
  });
});

void test("sessionless startup confirmation waits between reads", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  let firstSeen!: () => void;
  let secondSeen = false;
  const first = new Promise<void>(resolve => { firstSeen = resolve; });
  await withPlane({ output: "Do you trust the contents of this project?", onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") {
      firstSeen();
    }
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen-confirm") secondSeen = true;
  } }, async world => {
    const pending = checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...world.runtime, promptStallClock: clock });
    await Promise.race([first, pending.then(result => assert.fail(`First read was not reached: ${JSON.stringify(result)}`))]);
    while (!secondSeen && clock.callbacks.size < 1) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(secondSeen, false);
    clock.advance(2_000);
    const result = await pending;
    assert.equal(result.code, "folder-trust", result.reason);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
  });
});

void test("sessionless setup does not overlap its screen read with the watcher", SOCKET_TEST, async () => {
  const clock = new SteppedClock();
  const deadline = new AbortController();
  let firstSeen!: () => void;
  const first = new Promise<void>(resolve => { firstSeen = resolve; });
  await withPlane({ onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") firstSeen();
  }, requestReplies: message => message.type === "pane.recent.read" && message.requestId.startsWith("lane-start-screen") ? [] : undefined }, async ({ plane, runtime }) => {
    const pending = checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...runtime, promptStallClock: clock,
      signal: AbortSignal.any([deadline.signal, runtime.signal!]) });
    await Promise.race([first, pending.then(result => assert.fail(`First read was not reached: ${JSON.stringify(result)}`))]);
    clock.advance(20_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    deadline.abort();
    const result = await pending;
    assert.equal(plane.received.filter(message => message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")).length, 0);
    assert.equal(result.cleanup, "gone", result.cleanupReason);
    assert.equal(clock.callbacks.size, 0);
  });
});

void test("sessionless startup waits for the watcher's in-flight read", SOCKET_TEST, async () => {
  for (const limitRead of [false, true]) {
  const clock = new SteppedClock();
  const limit = new AbortController();
  const stop = new AbortController();
  const reads = observeStartupReads();
  let plane!: FakePlane;
  let watcherSeen!: () => void; let guardSeen!: () => void;
  let readId = ""; let readCount = 0;
  let released = false; let premature = false;
  let allowReady = false;
  let readySeen!: () => void;
  const ready = new Promise<void>(resolve => { readySeen = resolve; });
  const open: OpenPlaneConnection = async (endpoint, signal) => {
    const connection = await reads.open(endpoint, signal);
    return { ...connection, waitFor: (match, waitSignal, fromIndex) => connection.waitFor(message => {
      if (message.type === "agent.state" && message.state === "starting" && message.inputReady === true && !allowReady) return undefined;
      const result = match(message);
      if (result !== undefined && message.type === "agent.state" && message.state === "starting" && message.inputReady === true) readySeen();
      return result;
    }, waitSignal, fromIndex) };
  };
  const watcher = new Promise<void>(resolve => { watcherSeen = resolve; });
  const guard = new Promise<void>(resolve => { guardSeen = resolve; });
  await withPlane({ spawn: "at-prompt-starting", onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) { readId = message.requestId; readCount += 1; if (readCount === 2) watcherSeen(); }
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") { premature = !released; guardSeen(); }
  }, requestReplies: message => {
    if (message.type === "pane.recent.read" && message.requestId.startsWith("setup-startup-screen-")) return readCount === 1
      ? [{ type: "pane.recent", requestId: message.requestId, nodeId: message.nodeId, paneId: message.paneId,
        text: "Do you trust the contents of this project?", truncated: false, coverage: "complete" }] : [];
    return undefined;
  } }, async world => {
    plane = world.plane;
    const pending = checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, { ...world.runtime, promptStallClock: clock, openPlane: open,
      signal: AbortSignal.any([stop.signal, world.runtime.signal!]), inputWaitSignal: () => limit.signal.aborted ? stop.signal : limit.signal });
    while (clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve));
    const first = reads.next(); clock.advance(2_000); await first;
    await new Promise<void>(resolve => setImmediate(resolve)); clock.advance(2_000);
    await Promise.race([watcher, pending.then(result => assert.fail(`No watcher read: ${JSON.stringify(result)}`))]);
    allowReady = true;
    plane.broadcast({ ...GONE, type: "agent.state", name: planeAgentCheckName(NONCE), parentAgentId: null,
      questionId: null, state: "starting", sessionId: null, inputReady: true });
    await Promise.race([ready, pending.then(result => assert.fail(`Ready state was not reached: ${JSON.stringify(result)}`))]);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (limitRead) { limit.abort(); await new Promise<void>(resolve => setImmediate(resolve)); if (clock.callbacks.size > 0) clock.advance(2_000);
      await Promise.race([guard, pending.then(result => assert.fail(`No direct read: ${JSON.stringify(result)}`))]);
      const result = await pending; assert.equal(result.ok, true, result.reason); return; }
    if (clock.callbacks.size > 0) { clock.advance(2_000); await guard; }
    released = true;
    plane.broadcast({ type: "pane.recent", requestId: readId, nodeId: INPUT.machine, paneId: GONE.paneId,
      text: "Do you trust the contents of this project?", truncated: false, coverage: "complete" });
    let completed = false; void pending.then(() => { completed = true; });
    if (!premature) { while (!completed && clock.callbacks.size === 0) await new Promise<void>(resolve => setImmediate(resolve)); if (!completed) clock.advance(2_000); }
    const result = await pending;
    assert.equal(premature, false);
    assert.equal(result.ok, true, result.reason);
  });
  }
});

void test("a sessionless agent that has worked is not at a startup question", SOCKET_TEST, async () => {
  let plane!: FakePlane;
  await withPlane({ output: "Do you trust the contents of this project?", onRequest: message => {
    if (message.type === "pane.recent.read" && message.requestId === "lane-start-screen") plane.broadcast({ ...GONE, type: "agent.state",
      name: planeAgentCheckName(NONCE), parentAgentId: null, questionId: null, state: "starting", sessionId: null, inputReady: true, hasWorked: true });
  } }, async world => {
    plane = world.plane;
    const result = await checkPlaneAgent({ ...INPUT, kind: "gemini" }, {}, world.runtime);
    assert.equal(result.ok, true, result.reason);
    assert.equal(plane.received.filter(message => message.type === "occurrence.keys").length, 1);
  });
});
