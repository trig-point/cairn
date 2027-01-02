import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract";
import type { AgentGoneMessage, AgentKillReportMessage, AgentStateMessage, ClientMessage, ServerMessage, UsageGetMessage } from "@cairn/contract";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { readFleetRoster, type UsageSnapshot } from "@cairn/contract/fleet";
import { WebSocketServer } from "ws";
import { closeLaneAndReport, errnoCause, findLane, laneKill, readLaneSnapshot, openPlaneConnection, openPlaneConnectionWithRetry, PLANE_DIAL_ATTEMPT_TIMEOUT_MS, PlaneConnectionError, readPlaneUsageOnConnection, USAGE_LIMITS_POLL_MS, USAGE_LIMITS_WAIT_MS, type PlaneConnection, type PlaneEndpoint } from "../src/plane-client.ts";

import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

/** A retry clock whose waits pass at once, so the test owns the elapsed time. */
function steppedClock(): RetryClock {
  let instant = 0;
  return { now: () => instant, wait: milliseconds => { instant += milliseconds; return Promise.resolve(); } };
}

function endpointAt(port: number): PlaneEndpoint {
  return { url: `ws://127.0.0.1:${String(port)}/ws`, origin: `http://127.0.0.1:${String(port)}`, protocols: ["cairn-auth-v1"], headers: {}, credentialFiles: ["credential.json"] };
}

async function connectCause(endpoint: PlaneEndpoint) {
  const error = await openPlaneConnection(endpoint, new AbortController().signal).then(() => undefined, (failure: unknown) => failure);
  assert.ok(error instanceof PlaneConnectionError, String(error));
  return { cause: error.connectCause, message: error.message };
}

async function listening(context: TestContext, server: { listen(port: number, host: string, done: () => void): unknown; address(): unknown; close(): unknown }): Promise<number> {
  await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
  context.after(() => { server.close(); });
  return (server.address() as AddressInfo).port;
}

void test("a refused connection, a 503 upgrade and a 1013 close each keep their cause", async context => {
  const closed = createNetServer();
  const closedPort = await listening(context, closed);
  await new Promise<void>(done => closed.close(() => done()));
  assert.deepEqual(await connectCause(endpointAt(closedPort)), { cause: { errno: "ECONNREFUSED" },
    message: `plane connection to ${endpointAt(closedPort).url} failed with the credentials in credential.json (ECONNREFUSED)` });

  const restarting = createHttpServer();
  restarting.on("upgrade", (_request, socket) => { socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); });
  const restartingPort = await listening(context, restarting);
  assert.deepEqual((await connectCause(endpointAt(restartingPort))).cause, { status: 503 });

  const starting = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => "cairn-auth-v1" });
  await new Promise<void>(done => starting.once("listening", done));
  context.after(() => { starting.close(); });
  starting.on("connection", socket => socket.close(1013, "still starting"));
  assert.deepEqual(await connectCause(endpointAt((starting.address() as AddressInfo).port)),
    { cause: { close: 1013 }, message: "plane connection closed (1013: still starting)" });
});

const endpoint = endpointAt(1);
const refusedOnce = () => Promise.reject(new PlaneConnectionError("plane connection to the host failed (ECONNREFUSED)", { errno: "ECONNREFUSED" }));
const connection = { close: () => undefined } as unknown as PlaneConnection;

void test("the plane is retried while it refuses, and the connection that opens is returned", async () => {
  const clock = steppedClock();
  let opens = 0;
  const opened = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock,
    open: () => ++opens < 4 ? refusedOnce() : Promise.resolve(connection) });
  assert.deepEqual([opened, opens, clock.now()], [connection, 4, 1_750]);
});

void test("a plane refused past the budget fails naming the last cause, with a progress line after 2 s", async () => {
  const clock = steppedClock();
  const lines: string[] = [];
  let opens = 0;
  const failure = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock, report: line => lines.push(line),
    open: () => { opens += 1; return refusedOnce(); } }).then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof PlaneConnectionError);
  assert.equal(failure.message, "plane connection to the host failed (ECONNREFUSED); gave up after 15s");
  assert.deepEqual(failure.connectCause, { errno: "ECONNREFUSED" });
  assert.equal(opens, 11);
  assert.deepEqual(lines, ["3", "5", "7", "9", "11", "13"].map(seconds => `cairn: waiting for the plane: ECONNREFUSED (${seconds}s)`));
});

void test("a refusal that is not a restart is not retried", async () => {
  const clock = steppedClock();
  let opens = 0;
  const unauthorized = new PlaneConnectionError("plane connection failed (HTTP 401)", { status: 401 });
  const hello = new Error("plane refused the hello: unauthorized: no");
  for (const error of [unauthorized, hello]) {
    const failure = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, { clock,
      open: () => { opens += 1; return Promise.reject(error); } }).then(() => undefined, (thrown: unknown) => thrown);
    assert.equal(failure, error);
  }
  assert.deepEqual([opens, clock.now()], [2, 0]);
});

void test("transient DNS, timeout and unreachable errnos map to retryable causes and retry while TLS cert, pin and auth errors fail immediately", async () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });
  for (const code of ["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"]) {
    const cause = errnoCause(coded(code));
    assert.deepEqual(cause, { errno: code }, code);
    const clock = steppedClock();
    let opens = 0;
    const opened = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, {
      clock,
      open: () => ++opens === 1 ? Promise.reject(new PlaneConnectionError(`failed (${code})`, cause)) : Promise.resolve(connection),
    });
    assert.deepEqual([opened, opens, clock.now()], [connection, 2, 250], code);
  }
  assert.deepEqual(errnoCause(new AggregateError([coded("ENETUNREACH"), coded("ETIMEDOUT")])), { errno: "ENETUNREACH" });
  assert.equal(errnoCause(new AggregateError([coded("ENETUNREACH"), coded("DEPTH_ZERO_SELF_SIGNED_CERT")])), undefined);

  for (const code of ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_PIN_MISMATCH"]) {
    assert.equal(errnoCause(coded(code)), undefined, code);
  }
  for (const fatal of [
    new PlaneConnectionError("tls cert failed", undefined),
    new PlaneConnectionError("plane connection failed (HTTP 401)", { status: 401 }),
    new PlaneConnectionError("plane connection failed (HTTP 403)", { status: 403 }),
    new Error("plane refused the hello: unauthorized: denied"),
  ]) {
    const clock = steppedClock();
    let opens = 0;
    const failure = await openPlaneConnectionWithRetry(endpoint, new AbortController().signal, {
      clock, open: () => { opens += 1; return Promise.reject(fatal); },
    }).then(() => undefined, (error: unknown) => error);
    assert.equal(failure, fatal);
    assert.deepEqual([opens, clock.now()], [1, 0]);
  }
});

void test("a stalled WebSocket upgrade times out per attempt with retryable ETIMEDOUT and succeeds on retry",
  { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async context => {
  assert.equal(PLANE_DIAL_ATTEMPT_TIMEOUT_MS, 4_000);
  const server = createHttpServer();
  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => "cairn-auth-v1" });
  const stalled = new Set<{ destroy(): unknown }>();
  let upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    upgrades += 1;
    if (upgrades === 1) {
      stalled.add(socket);
      socket.once("close", () => { stalled.delete(socket); });
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      ws.on("message", () => {
        ws.send(JSON.stringify({
          type: "hello.ack", requestId: "lane-start-hello",
          protocolVersion: PROTOCOL_VERSION_MAX,
          protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
          capabilities: [], ownerId: "fixture",
        }));
      });
    });
  });
  context.after(() => {
    for (const socket of stalled) socket.destroy();
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
  const addr = endpointAt(await listening(context, server));

  const timedOut = await openPlaneConnection(addr, AbortSignal.timeout(400), { attemptTimeoutMs: 60 })
    .then(() => undefined, (error: unknown) => error);
  assert.ok(timedOut instanceof PlaneConnectionError, String(timedOut));
  assert.deepEqual(timedOut.connectCause, { errno: "ETIMEDOUT" });

  upgrades = 0;
  const plane = await openPlaneConnectionWithRetry(addr, AbortSignal.timeout(2_000), { clock: steppedClock(), attemptTimeoutMs: 60 });
  try {
    assert.equal(upgrades, 2);
    assert.ok(plane.history().some(message => message.type === "hello.ack"));
  } finally { plane.close("terminate"); }
});

void test("a stalled hello.ack times out per attempt with retryable ETIMEDOUT and succeeds on retry",
  { timeout: HOST_SERVICE_TEST_HANG_CEILING_MS }, async context => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => "cairn-auth-v1" });
  await new Promise<void>(done => wss.once("listening", done));
  context.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
  let connections = 0;
  wss.on("connection", ws => {
    const attempt = ++connections;
    ws.on("message", () => {
      if (attempt === 1) return;
      ws.send(JSON.stringify({
        type: "hello.ack", requestId: "lane-start-hello",
        protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [], ownerId: "fixture",
      }));
    });
  });
  const addr = endpointAt((wss.address() as AddressInfo).port);

  const timedOut = await openPlaneConnection(addr, AbortSignal.timeout(400), { attemptTimeoutMs: 60 })
    .then(() => undefined, (error: unknown) => error);
  assert.ok(timedOut instanceof PlaneConnectionError, String(timedOut));
  assert.deepEqual(timedOut.connectCause, { errno: "ETIMEDOUT" });

  connections = 0;
  const plane = await openPlaneConnectionWithRetry(addr, AbortSignal.timeout(2_000), { clock: steppedClock(), attemptTimeoutMs: 60 });
  try {
    assert.equal(connections, 2);
    assert.ok(plane.history().some(message => message.type === "hello.ack"));
  } finally { plane.close("terminate"); }
});

const baseSnapshot = (limitsReading?: true): UsageSnapshot => ({
  version: 2, evaluatedAt: "2026-12-28T12:00:00.000Z", nextFreshnessInMs: null,
  providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
  gemini: limitsReading === true
    ? { status: "unavailable", reason: "reading", limitsReading: true }
    : { status: "available", accounts: { status: "read", rows: [], readAt: "2026-12-28T12:00:00.000Z", stale: false },
      keys: { status: "read", rows: [], readAt: "2026-12-28T12:00:00.000Z", stale: false } },
});

function fakeUsagePlane(respond: (request: UsageGetMessage, attempt: number) => ServerMessage | "hang" | "close") {
  const sent: ClientMessage[] = [];
  const received: ServerMessage[] = [];
  let closed: Error | undefined;
  let pending: ((message: ServerMessage) => void) | undefined;
  let pendingFail: ((error: Error) => void) | undefined;
  const plane: PlaneConnection = {
    send(message) {
      sent.push(message);
      if (!("version" in message) || typeof message.version !== "number") return;
      const reply = respond(message, sent.length);
      queueMicrotask(() => {
        if (reply === "hang") return;
        if (reply === "close") {
          closed = new Error("closed");
          pendingFail?.(closed);
          return;
        }
        received.push(reply);
        pending?.(reply);
      });
    },
    history: () => [...received],
    waitFor(match, signal, fromIndex = 0) {
      for (const message of received.slice(fromIndex)) {
        const hit = match(message);
        if (hit !== undefined) return Promise.resolve(hit);
      }
      if (closed !== undefined) return Promise.reject(closed);
      return new Promise((resolve, reject) => {
        const onAbort = (): void => { pending = undefined; pendingFail = undefined; reject(new Error(String(signal.reason))); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        pending = (message) => {
          const hit = match(message);
          if (hit === undefined) return;
          signal.removeEventListener("abort", onAbort);
          pending = undefined; pendingFail = undefined;
          resolve(hit);
        };
        pendingFail = (error) => {
          signal.removeEventListener("abort", onAbort);
          pending = undefined; pendingFail = undefined;
          reject(error);
        };
      });
    },
    closedError: () => closed,
    close: () => { closed = new Error("closed"); },
  };
  return { plane, sent };
}

void test("the shared usage loop defaults limits off, polls once a second up to 20s, and keeps the last good answer", async () => {
  assert.deepEqual([USAGE_LIMITS_WAIT_MS, USAGE_LIMITS_POLL_MS], [20_000, 1_000]);
  const reading = baseSnapshot(true);
  const settled = baseSnapshot();

  const defaultRun = fakeUsagePlane((request) => ({ type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(settled) }));
  const defaultResult = await readPlaneUsageOnConnection(defaultRun.plane, new AbortController().signal, { clock: steppedClock() });
  assert.equal(defaultResult.ok, true);
  assert.equal("limits" in defaultRun.sent[0]!, false, "limits is off by default");

  const pollClock = steppedClock();
  const polled = fakeUsagePlane((request, attempt) => ({
    type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(attempt < 4 ? reading : settled),
  }));
  const pollResult = await readPlaneUsageOnConnection(polled.plane, new AbortController().signal, { limits: true, clock: pollClock });
  assert.deepEqual(pollResult, { ok: true, snapshot: settled });
  assert.equal(polled.sent.length, 4);
  assert.equal(pollClock.now(), 3_000);
  assert.equal(polled.sent.every((frame) => "limits" in frame && frame.limits === true), true);

  const cappedClock = steppedClock();
  const capped = fakeUsagePlane((request) => ({ type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) }));
  const cappedResult = await readPlaneUsageOnConnection(capped.plane, new AbortController().signal, { limits: true, clock: cappedClock });
  assert.deepEqual(cappedResult, { ok: true, snapshot: reading });
  assert.equal(capped.sent.length, 20);
  assert.equal(cappedClock.now(), 19_000);

  const dropped = fakeUsagePlane((request, attempt) => attempt === 1
    ? { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) } : "close");
  const droppedResult = await readPlaneUsageOnConnection(dropped.plane, new AbortController().signal, { limits: true, clock: steppedClock() });
  assert.deepEqual(droppedResult, { ok: true, snapshot: reading }, "late close still returns the last good answer");

  const recovered = fakeUsagePlane((request, attempt) => attempt === 1 ? "hang"
    : { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(settled) });
  const recoveredResult = await readPlaneUsageOnConnection(recovered.plane, new AbortController().signal,
    { limits: true, clock: steppedClock(), questionMs: 20, totalMs: 70, intervalMs: 10 });
  assert.deepEqual(recoveredResult, { ok: true, snapshot: settled });
  assert.equal(recovered.sent.length, 2);

  const hung = fakeUsagePlane(() => "hang");
  const hungResult = await readPlaneUsageOnConnection(hung.plane, new AbortController().signal,
    { limits: true, clock: steppedClock(), questionMs: 15, totalMs: 30, intervalMs: 10 });
  assert.equal(hungResult.ok, false);
  assert.equal(!hungResult.ok && hungResult.kind, "no-answer");

  const outerTimeout = new AbortController();
  const timedPlane = fakeUsagePlane((request, attempt) => {
    if (attempt === 2) {
      outerTimeout.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      return "hang";
    }
    return { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) };
  });
  assert.deepEqual(
    await readPlaneUsageOnConnection(timedPlane.plane, outerTimeout.signal, { limits: true, clock: steppedClock() }),
    { ok: true, snapshot: reading },
    "outer timeout still returns the last good snapshot",
  );

  const userAbort = new AbortController();
  const cancelledPlane = fakeUsagePlane((request, attempt) => {
    if (attempt === 2) {
      userAbort.abort(new DOMException("The operation was aborted", "AbortError"));
      return "hang";
    }
    return { type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(reading) };
  });
  const cancelledResult = await readPlaneUsageOnConnection(cancelledPlane.plane, userAbort.signal, { limits: true, clock: steppedClock() });
  assert.equal(cancelledResult.ok, false, "caller abort ends without an answer even when a prior snapshot existed");
  assert.equal(!cancelledResult.ok && cancelledResult.kind, "no-answer");
});

const lane: AgentStateMessage = {type: "agent.state", nodeId: "member", name: "build", agentId: "term-1", occurrenceId: "launch-1",
  paneId: "pane-1", sessionId: null, parentAgentId: null, questionId: null, state: "starting", agentKind: "claude"};
const up = {type: "agent.feed.status", nodeId: "member", status: "feed-available", rosterComplete: true} as const;
const second = {...up, nodeId: "other"};

void test("lane lookup requires a reported feed and a single target across the searched machines", () => {
  const lookup = (history: ServerMessage[], reported: string[], machine?: string) =>
    findLane({roster: readFleetRoster(history, "member"), reported}, "build", machine, "machine", "stop an agent");
  const target = lookup([up, lane], ["member"], "member");
  assert.equal(laneKill(target, "stop", {}).sessionId, "occurrence/launch-1");
  assert.throws(() => lookup([lane], []), /fleet agent list has not arrived/u);
  assert.throws(() => lookup([up, lane], ["member"], "other"), /agent list unavailable: other/u);
  assert.throws(() => lookup([lane, {...up, status: "feed-unavailable"}], ["member"]), /member is offline/u);
  assert.throws(() => lookup([lane, {...up, rosterComplete: false}], ["member"], "member"), /agent list has not arrived/u);
  assert.throws(() => lookup([up, second, lane, {...lane, nodeId: "other"}], ["member", "other"]), /several machines; add machine/u);
  assert.throws(() => lookup([up, lane, {...lane, occurrenceId: "another"}], ["member"]), /ambiguous on member/u);
});

function stopDepartures(scenario: string, gone: AgentGoneMessage): AgentGoneMessage[] {
  switch (scenario) {
    case "wrong-node": return [{...gone, nodeId: "other"}];
    case "wrong-occurrence": return [{...gone, occurrenceId: "other-launch"}];
    case "implicit-node": return [{...gone, nodeId: undefined}];
    case "pre-send":
    case "joined-listed": return [];
    default: return [gone];
  }
}

function stopReport(scenario: string, report: AgentKillReportMessage): AgentKillReportMessage {
  switch (scenario) {
    case "zombie": return {...report, fullyRemoved: false, zombies: [{pid: 23, basename: "node", label: "agent"}]};
    case "incomplete": return {...report, fullyRemoved: false};
    case "partial": return {...report, fullyRemoved: false, coverage: "partial", unobservedCount: 2};
    case "survivors": return {...report, verdict: "survivors", fullyRemoved: false,
      survivors: [{pid: 24, basename: "node", label: "started-by-agent"}]};
    default: return report;
  }
}

void test("the shared kill runner correlates reports and departure and distinguishes incomplete evidence",
  {timeout: HOST_SERVICE_TEST_HANG_CEILING_MS}, async context => {
  const server = new WebSocketServer({host: "127.0.0.1", port: 0, handleProtocols: () => "cairn-auth-v1"});
  await new Promise<void>(done => server.once("listening", done));
  context.after(() => { for (const peer of server.clients) peer.terminate(); server.close(); });
  const address = endpointAt((server.address() as AddressInfo).port);
  let scenario = "";
  let abort = new AbortController();
  const departure = {type: "agent.gone", nodeId: "member", agentId: lane.agentId, paneId: lane.paneId,
    occurrenceId: lane.occurrenceId, sessionId: null, reason: "pane-closed"} as const;
  server.on("connection", socket => socket.on("message", raw => {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : (raw instanceof ArrayBuffer ? Buffer.from(raw) : raw);
    const request = JSON.parse(bytes.toString("utf8")) as ClientMessage;
    const send = (message: ServerMessage) => socket.send(JSON.stringify(message));
    if (request.type === "hello") {
      send({type: "hello.ack", requestId: request.requestId, protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: {min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX}, capabilities: [], ownerId: "fixture"});
    }
    if (request.type === "agent.feed.subscribe") {
      if (scenario === "subscription") send({type: "error", requestId: request.requestId, code: "feed-unavailable", message: "no snapshot"});
      else {
        send(up);
        if (scenario === "pre-send") send(departure);
        send(lane);
      }
    }
    if (request.type === "lease.release") send({type: "error", requestId: request.requestId, code: "no-lease", message: "no fence lease"});
    if (request.type !== "agent.kill") return;
    const {requestId, nodeId, agentId, sessionId, occurrenceId, paneId} = request;
    const identity = {requestId, nodeId, agentId, sessionId, occurrenceId, paneId};
    const acknowledge = {type: "agent.kill.ack", ...identity, daemonResult: "accepted"} as const;
    const report: AgentKillReportMessage = {type: "agent.kill.report", ...identity, revision: 1, departure: "pane-closed-seen", verdict: "none-running",
      fullyRemoved: true, agentProcess: "gone", agentIdentified: true, coverage: "complete", unobservedCount: 0, survivors: [], zombies: []};
    const gone = {type: "agent.gone", nodeId, agentId, paneId, occurrenceId, sessionId: null, reason: "pane-closed"} as const;
    if (scenario === "timeout") { abort.abort(new DOMException("stop deadline", "TimeoutError")); return; }
    if (scenario === "internal") { send({type: "error", requestId, code: "internal", message: "host error"}); return; }
    send({...acknowledge, agentId: "other-agent", daemonResult: "unknown"});
    for (const departed of stopDepartures(scenario, gone)) send(departed);
    if (scenario === "joined" || scenario === "joined-listed") { send(acknowledge); return; }
    send({...acknowledge, reportDueMs: 1_000});
    send({type: "agent.kill.stalled", ...identity, requestId: "other-request", waitedMs: 99, evidence: "departure-timeout"});
    send({...report, occurrenceId: "other-launch", fullyRemoved: false});
    send({...report, revision: 2, fullyRemoved: false});
    if (scenario === "survivors") {
      send({type: "agent.kill.stalled", ...identity, waitedMs: 42, evidence: "departure-timeout"});
    }
    send(stopReport(scenario, report));
  }));
  for (const [name, kind, evidence] of [
    ["early-gone", "closed", /nothing left running/u], ["joined", "joined", /no process report; gone from the roster/u],
    ["implicit-node", "closed", /nothing left running/u],
    ["wrong-node", "unconfirmed", /still listed in the roster/u],
    ["wrong-occurrence", "unconfirmed", /still listed in the roster/u],
    ["pre-send", "unconfirmed", /still listed in the roster/u],
    ["joined-listed", "unconfirmed", /close accepted, no process report; still listed in the roster/u],
    ["zombie", "uncertain-report", /zombie pid 23/u], ["partial", "uncertain-report", /2 processes unobserved/u],
    ["incomplete", "uncertain-report", /process removal not confirmed/u],
    ["survivors", "survivors", /pid 24/u], ["internal", "unconfirmed", /internal: host error/u], ["timeout", "unconfirmed", /stop deadline/u],
    ["subscription", "refused", /no snapshot/u],
  ] as const) {
    await context.test(name, async () => {
      scenario = name;
      abort = new AbortController();
      const plane = await openPlaneConnection(address, abort.signal);
      const snapshot = readLaneSnapshot(plane, {feedId: "feed", fenceId: "fence", nodeId: "member", signal: abort.signal});
      try {
        if (name === "subscription") { await assert.rejects(snapshot, evidence); return; }
        const target = findLane(await snapshot, "build", "member", "machine", "stop an agent");
        const outcome = await closeLaneAndReport(plane, laneKill(target, "stop", {}), target.name, abort.signal, 0);
        assert.equal(outcome.kind, kind, name);
        assert.ok("text" in outcome);
        assert.match(outcome.text, evidence);
        if (name === "joined-listed") assert.doesNotMatch(outcome.text, /the pane closed/u);
        assert.deepEqual(outcome.evidence, name === "survivors" ? ["build on member: pane departure not seen after 42 ms (departure-timeout)"] : []);
      } finally { plane.close("terminate"); }
    });
  }
});
