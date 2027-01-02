import { START_REFUSAL_DISPLAY, GEMINI_GATEWAY_REFUSALS, GITHUB_WITHOUT_REPOSITORY_REFUSALS, MUSE_GATEWAY_REFUSALS, MUSE_UNCHECKED_REFUSALS } from "../src/fleet.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { ConnectorJoinPendingFrame } from "../src/fleet.ts";
import {
  CONNECTOR_PROTOCOL_VERSION,
  HARNESS_END_REFUSALS,
  AGENT_REPORT_UPLINK_VERSION, MAX_AGENT_REPORT_BYTES, projectConnectorAgentReport, type AgentReportFrame,
  CONNECTOR_PROTOCOL_VERSION_MIN,
  REVIEW_HISTORY_PROTOCOL_VERSION, REVIEW_HISTORY_ATTEMPT_MS, MAX_REVIEW_HISTORY_FRAME_BYTES, REVIEW_HISTORY_MCP_TOOLS,
  ReviewHistorySender, ReviewHistoryTransfer, sendReviewHistoryText, reviewHistoryToolRoute,
  parseLocalReviewHistoryOperation, parseLocalReviewJudgeReply, parseReviewHistoryConnectorFrame, parseReviewHistorySidecarFrame, parseReviewRequest,
  encodeReviewHistoryFrame, prepareReviewHistoryRelay, authorizeReviewHistoryServe, acceptReviewHistoryReply, reviewHistoryDeliveryFailure,
  type ReviewHistoryLeg, type ReviewHistoryRequest, type ReviewHistoryServeReply,
  MACHINE_TOKEN_SUBPROTOCOL_PREFIX,
  MachineCredentialError,
  UplinkWireError,
  decodeMachineSubprotocol,
  heartbeatAckNonce,
  machineSubprotocols,
  parseConnectorFrame,
  parseMachineCredential,
  parseRawFeedEvent,
  parseSidecarFrame,
  serializeFrame,
  serializeHeartbeat,
  type ConnectorToSidecarFrame,
  type SidecarToConnectorFrame,
} from "../src/fleet.ts";

import fc from "fast-check";
import { GITHUB_WEB_ORIGIN } from "../src/config-values.ts";
import { diskSpaceText, judgeDisk } from "../src/machine-disk.ts";
import { parseMachineLoad } from "../src/fleet/machine-load.ts";
import { MAX_PANE_RESIZE_DIMENSION, MIN_PANE_RESIZE_DIMENSION } from "../src/config.ts";
import {
  newestPaneReadRows,
  paneReadRowCount,
  UPLINK_ACTION_NAMES,
  UPLINK_REFUSAL_CODES,
  MCP_LIST_REFUSAL_CAUSES,
  AGENT_UNKNOWN_REASONS,
  CAPTURE_UNOBSERVED_REASONS,
  PROCESS_LABELS,
  PROCESS_TABLE_FAILURES,
  type AcceptedActionResult,
  type AgentStartActionPayload,
  type AgentStartActionResult,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type ConnectorFenceAckFrame,
  type ConnectorFenceFrame,
  type ConnectorHelloAckFrame,
  type ConnectorHelloFrame,
  type CancelActionPayload,
  type CancelActionResult,
  type DirectoryListActionPayload,
  type DirectoryListActionResult,
  type DirectoryResolveActionPayload,
  type DirectoryResolveActionResult,
  type KeysInputActionPayload,
  type PaneOccupancyActionResult,
  type PaneReadActionPayload,
  type PaneResizeActionPayload,
  type PaneResizeActionResult,
  type PaneReadActionResult,
  type PaneReadinessActionResult,
  type PaneTargetActionPayload,
  type TextInputActionPayload,
  type UplinkActionName,
  type UplinkRefusalCode,
  type UplinkRefusalReason,
  type WorkspaceCreateActionPayload,
  managedStartForeground,
  type WorkspaceCreateActionResult,
} from "../src/fleet.ts";

void test("the MCP list refusal cause table has exactly the fixed entries", () => {
  assert.deepEqual(MCP_LIST_REFUSAL_CAUSES, {
    timeout: "Codex MCP server list timed out",
    invalidOutput: "Codex MCP server list returned invalid output",
    unavailable: "Could not read the Codex MCP server list",
    detailsUnavailable: "Could not read Codex MCP server details",
  });
});

void test("a listed restart reply parses unchanged, and an entry without a reason is refused by field", () => {
  const entry = { cairnAgentId: "agent-1", name: "lane-1", kind: "claude", paneId: "w1:p1", reason: "no pane", working: true };
  const reply = (entries: readonly object[]) => JSON.stringify({ type: "connector.action.reply", requestId: "not-back", action: "agent.restarts",
    outcome: "ok", result: { state: "listed", since: "2026-12-23T12:00:00.000Z", entries } });
  assert.deepEqual(parseConnectorFrame(reply([entry])), JSON.parse(reply([entry])));
  const without = { ...entry, reason: undefined };
  assert.throws(() => parseConnectorFrame(reply([without])), (error: unknown) => error instanceof UplinkWireError && error.message.includes("reason"));
});

void test("a Codex version refusal carries the required version and only a version, none or unreadable as found", () => {
  const frame = (reason: Readonly<Record<string, unknown>>) => JSON.stringify({ type: "connector.action.reply", requestId: "start-1",
    action: "agent.start", outcome: "refused", reason: { code: "codex-version-mismatch", requiredVersion: "0.175.0", ...reason } });
  for (const found of ["0.174.0", "none", "unreadable"]) {
    assert.partialDeepStrictEqual(parseConnectorFrame(frame({ found })), { reason: { code: "codex-version-mismatch", requiredVersion: "0.175.0", found } });
  }
  for (const reason of [{ found: "missing" }, { found: "codex-cli 0.174.0" }, { found: "0.177.3-rc.1+build.1" }, { found: `0.174.0+${"a".repeat(4096)}` },
    { found: "0.174.0", requiredVersion: "latest" }, {}, { found: "none", cause: "Herdr refused the launch." }]) {
    assert.throws(() => parseConnectorFrame(frame(reason)), UplinkWireError, JSON.stringify(reason));
  }
});

void test("a Gemini model mismatch refusal and settlement carry bounded model labels and agentEnded", () => {
  const refusalFrame = (reason: Readonly<Record<string, unknown>>) => JSON.stringify({
    type: "connector.action.reply", requestId: "start-1", action: "agent.start", outcome: "refused",
    reason: { code: "gemini-model-mismatch", ...reason },
  });
  for (const agentEnded of [true, false]) {
    const valid = { requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded };
    assert.partialDeepStrictEqual(parseConnectorFrame(refusalFrame(valid)), { reason: { code: "gemini-model-mismatch", ...valid } });
  }
  for (const invalid of [{ requestedModel: "", actualModel: "Gemini 4 Neon (High)", agentEnded: true },
    { requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "a".repeat(161), agentEnded: true },
    { requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: "yes" }]) {
    assert.throws(() => parseConnectorFrame(refusalFrame(invalid)), UplinkWireError, JSON.stringify(invalid));
  }
  const attemptFrame = JSON.stringify({
    type: "connector.action.reply", requestId: "attempt-1", action: "agent.start.attempt", outcome: "ok",
    result: {
      kind: "bound", start: "consumed",
      pane: { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" },
      receipt: { result: { paneId: "w1:p1", agentId: "term-1", sessionId: null } },
      settlement: {
        kind: "model-mismatch", attemptId: "attempt-1",
        requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true,
      },
    },
  });
  assert.partialDeepStrictEqual(parseConnectorFrame(attemptFrame), {
    result: { settlement: { kind: "model-mismatch", attemptId: "attempt-1", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true } },
  });
});

void test("an installed agy model refusal names only a gateway model on start and switch", () => {
  for (const action of ["agent.start", "agent.switch"]) {
    const reply = (cause: string) => JSON.stringify({ type: "connector.action.reply", requestId: "request", action,
      outcome: "refused", reason: { code: "launch-precondition-failed", cause } });
    const valid = reply("Installed agy does not list gemini-3.1-flash-lite-preview.");
    assert.deepEqual(parseConnectorFrame(valid), JSON.parse(valid));
    assert.throws(() => parseConnectorFrame(reply("Installed agy does not list arbitrary-model.")), UplinkWireError);
  }
});

void test("only a refused agent.start names the folder of a conversation, within its bounds", () => {
  const frame = (reason: Readonly<Record<string, unknown>>, over: Readonly<Record<string, unknown>> = {}) => JSON.stringify({
    type: "connector.action.reply", requestId: "start-1", action: "agent.start", outcome: "refused",
    reason: { code: "session-not-found", ...reason }, ...over });
  for (const reason of [{}, { cause: "Herdr refused the launch." }, { lastFolder: "/srv/work/a b" }, { lastFolder: "a".repeat(1_024) },
    { cause: "Herdr refused the launch.", lastFolder: "C:\\work" }]) {
    assert.deepEqual(parseConnectorFrame(frame(reason)), JSON.parse(frame(reason)));
  }
  const lastFolder = "/srv/secret";
  for (const text of [frame({ code: "busy", lastFolder }), frame({ lastFolder }, { action: "agent.prompt" }),
    frame({ lastFolder }, { outcome: "unsupported" }), frame({ lastFolder: "/srv/secret\u0007" }),
    frame({ lastFolder: `/srv/secret${"a".repeat(1_024)}` }), frame({ lastFolder: "" }), frame({ lastFolder: 7 })]) {
    assert.throws(() => parseConnectorFrame(text),
      (error: unknown) => error instanceof UplinkWireError && !error.message.includes("secret"), text);
  }
});

void test("staged agent reports round-trip one fact or diagnostic at the explicit gate", () => {
  assert.equal(AGENT_REPORT_UPLINK_VERSION, CONNECTOR_PROTOCOL_VERSION + 1);
  const facts = [{ kind: "model", value: "sonnet-4.6" }, { kind: "effort", value: "high" }, { kind: "activity", value: "working" },
    { kind: "blocker", value: "permission" }, { kind: "lifecycle", value: "turn-failed" }] as const;
  const reports: AgentReportFrame[] = facts.map((fact) => ({ type: "connector.agent.report", report: "fact", agentKind: "claude",
    reportedVersion: "2.1.0", occurrence: { occurrenceId: "launch-1" }, rootSession: { sessionId: "session-1" },
    position: { stream: "events", offset: 3 }, integrity: "verified", fact }));
  reports.push({ type: "connector.agent.report", report: "diagnostic", agentKind: "codex", bucket: "receipt-failure" });
  for (const report of reports) {
    const text = serializeFrame(report);
    assert.deepEqual(parseConnectorFrame(text, { negotiatedProtocolVersion: AGENT_REPORT_UPLINK_VERSION }), report);
    assert.equal(projectConnectorAgentReport(report, AGENT_REPORT_UPLINK_VERSION), report);
    for (const version of [undefined, CONNECTOR_PROTOCOL_VERSION, AGENT_REPORT_UPLINK_VERSION + 0.5, NaN]) {
      assert.throws(() => parseConnectorFrame(text, version === undefined ? {} : { negotiatedProtocolVersion: version }), UplinkWireError);
      assert.equal(projectConnectorAgentReport(report, version), undefined);
    }
  }
  const original = reports[0]! as Extract<AgentReportFrame, { report: "fact" }>;
  for (const malformed of [{ ...reports.at(-1), rootSession: original.rootSession }, { ...reports.at(-1), bucket: "other" },
    { ...original, position: { stream: "events", offset: -1 } }, { ...original, position: { stream: "events", offset: 1.5 } },
    { ...original, fact: { kind: "model", value: " padded" } }, { ...original, occurrence: { ...original.occurrence, proof: "private" } }]) {
    assert.throws(() => parseConnectorFrame(JSON.stringify(malformed), { negotiatedProtocolVersion: AGENT_REPORT_UPLINK_VERSION }), UplinkWireError);
    assert.throws(() => serializeFrame(malformed as AgentReportFrame), UplinkWireError);
  }
  const binder = { type: "connector.session.bind", observationId: "old" } as const;
  assert.equal(projectConnectorAgentReport(binder), binder);
  assert.deepEqual(parseConnectorFrame(serializeFrame(binder)), binder);
  const padded = { ...original, occurrence: { occurrenceId: "a".repeat(2000) } };
  const limitLength = MAX_AGENT_REPORT_BYTES - Buffer.byteLength(JSON.stringify({ ...padded, rootSession: { sessionId: "" } }));
  const exact = { ...padded, rootSession: { sessionId: "a".repeat(limitLength) } };
  assert.equal(Buffer.byteLength(serializeFrame(exact)), 4096);
  assert.deepEqual(parseConnectorFrame(serializeFrame(exact), { negotiatedProtocolVersion: AGENT_REPORT_UPLINK_VERSION }), exact);
  for (const overflow of [exact.rootSession.sessionId + "a", "é" + exact.rootSession.sessionId.slice(1)]) {
    const frame = { ...exact, rootSession: { sessionId: overflow } };
    assert.throws(() => serializeFrame(frame), /size limit/);
    assert.throws(() => parseConnectorFrame(JSON.stringify(frame), { negotiatedProtocolVersion: AGENT_REPORT_UPLINK_VERSION }), /size limit/);
  }
});
const connectorFrames: readonly ConnectorToSidecarFrame[] = [
  { type: "connector.hello", protocolVersion: 2, forkCommit: "8504e5cf", daemonProtocolVersion: 20 },
  { type: "connector.session.bind", observationId: "obs-1" },
  { type: "connector.feed", event: { event: "subscription.started" } },
  { type: "connector.feed.status", status: "feed-available" },
  { type: "connector.feed.status", status: "feed-unavailable", reason: "daemon socket closed" },
  { type: "connector.observation.failed", observationId: "obs-1", reason: "budget exhausted" },
  {
    type: "connector.frame",
    observationEpoch: 3,
    sequence: 7,
    full: true,
    geometry: { width: 120, height: 40 },
    data: Buffer.from("hello").toString("base64"),
  },
  {
    type: "connector.frame",
    observationEpoch: 4,
    sequence: 1,
    full: true,
    geometry: { width: 120, height: 40 },
    data: Buffer.from("baseline").toString("base64"),
    epochReason: "overflow",
  },
];

void test("review heartbeat round trips known and unknown values independently", () => {
  const wire = (reviewCapacity: NonNullable<Parameters<typeof serializeHeartbeat>[0]["reviewCapacity"]>) =>
    serializeHeartbeat({ nonce: "1", sentAtMilliseconds: 0, reviewCapacity });
  fc.assert(fc.property(fc.nat(), fc.boolean(), fc.boolean(), (count, withdrawActivity, withdrawCalibration) => {
    const sample = { calibration: { revision: 0, profile: null, ...(withdrawCalibration ? { measurement: null } : {}) },
      activity: { revision: 0, observation: withdrawActivity ? null : { activePanelCount: count, observedAt: 0 } } };
    const frame = parseConnectorFrame(wire(sample));
    assert.ok(frame.type === "connector.heartbeat");
    assert.deepEqual(frame.reviewCapacity, { calibration: { kind: "valid", value: sample.calibration }, activity: { kind: "valid", value: sample.activity } });
    const extra = { ...sample.activity, note: "private-field" };
    const sanitized = wire({ calibration: sample.calibration, activity: extra });
    assert.doesNotMatch(sanitized, /private-field/u);
    const normalized = parseConnectorFrame(sanitized);
    assert.ok(normalized.type === "connector.heartbeat");
    assert.deepEqual(normalized.reviewCapacity?.activity, { kind: "invalid", revision: 0 });
  }));
  assert.throws(() => serializeHeartbeat({ nonce: "legacy nonce", sentAtMilliseconds: 0, reviewCapacityProbe: true }), /review capacity heartbeat nonce/u);
  assert.equal(parseConnectorFrame(serializeHeartbeat({ nonce: "legacy nonce", sentAtMilliseconds: 0 })).type, "connector.heartbeat");
});

const UPLINK_EPOCH_REASONS = ["resubscribe", "resize", "overflow"] as const;

const reviewRequest = {
  type: "connector.review-history.request",
  requestId: "client-1", dataHostNodeId: "data-host",
  operation: { name: "review_record", operationId: "operation-1", arguments: { roundId: "round-1" } },
} as const satisfies ReviewHistoryRequest;
const reviewCaller: ReviewHistoryLeg = { nodeId: "member", role: "control", current: true, protocolVersion: REVIEW_HISTORY_PROTOCOL_VERSION };
const reviewHost: ReviewHistoryLeg = { ...reviewCaller, nodeId: "data-host" };

void test("judge writer frames require both negotiated control legs and fit the serve budget", () => {
  const caller = { ...reviewCaller, judgeHistory: "request" as const };
  const host = { ...reviewHost, judgeHistory: "serve" as const };
  const operation = (roundKey: string) => ({ name: "judge.claim" as const, operationId: "claim", arguments: { roundKey, judgeRunId: "run", details: { skip: false, subscription: 1 } } });
  const request = { ...reviewRequest, operation: operation("round") };
  const relay = (requester: ReviewHistoryLeg, writer: ReviewHistoryLeg, frame = request) =>
    prepareReviewHistoryRelay(frame, "host-1", "data-host", requester, writer);
  for (const result of [relay(reviewCaller, host), relay(caller, reviewHost)]) assert.equal(result.outcome, "denied");
  assert.equal(parseReviewHistoryConnectorFrame(JSON.stringify({ ...request, judgeWriter: true, callerNodeId: "other" })), undefined);
  const forwarded = relay(caller, host);
  assert.equal(forwarded.outcome, "forward");
  assert.deepEqual(forwarded.frame.operation, request.operation);
  assert.equal(forwarded.frame.callerNodeId, caller.nodeId);
  assert.equal(authorizeReviewHistoryServe(forwarded.frame, host.nodeId, host.nodeId, host), undefined);
  assert.equal(authorizeReviewHistoryServe({ ...forwarded.frame, judgeWriter: undefined }, host.nodeId, host.nodeId, host)?.outcome, "denied");
  const padding = MAX_REVIEW_HISTORY_FRAME_BYTES - Buffer.byteLength(forwarded.text);
  assert.equal(relay(caller, host, { ...request, operation: operation("round" + "x".repeat(padding)) }).outcome, "forward");
  assert.deepEqual(relay(caller, host, { ...request, operation: operation("round" + "x".repeat(padding + 1)) }), { outcome: "unavailable", reason: "request-too-large" });
});

void test("review history gates each admitted control leg at the shipping protocol", () => {
  assert.equal(CONNECTOR_PROTOCOL_VERSION_MIN, 58);
  assert.equal(REVIEW_HISTORY_PROTOCOL_VERSION, 40);
  assert.ok(CONNECTOR_PROTOCOL_VERSION >= REVIEW_HISTORY_PROTOCOL_VERSION);
  const olderCaller = { ...reviewCaller, protocolVersion: REVIEW_HISTORY_PROTOCOL_VERSION - 1 };
  const olderHost = { ...reviewHost, protocolVersion: REVIEW_HISTORY_PROTOCOL_VERSION - 1 };
  const prepare = (caller: ReviewHistoryLeg | undefined, host: ReviewHistoryLeg | undefined, requestedHost = "data-host") =>
    prepareReviewHistoryRelay({ ...reviewRequest, dataHostNodeId: requestedHost }, "host-1", "data-host", caller, host);
  assert.deepEqual(prepare(olderCaller, reviewHost), { outcome: "unavailable", reason: "unsupported-version" });
  assert.deepEqual(prepare(reviewCaller, olderHost), { outcome: "unavailable", reason: "unsupported-version" });
  assert.deepEqual(prepare(reviewCaller, undefined), { outcome: "unavailable", reason: "data-host-unavailable" });
  assert.deepEqual(prepare(reviewCaller, reviewHost, "other-host"), { outcome: "denied", reason: "wrong-data-host" });
  assert.deepEqual(prepare({ ...reviewCaller, role: "session" }, reviewHost), { outcome: "denied", reason: "caller-not-admitted" });
  const currentCaller = { ...reviewCaller, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const currentHost = { ...reviewHost, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  for (const [caller, host, expected] of [[currentCaller, reviewHost, undefined],
    [reviewCaller, currentHost, undefined], [currentCaller, currentHost, true]] as const) {
    const relay = prepare(caller, host);
    assert.ok(relay.outcome === "forward");
    assert.equal(relay.frame.largeReply, expected);
  }
});

void test("review transfer bounds UTF-8 bytes, sequence and lifetime before releasing data", () => {
  const encodeParts = (body: string) => {
    const parts: string[] = [];
    assert.equal(sendReviewHistoryText(body, (part) => { parts.push(part); return true; }), true);
    return parts;
  };
  const payload = "x".repeat(8191) + "😀".repeat(4000);
  const parts = encodeParts(payload);
  let time = 0;
  const receiver = new ReviewHistoryTransfer(() => time);
  for (const part of parts.slice(0, -1)) assert.equal(receiver.receive(part), undefined);
  assert.equal(receiver.receive(parts.at(-1)!), payload);
  assert.ok(receiver.receive(parts[1]!) === undefined);
  receiver.receive(parts[0]!);
  assert.equal(receiver.receive(encodeParts(payload)[1]!), undefined);
  receiver.receive(parts[0]!);
  time += 5_000;
  assert.ok(receiver.receive(parts[1]!) === undefined);

  const paced = new ReviewHistoryTransfer(() => time, true);
  const pacedBody = "p".repeat(18_000);
  const [firstPart, nextPart, lastPart] = encodeParts(pacedBody);
  assert.equal(paced.receive(firstPart!), undefined);
  time += 4_000;
  assert.equal(paced.receive(nextPart!), undefined);
  time += 4_000;
  assert.equal(paced.receive(lastPart!), pacedBody);

  const multiByte = "é".repeat(MAX_REVIEW_HISTORY_FRAME_BYTES / 2);
  const atLimit = encodeParts("😀" + multiByte.slice(2));
  assert.equal(sendReviewHistoryText(multiByte + "é", () => assert.fail("Oversized send")), false);
  for (const part of atLimit.slice(0, -1)) assert.equal(receiver.receive(part), undefined);
  assert.equal(receiver.receive(atLimit.at(-1)!), "😀" + multiByte.slice(2));
  const first = atLimit[0]!.replace("😀é", "😀界");
  receiver.clear();
  receiver.receive(first);
  for (const part of atLimit.slice(1, -1)) receiver.receive(part);
  const oversizedFinal = atLimit.at(-1)!;
  assert.ok(receiver.receive(oversizedFinal) === undefined);
});

void test("only the original review leg and operation can confirm a checked send", () => {
  const relay = prepareReviewHistoryRelay(reviewRequest, "host-1", "data-host", reviewCaller, reviewHost);
  if (relay.outcome !== "forward") assert.fail("Expected a relay");
  assert.deepEqual(parseReviewHistorySidecarFrame(relay.text), relay.frame);
  assert.equal(relay.frame.callerNodeId, reviewCaller.nodeId);
  assert.deepEqual(authorizeReviewHistoryServe(relay.frame, "other", "data-host", reviewHost), { outcome: "denied", reason: "wrong-data-host" });
  assert.deepEqual(authorizeReviewHistoryServe(relay.frame, "data-host", "data-host", { ...reviewHost, role: "session" }), { outcome: "denied", reason: "caller-not-admitted" });
  assert.equal(authorizeReviewHistoryServe(relay.frame, "data-host", "data-host", reviewHost), undefined);
  const reply: ReviewHistoryServeReply = {
    type: "connector.review-history.serve.reply", requestId: "host-1", name: "review_record", operationId: "operation-1",
    result: { outcome: "tool-result", result: {
      content: [{ type: "text", text: "diagnostic" }, { type: "text", text: "detail" }],
      structuredContent: { count: 1 }, isError: false, _meta: { source: "history" },
    } },
  };
  const wireReply = encodeReviewHistoryFrame(reply);
  assert.ok(wireReply);
  assert.deepEqual(parseReviewHistoryConnectorFrame(wireReply), reply);
  assert.deepEqual(acceptReviewHistoryReply(relay, reviewHost, reply), reply.result);
  assert.equal(acceptReviewHistoryReply(relay, { ...reviewHost }, reply), undefined);
  assert.equal(acceptReviewHistoryReply(relay, reviewHost, { ...reply, operationId: "other-operation" }), undefined);
  assert.deepEqual(reviewHistoryDeliveryFailure(true), { outcome: "delivery-unconfirmed" });
  assert.deepEqual(reviewHistoryDeliveryFailure(false), { outcome: "unavailable", reason: "data-host-unavailable" });
});

void test("review sender waits for queue space and serializes fragment receipts", async () => {
  const checked = Promise.withResolvers<void>();
  const firstSent = Promise.withResolvers<void>();
  const firstReceipt = Promise.withResolvers<boolean>();
  const parts: string[] = [];
  let buffered = 10 * 1024 * 1024 - 1;
  const sender = new ReviewHistorySender({
    current: () => true,
    bufferedBytes: () => { checked.resolve(); return buffered; },
    send(part) {
      parts.push(part);
      if (parts.length !== 1) return Promise.resolve(true);
      firstSent.resolve();
      return firstReceipt.promise;
    },
  });
  const deadline = performance.now() + REVIEW_HISTORY_ATTEMPT_MS;
  const first = sender.send("A".repeat(9_000), deadline, { replyId: "active-reply" });
  const second = sender.send("B", deadline);
  let active = true;
  const stopped = Array.from({ length: 8 }, () => sender.send("C", deadline, { active: () => active }));
  await checked.promise;
  assert.equal(parts.length, 0);
  buffered = 0;
  await firstSent.promise;
  assert.equal(parts.length, 1);
  active = false;
  const replacement = sender.send("D", deadline);
  firstReceipt.resolve(true);
  assert.deepEqual(await Promise.all([first, second, replacement]), [true, true, true]);
  assert.ok((await Promise.all(stopped)).every((written) => !written));
  const receiver = new ReviewHistoryTransfer();
  assert.equal(receiver.receiveFrame(parts[0]!, () => false), undefined);
  assert.equal(receiver.receiveFrame(parts[1]!, () => true), undefined);
  const accept = (id: string) => id === "active-reply";
  receiver.receiveFrame(parts[0]!, accept);
  assert.deepEqual(receiver.receiveFrame(parts[1]!, accept), { text: "A".repeat(9_000), replyId: "active-reply" });
  assert.equal(receiver.receive(parts[2]!), "B");
});

void test("review history validates direction, wire size and mutation IDs", () => {
  const maximalRequest = { ...reviewRequest, operation: { ...reviewRequest.operation, arguments: { padding: "" } } };
  maximalRequest.operation.arguments.padding = " ".repeat(MAX_REVIEW_HISTORY_FRAME_BYTES - JSON.stringify(maximalRequest).length);
  assert.deepEqual(prepareReviewHistoryRelay(maximalRequest, "host-1", "data-host", reviewCaller, reviewHost), { outcome: "unavailable", reason: "request-too-large" });
  const request = { ...maximalRequest, operation: { ...maximalRequest.operation, arguments: { padding: "" } } };
  const baseRelay = prepareReviewHistoryRelay(request, "host-1", "data-host", reviewCaller, reviewHost);
  assert.ok(baseRelay.outcome === "forward");
  request.operation.arguments.padding = " ".repeat(MAX_REVIEW_HISTORY_FRAME_BYTES - Buffer.byteLength(baseRelay.text));
  const caller = { ...reviewCaller, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const host = { ...reviewHost, protocolVersion: CONNECTOR_PROTOCOL_VERSION };
  const forward = prepareReviewHistoryRelay(request, "host-1", "data-host", caller, host);
  assert.ok(forward.outcome === "forward");
  assert.deepEqual(parseReviewHistorySidecarFrame(forward.text), forward.frame);
  assert.equal(parseReviewHistorySidecarFrame(JSON.stringify(reviewRequest)), undefined);
  assert.equal(parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, callerNodeId: "forged" })), undefined);
  const backfill = (args: object, operationId?: string) => JSON.stringify({ ...reviewRequest, operation: { name: "review_backfill", arguments: args, operationId } });
  assert.ok(parseReviewHistoryConnectorFrame(backfill({ list: true })));
  assert.ok(parseReviewHistoryConnectorFrame(backfill({ apply: true }, "operation-1")));
  assert.equal(parseReviewHistoryConnectorFrame(backfill({ reactivate: 1 })), undefined);
  assert.equal(parseReviewHistoryConnectorFrame(backfill({ list: true }, "operation-1")), undefined);
  const judge = { name: "judge.runs", arguments: { roundKey: JSON.stringify(["owner/" + "project".repeat(20), "round-1", "HEAD"]) } };
  assert.ok(parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, operation: judge })));
  const claim = { name: "judge.claim", operationId: "write", arguments: { ...judge.arguments, judgeRunId: "run", details: {} } };
  for (const request of [judge, { ...judge, name: "judge.routing-counts" }, claim]) {
    const body = JSON.stringify(request);
    assert.deepEqual(parseLocalReviewHistoryOperation(body), request === claim ? undefined : request);
    assert.equal(parseReviewRequest(body), undefined);
  }
  assert.equal(parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, operation: { ...judge, arguments: { ...judge.arguments, repoRoot: "local" } } })), undefined);
  assert.equal(parseReviewHistoryConnectorFrame(backfill({ source: "é".repeat(MAX_REVIEW_HISTORY_FRAME_BYTES / 2) })), undefined);
});

void test("history keeps the established review identities and leaves research on its existing route", () => {
  const expectedTools = [
    "approach_record", "review_backfill", "review_disposition_family_labels", "review_disposition_query", "review_disposition_record",
    "review_findings_record", "review_judge_round", "review_no_panel_record", "review_query", "review_record", "review_recurrence_query", "review_recurrence_report", "review_repair_record", "review_repair_start", "review_report", "review_risk_read", "review_risk_wrong",
    "review_run_read", "review_run_record",
    "review_scorecard", "review_scorecard_markdown", "review_scorecard_verify", "review_set_up_record",
  ];
  assert.deepEqual([...REVIEW_HISTORY_MCP_TOOLS].sort(), expectedTools);
  for (const tool of expectedTools) assert.equal(reviewHistoryToolRoute(tool), tool === "review_judge_round" ? "execution-node" : "history");
  for (const tool of ["research_fanout_start", "research_provenance_query", "aidb_search"]) {
    assert.equal(reviewHistoryToolRoute(tool), "existing");
    assert.equal(parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, operation: { name: tool, arguments: {} } })), undefined);
  }
});

void test("the host's own review read is refused from a connector and from a command, and reaches the data host only from the sidecar", () => {
  const pull = { repository: "owner/repo", number: 7 };
  for (const operation of [
    { name: "host_reviews", arguments: { pullRequests: [pull] } },
    { name: "host_merge_reviews", arguments: { pullRequests: [{ ...pull, head: "a".repeat(40), targetBranch: "main" }] } },
    { name: "host_reviewed_repositories", arguments: {} },
  ]) {
    const text = JSON.stringify(operation);
    assert.deepEqual([parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, operation })), parseReviewRequest(text), parseLocalReviewHistoryOperation(text)],
      [undefined, undefined, undefined]);
    const serve = { ...reviewRequest, type: "connector.review-history.serve", callerNodeId: "host", operation };
    assert.deepEqual(parseReviewHistorySidecarFrame(JSON.stringify(serve)), serve);
  }
});

void test("the host's rename link is refused from a connector and from a command, and reaches the data host only from the sidecar", () => {
  const operation = { name: "host_repository_link", arguments: { action: "forget", name: "owner/old" } };
  const text = JSON.stringify(operation);
  assert.deepEqual([parseReviewHistoryConnectorFrame(JSON.stringify({ ...reviewRequest, operation })), parseReviewRequest(text), parseLocalReviewHistoryOperation(text)],
    [undefined, undefined, undefined]);
  const serve = { ...reviewRequest, type: "connector.review-history.serve", callerNodeId: "host", operation };
  assert.deepEqual(parseReviewHistorySidecarFrame(JSON.stringify(serve)), serve);
});

const sidecarFrames: readonly SidecarToConnectorFrame[] = [
  { type: "connector.hello.ack", protocolVersion: 2, nodeId: "node-a", fence: 0 },
  {
    type: "connector.hello.ack",
    protocolVersion: 2,
    nodeId: "node-a",
    fence: 1,
    incarnation: "sidecar-process-a",
  },
  { type: "connector.observe.open", observationId: "obs-1", sessionId: "s-1", paneId: "w0P:p1" },
  { type: "connector.observe.refresh", observationId: "obs-1", reason: "overflow" },
  { type: "connector.observe.resize", observationId: "obs-1", geometry: { width: 80, height: 24 } },
  { type: "connector.observe.close", observationId: "obs-1" },
];

void test("every connector frame round trips through the wire", () => {
  for (const frame of connectorFrames) {
    assert.deepEqual(parseConnectorFrame(serializeFrame(frame)), frame, frame.type);
  }
});

const nonEmptyTextArbitrary = fc.string({ minLength: 1, maxLength: 16 });
const textArbitrary = fc.string({ maxLength: 16 });
const stringArrayArbitrary = fc.array(nonEmptyTextArbitrary, { maxLength: 3 });
const actionNameArbitrary: fc.Arbitrary<UplinkActionName> = fc.constantFrom(...UPLINK_ACTION_NAMES);
const refusalCodeArbitrary: fc.Arbitrary<UplinkRefusalCode> = fc.constantFrom(...UPLINK_REFUSAL_CODES);

const workspaceCreatePayloadArbitrary: fc.Arbitrary<WorkspaceCreateActionPayload> = fc.record({
  workingDirectory: nonEmptyTextArbitrary,
  label: nonEmptyTextArbitrary,
});
const agentStartPayloadArbitrary: fc.Arbitrary<AgentStartActionPayload> = fc.record({
  paneId: nonEmptyTextArbitrary,
  name: nonEmptyTextArbitrary,
  kind: nonEmptyTextArbitrary,
  args: stringArrayArbitrary,
  cairnAgentId: fc.uuid({ version: 4 }),
}, { requiredKeys: ["paneId", "name", "kind", "args"] });
const paneTargetPayloadArbitrary: fc.Arbitrary<PaneTargetActionPayload> = fc.record({
  paneId: nonEmptyTextArbitrary,
});
const textInputPayloadArbitrary: fc.Arbitrary<TextInputActionPayload> = fc.record({
  paneId: nonEmptyTextArbitrary,
  text: textArbitrary,
});
const keysInputPayloadArbitrary: fc.Arbitrary<KeysInputActionPayload> = fc.record({
  paneId: nonEmptyTextArbitrary,
  keys: stringArrayArbitrary,
});
const directoryListPayloadArbitrary: fc.Arbitrary<DirectoryListActionPayload> = fc.record({
  relativePath: textArbitrary,
});
const directoryResolvePayloadArbitrary: fc.Arbitrary<DirectoryResolveActionPayload> = fc.record({
  path: textArbitrary,
});
const cancelPayloadArbitrary: fc.Arbitrary<CancelActionPayload> = fc.record({
  targetRequestId: nonEmptyTextArbitrary,
});

const workspaceCreateRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("workspace.create" as const),
  payload: workspaceCreatePayloadArbitrary,
});

const agentStartRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("agent.start" as const),
  payload: agentStartPayloadArbitrary,
});

const paneOccupancyRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.occupancy" as const),
  payload: paneTargetPayloadArbitrary,
});

const paneReadinessRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.readiness" as const),
  payload: paneTargetPayloadArbitrary,
});

const paneReadPayloadArbitrary: fc.Arbitrary<PaneReadActionPayload> = fc.oneof(
  fc.record({
    paneId: nonEmptyTextArbitrary,
    source: fc.constant("visible" as const),
    lines: fc.integer({ min: 1, max: 200 }),
  }),
  fc.record({
    paneId: nonEmptyTextArbitrary,
    source: fc.constant("recent" as const),
    lines: fc.integer({ min: 1, max: 1_000 }),
  }),
);

const paneReadRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.read" as const),
  payload: paneReadPayloadArbitrary,
});

const paneResizePayloadArbitrary: fc.Arbitrary<PaneResizeActionPayload> = fc.record({
  paneId: nonEmptyTextArbitrary,
  columns: fc.integer({ min: MIN_PANE_RESIZE_DIMENSION, max: MAX_PANE_RESIZE_DIMENSION }),
  rows: fc.integer({ min: MIN_PANE_RESIZE_DIMENSION, max: MAX_PANE_RESIZE_DIMENSION }),
  occupant: fc.record({
    terminalId: nonEmptyTextArbitrary,
    sessionId: fc.option(nonEmptyTextArbitrary, { nil: null }),
  }),
});

const paneResizeRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.resize" as const),
  payload: paneResizePayloadArbitrary,
});

const paneInputRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.input" as const),
  payload: textInputPayloadArbitrary,
});

const agentPromptRequestArbitrary: fc.Arbitrary<ConnectorActionRequestFrame> = fc.oneof(
  fc.record({
    type: fc.constant("connector.action.request" as const),
    requestId: nonEmptyTextArbitrary,
    nodeId: nonEmptyTextArbitrary,
    budgetMs: fc.nat({ max: 5_000 }),
    fence: fc.nat({ max: 5 }),
    daemonGeneration: fc.nat({ max: 5 }),
    action: fc.constant("agent.prompt" as const),
    payload: textInputPayloadArbitrary,
  }),
  fc.record({
    type: fc.constant("connector.action.request" as const),
    requestId: nonEmptyTextArbitrary,
    nodeId: nonEmptyTextArbitrary,
    budgetMs: fc.nat({ max: 5_000 }),
    lateReplyGraceMs: fc.nat({ max: 5_000 }),
    fence: fc.nat({ max: 5 }),
    daemonGeneration: fc.nat({ max: 5 }),
    action: fc.constant("agent.prompt" as const),
    payload: textInputPayloadArbitrary,
  }),
);

const paneKeysRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.keys" as const),
  payload: keysInputPayloadArbitrary,
});

const paneCloseRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("pane.close" as const),
  payload: paneTargetPayloadArbitrary,
});

const directoryListRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("directory.list" as const),
  payload: directoryListPayloadArbitrary,
});

const directoryResolveRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("directory.resolve" as const),
  payload: directoryResolvePayloadArbitrary,
});

const cancelRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("cancel" as const),
  payload: cancelPayloadArbitrary,
});

const agentForgetPayloadArbitrary = fc.oneof(
  fc.record({
    agentId: nonEmptyTextArbitrary,
    paneId: nonEmptyTextArbitrary,
    expectedStateChangeSeq: fc.nat(),
  }),
  fc.record({
    agentId: nonEmptyTextArbitrary,
    paneId: nonEmptyTextArbitrary,
    expectedStateChangeSeq: fc.nat(),
    agentName: nonEmptyTextArbitrary,
  }),
);

const agentForgetRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("agent.forget" as const),
  payload: agentForgetPayloadArbitrary,
});

const corpusSourceArbitrary = fc.string({ minLength: 1, maxLength: 24 });
const corpusTopicsArbitrary = fc.array(fc.string({ minLength: 1, maxLength: 12 }), { maxLength: 3 });

const corpusWritePayloadArbitrary = fc.oneof(
  fc.record(
    {
      kind: fc.constant("write" as const),
      relativePath: nonEmptyTextArbitrary,
      content: fc.string(),
      source: corpusSourceArbitrary,
      topics: corpusTopicsArbitrary,
      create: fc.boolean(),
      status: nonEmptyTextArbitrary,
    },
    { requiredKeys: ["kind", "relativePath", "content", "source"] },
  ),
  fc.record(
    {
      kind: fc.constant("update" as const),
      relativePath: nonEmptyTextArbitrary,
      mode: fc.constantFrom("replace" as const, "replace-section" as const, "append-section" as const),
      content: fc.string(),
      section: nonEmptyTextArbitrary,
      source: corpusSourceArbitrary,
      topics: corpusTopicsArbitrary,
      create: fc.boolean(),
      status: nonEmptyTextArbitrary,
      clearStatus: fc.boolean(),
    },
    { requiredKeys: ["kind", "relativePath", "mode", "content", "source"] },
  ),
  fc.record(
    {
      kind: fc.constant("handoff-create" as const),
      relativePath: nonEmptyTextArbitrary,
      content: fc.string(),
      scope: nonEmptyTextArbitrary,
      summary: nonEmptyTextArbitrary,
      status: fc.constantFrom("active" as const, "sealed" as const, "stale" as const),
      source: corpusSourceArbitrary,
    },
    { requiredKeys: ["kind", "relativePath", "content", "scope", "summary", "source"] },
  ),
  fc.record(
    {
      kind: fc.constant("topic-proposal" as const),
      slug: nonEmptyTextArbitrary,
      title: nonEmptyTextArbitrary,
      description: nonEmptyTextArbitrary,
      seedDocs: corpusTopicsArbitrary,
      source: corpusSourceArbitrary,
    },
    { requiredKeys: ["kind", "slug", "title", "source"] },
  ),
);

const corpusWriteRequestArbitrary = fc.record({
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
  action: fc.constant("corpus.write" as const),
  payload: corpusWritePayloadArbitrary,
});

const requestBase = {
  type: fc.constant("connector.action.request" as const),
  requestId: nonEmptyTextArbitrary,
  nodeId: nonEmptyTextArbitrary,
  budgetMs: fc.nat({ max: 5_000 }),
  fence: fc.nat({ max: 5 }),
  daemonGeneration: fc.nat({ max: 5 }),
};

const paneProcessesRequestArbitrary = fc.record({
  ...requestBase,
  action: fc.constant("pane.processes" as const),
  payload: fc.record({
    paneId: nonEmptyTextArbitrary,
    agentKind: fc.constantFrom("claude" as const, "codex" as const, "unknown" as const),
    maxProcesses: fc.integer({ min: 1, max: 4_096 }),
  }),
});

const processStatusRequestArbitrary = fc.record({
  ...requestBase,
  action: fc.constant("process.status" as const),
  payload: fc.record({
    pids: fc.uniqueArray(fc.nat({ max: 100_000 }), { minLength: 1, maxLength: 6 }),
  }),
});

const actionRequestArbitrary: fc.Arbitrary<ConnectorActionRequestFrame> = fc.oneof(
  paneProcessesRequestArbitrary,
  processStatusRequestArbitrary,
  corpusWriteRequestArbitrary,
  agentForgetRequestArbitrary,
  workspaceCreateRequestArbitrary,
  agentStartRequestArbitrary,
  paneOccupancyRequestArbitrary,
  paneReadinessRequestArbitrary,
  paneReadRequestArbitrary,
  paneResizeRequestArbitrary,
  paneInputRequestArbitrary,
  agentPromptRequestArbitrary,
  paneKeysRequestArbitrary,
  paneCloseRequestArbitrary,
  directoryListRequestArbitrary,
  directoryResolveRequestArbitrary,
  cancelRequestArbitrary,
);

const corpusWrittenFactsBase = {
  stagedRelativePath: nonEmptyTextArbitrary,
  promotesTo: nonEmptyTextArbitrary,
  bytesWritten: fc.nat(),
  contentSha256: nonEmptyTextArbitrary,
};

const corpusWriteResultArbitrary = fc.oneof(
  fc.record({
    outcome: fc.constant("written" as const),
    written: fc.oneof(
      fc.record({
        ...corpusWrittenFactsBase,
        kind: fc.constant("write" as const),
        writeResult: fc.record({ topicWarning: nonEmptyTextArbitrary }, { requiredKeys: [] }),
        updateResult: fc.constant(null),
        handoffResult: fc.constant(null),
      }),
      fc.record({
        ...corpusWrittenFactsBase,
        kind: fc.constant("update" as const),
        writeResult: fc.constant(null),
        updateResult: fc.record(
          { baseSha256: fc.string(), inPlace: fc.boolean(), topicWarning: nonEmptyTextArbitrary },
          { requiredKeys: ["baseSha256", "inPlace"] },
        ),
        handoffResult: fc.constant(null),
      }),
      fc.record({
        ...corpusWrittenFactsBase,
        kind: fc.constant("handoff-create" as const),
        writeResult: fc.constant(null),
        updateResult: fc.constant(null),
        handoffResult: fc.record({
          indexPath: nonEmptyTextArbitrary,
          supersedes: fc.option(nonEmptyTextArbitrary, { nil: null }),
        }),
      }),
      fc.record({
        ...corpusWrittenFactsBase,
        kind: fc.constant("topic-proposal" as const),
        writeResult: fc.option(fc.record({ topicWarning: nonEmptyTextArbitrary }, { requiredKeys: [] })),
        updateResult: fc.constant(null),
        handoffResult: fc.constant(null),
      }),
    ),
  }),
  fc.record({
    outcome: fc.constant("guard-refused" as const),
    refusal: fc.constantFrom(
      "no-canonical-config" as const,
      "not-canonical-host" as const,
      "root-is-snapshot" as const,
      "not-authoring-root" as const,
      "snapshot-marker-present" as const,
      "root-unresolvable" as const,
      "authoring-root-unresolvable" as const,
      "destination-is-snapshot" as const,
      "destination-escapes-authoring-root" as const,
      "destination-unresolvable" as const,
      "destination-dangling-symlink" as const,
    ),
  }),
  fc.record({
    outcome: fc.constant("publisher-rejected" as const),
    code: nonEmptyTextArbitrary,
    message: fc.string(),
  }),
  fc.record({ outcome: fc.constant("unreadable" as const), detail: fc.string() }),
);

const successfulReplyBase = {
  type: fc.constant("connector.action.reply" as const),
  requestId: nonEmptyTextArbitrary,
  outcome: fc.constant("ok" as const),
};

const workspaceCreateResultArbitrary: fc.Arbitrary<WorkspaceCreateActionResult> = fc.record({
  workspaceId: nonEmptyTextArbitrary,
  paneId: nonEmptyTextArbitrary,
  terminalId: nonEmptyTextArbitrary,
});
const agentStartResultArbitrary: fc.Arbitrary<AgentStartActionResult> = fc.tuple(
  fc.record({
    agentId: nonEmptyTextArbitrary,
    sessionId: fc.option(nonEmptyTextArbitrary, { nil: null }),
    paneId: nonEmptyTextArbitrary,
  }),
  fc.constantFrom(
    {},
    { identity: "recorded" as const },
    { identity: "store-unreadable" as const },
    { identity: "unrecorded" as const, identityReason: "session-already-listed" as const },
    { identity: "unrecorded" as const, identityReason: "no-store" as const },
  ),
  fc.oneof(
    fc.constant({}),
    fc.tuple(fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,10}[a-z0-9])?$/), fc.stringMatching(/^[a-z0-9_-]{1,20}$/))
      .map(([owner, name]) => ({ repository: `${owner}/${name}` })),
  ),
).map(([result, identity, repository]) => ({ ...result, ...identity, ...repository }));
const paneOccupancyResultArbitrary: fc.Arbitrary<PaneOccupancyActionResult> = fc.record({
  status: fc.constantFrom("empty" as const, "occupied" as const, "unknown" as const),
});
const paneOccupancyDetailResultArbitrary: fc.Arbitrary<PaneOccupancyActionResult> = fc.record({
  status: fc.constantFrom("empty" as const, "occupied" as const, "unknown" as const),
  detail: nonEmptyTextArbitrary,
});
const paneOccupancyAgentRecordResultArbitrary: fc.Arbitrary<PaneOccupancyActionResult> = fc.record(
  {
    status: fc.constantFrom("empty" as const, "occupied" as const, "unknown" as const),
    detail: nonEmptyTextArbitrary,
    agentRecord: fc.constantFrom("present" as const, "absent" as const),
  },
  { requiredKeys: ["status", "agentRecord"] },
);
const paneReadinessResultArbitrary: fc.Arbitrary<PaneReadinessActionResult> = fc.record({
  ready: fc.boolean(),
});
const paneReadResultArbitrary: fc.Arbitrary<PaneReadActionResult> = fc.record({
  text: textArbitrary,
  truncated: fc.boolean(),
});
const paneResizeDimensionArbitrary = fc.integer({
  min: MIN_PANE_RESIZE_DIMENSION,
  max: MAX_PANE_RESIZE_DIMENSION,
});
const paneResizeResultArbitrary: fc.Arbitrary<PaneResizeActionResult> = fc.record(
  {
    columns: paneResizeDimensionArbitrary,
    rows: paneResizeDimensionArbitrary,
    outcome: fc.constantFrom("applied" as const, "reverted" as const),
    requested: fc.record({ columns: paneResizeDimensionArbitrary, rows: paneResizeDimensionArbitrary }),
    confirmed: fc.constant("rows" as const),
  },
  { requiredKeys: ["columns", "rows"] },
);
const acceptedActionResultArbitrary: fc.Arbitrary<AcceptedActionResult> = fc.record({
  accepted: fc.boolean(),
});
const directoryListResultArbitrary: fc.Arbitrary<DirectoryListActionResult> = fc.record({
  relativePath: textArbitrary,
  absolutePath: nonEmptyTextArbitrary,
  directories: fc.array(fc.record({ name: nonEmptyTextArbitrary, relativePath: textArbitrary }), { maxLength: 3 }),
  truncated: fc.boolean(),
});
const directoryResolveResultArbitrary: fc.Arbitrary<DirectoryResolveActionResult> = fc.record({
  relativePath: textArbitrary,
  absolutePath: nonEmptyTextArbitrary,
});
const cancelResultArbitrary: fc.Arbitrary<CancelActionResult> = fc.record({
  targetRequestId: nonEmptyTextArbitrary,
  cancelled: fc.boolean(),
});

/** Whole milliseconds from `ps` and microsecond fractions from Windows. */
const startedAtMsArbitrary = fc.oneof(fc.nat(), fc.nat().map((microseconds) => microseconds / 1_000));

const observedIdentityArbitrary = fc.oneof(
  fc.record({
    kind: fc.constant("valid" as const),
    startedAtMs: startedAtMsArbitrary,
    basename: nonEmptyTextArbitrary,
  }),
  fc.record({
    kind: fc.constant("valid" as const),
    startedAtMs: startedAtMsArbitrary,
    state: nonEmptyTextArbitrary,
    basename: nonEmptyTextArbitrary,
  }),
  fc.record({ kind: fc.constant("unread" as const), reason: nonEmptyTextArbitrary }),
  fc.record({
    kind: fc.constant("unread" as const),
    reason: nonEmptyTextArbitrary,
    basename: nonEmptyTextArbitrary,
  }),
);

const capturedProcessArbitrary = (pid: number) => fc.record({
  pid: fc.constant(pid),
  parentPid: fc.nat({ max: 100_000 }),
  identity: observedIdentityArbitrary,
  label: fc.constantFrom(...PROCESS_LABELS),
});

const paneProcessesResultArbitrary = fc.oneof(
  fc.uniqueArray(fc.nat({ max: 100_000 }), { minLength: 1, maxLength: 5 }).chain((pids) => fc.record({
    status: fc.constant("observed" as const),
    sampledAt: nonEmptyTextArbitrary,
    shellPid: fc.constant(pids[0] as number),
    agent: fc.oneof(
      fc.record({ kind: fc.constant("identified" as const), pid: fc.constantFrom(...pids) }),
      fc.record({ kind: fc.constant("unknown" as const), reason: fc.constantFrom(...AGENT_UNKNOWN_REASONS) }),
    ),
    processes: fc.tuple(...pids.map(capturedProcessArbitrary)),
  })),
  fc.record({
    status: fc.constant("unobserved" as const),
    sampledAt: nonEmptyTextArbitrary,
    reason: fc.constantFrom(...CAPTURE_UNOBSERVED_REASONS),
    diagnostic: fc.array(fc.record({ pid: fc.nat(), parentPid: fc.nat() }), { maxLength: 3 }),
  }),
);

const processStatusResultArbitrary = fc.oneof(
  fc.record({
    status: fc.constant("read" as const),
    sampledAt: nonEmptyTextArbitrary,
    rows: fc.array(fc.oneof(
      fc.record({ pid: fc.nat(), kind: fc.constant("absent" as const) }),
      fc.record({ pid: fc.nat(), kind: fc.constant("unread" as const), reason: nonEmptyTextArbitrary }),
      fc.record({
        pid: fc.nat(),
        kind: fc.constant("valid" as const),
        parentPid: fc.nat(),
        startedAtMs: startedAtMsArbitrary,
        state: nonEmptyTextArbitrary,
        basename: nonEmptyTextArbitrary,
      }),
    ), { maxLength: 4 }),
  }),
  fc.record({ status: fc.constant("failed" as const), reason: fc.constantFrom(...PROCESS_TABLE_FAILURES) }),
);

const successfulReplyArbitrary: fc.Arbitrary<ConnectorActionReplyFrame> = fc.oneof(
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.processes" as const),
    result: paneProcessesResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("process.status" as const),
    result: processStatusResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("workspace.create" as const),
    result: workspaceCreateResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("agent.start" as const),
    result: agentStartResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.occupancy" as const),
    result: paneOccupancyResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.occupancy" as const),
    result: paneOccupancyDetailResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.occupancy" as const),
    result: paneOccupancyAgentRecordResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.readiness" as const),
    result: paneReadinessResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.read" as const),
    result: paneReadResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.resize" as const),
    result: paneResizeResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.input" as const),
    result: acceptedActionResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.keys" as const),
    result: acceptedActionResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("pane.close" as const),
    result: acceptedActionResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("directory.list" as const),
    result: directoryListResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("directory.resolve" as const),
    result: directoryResolveResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("cancel" as const),
    result: cancelResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("corpus.write" as const),
    result: corpusWriteResultArbitrary,
  }),
  fc.record({
    ...successfulReplyBase,
    action: fc.constant("agent.forget" as const),
    result: fc.record({
      kind: fc.constantFrom(
        "pane_closed" as const,
        "record_dropped" as const,
        "unknown_agent" as const,
        "live_agent" as const,
        "record_kept" as const,
      ),
    }),
  }),
);

const refusalReasonArbitrary: fc.Arbitrary<UplinkRefusalReason> = fc.tuple(refusalCodeArbitrary, fc.constantFrom("0.174.0", "none", "unreadable"))
  .map(([code, found]) => code === "node-version-unavailable" ? { code, requiredNodeVersion: "22.23.4" }
    : code === "codex-version-mismatch" ? { code, requiredVersion: "0.175.0", found }
    : code === "gemini-model-mismatch" ? { code, requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true }
    : { code });

const refusalReplyArbitrary = fc.record({
  type: fc.constant("connector.action.reply" as const),
  requestId: nonEmptyTextArbitrary,
  action: actionNameArbitrary,
  outcome: fc.constantFrom("refused" as const, "unsupported" as const),
  reason: refusalReasonArbitrary,
});

const unknownReplyArbitrary = fc.record({
  type: fc.constant("connector.action.reply" as const),
  requestId: nonEmptyTextArbitrary,
  action: actionNameArbitrary,
  outcome: fc.constant("unknown" as const),
});

const actionReplyArbitrary: fc.Arbitrary<ConnectorActionReplyFrame> = fc.oneof(
  successfulReplyArbitrary,
  refusalReplyArbitrary,
  unknownReplyArbitrary,
);

const fenceArbitrary: fc.Arbitrary<ConnectorFenceFrame> = fc.record({
  type: fc.constant("connector.fence" as const),
  nodeId: nonEmptyTextArbitrary,
  fence: fc.nat({ max: 5 }),
});

const fenceAckArbitrary: fc.Arbitrary<ConnectorFenceAckFrame> = fc.record({
  type: fc.constant("connector.fence.ack" as const),
  fence: fc.nat({ max: 5 }),
  legId: nonEmptyTextArbitrary,
  daemonGeneration: fc.nat({ max: 5 }),
});

const helloArbitrary: fc.Arbitrary<ConnectorHelloFrame> = fc.oneof(
  fc.record({
    type: fc.constant("connector.hello" as const),
    protocolVersion: fc.nat({ max: 5 }),
    forkCommit: nonEmptyTextArbitrary,
    daemonProtocolVersion: fc.nat({ max: 5 }),
  }),
  fc.record({
    type: fc.constant("connector.hello" as const),
    protocolVersion: fc.nat({ max: 5 }),
    forkCommit: nonEmptyTextArbitrary,
    daemonProtocolVersion: fc.nat({ max: 5 }),
    capabilities: fc.array(fc.constantFrom(...UPLINK_ACTION_NAMES), { maxLength: 4 }),
  }),
);

const helloAckArbitrary: fc.Arbitrary<ConnectorHelloAckFrame> = fc.oneof(
  fc.record({
    type: fc.constant("connector.hello.ack" as const),
    protocolVersion: fc.nat({ max: 5 }),
    nodeId: nonEmptyTextArbitrary,
    fence: fc.nat({ max: 5 }),
  }),
  fc.record({
    type: fc.constant("connector.hello.ack" as const),
    protocolVersion: fc.nat({ max: 5 }),
    nodeId: nonEmptyTextArbitrary,
    fence: fc.nat({ max: 5 }),
    incarnation: nonEmptyTextArbitrary,
  }),
);

const controlFrameArbitrary: fc.Arbitrary<
  ConnectorToSidecarFrame | SidecarToConnectorFrame
> = fc.oneof(
  actionRequestArbitrary,
  fenceArbitrary,
  actionReplyArbitrary,
  fenceAckArbitrary,
  helloArbitrary,
  helloAckArbitrary,
);

function parseRoundTrippedFrame(frame: ConnectorToSidecarFrame | SidecarToConnectorFrame): unknown {
  if (
    frame.type === "connector.hello.ack" ||
    frame.type === "connector.action.request" ||
    frame.type === "connector.fence"
  ) {
    return parseSidecarFrame(serializeFrame(frame));
  }
  return parseConnectorFrame(serializeFrame(frame));
}

void test("codec round trip covers every generated control-leg frame", () => {
  fc.assert(
    fc.property(controlFrameArbitrary, paneProcessesResultArbitrary, (frame, processCapture) => {
      assert.deepEqual(
        parseRoundTrippedFrame(frame),
        JSON.parse(JSON.stringify(frame)) as unknown,
      );
      const close: ConnectorActionReplyFrame = {
        type: "connector.action.reply", requestId: "close", action: "pane.close", outcome: "ok",
        result: { accepted: true, processCapture },
      };
      assert.deepEqual(parseRoundTrippedFrame(close), JSON.parse(JSON.stringify(close)) as unknown);
    }),
    { numRuns: 250 },
  );
});

type IllegalFixture = Readonly<{ direction: "connector" | "sidecar"; text: string }>;

const validPaneReadinessRequest = {
  type: "connector.action.request",
  requestId: "request-invalid-fixture",
  nodeId: "node-a",
  budgetMs: 1_000,
  fence: 0,
  daemonGeneration: 0,
  action: "pane.readiness",
  payload: { paneId: "pane-a" },
} as const;

function illegalSidecarFrame(
  overrides: Readonly<Record<string, unknown>> = {},
): IllegalFixture {
  return {
    direction: "sidecar",
    text: JSON.stringify({ ...validPaneReadinessRequest, ...overrides }),
  };
}

function illegalRefusalFrame(
  overrides: Readonly<Record<string, unknown>> = {},
): IllegalFixture {
  return {
    direction: "connector",
    text: JSON.stringify({
      type: "connector.action.reply",
      requestId: "reply-invalid-fixture",
      action: "directory.list",
      outcome: "refused",
      reason: { code: "path-outside-root" },
      ...overrides,
    }),
  };
}

const invalidNumericValueArbitrary: fc.Arbitrary<unknown> = fc.constantFrom(
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  "not-a-number",
  null,
);

const invalidNumericFieldArbitrary: fc.Arbitrary<IllegalFixture> = fc.oneof(
  invalidNumericValueArbitrary.map((budgetMs) => illegalSidecarFrame({ budgetMs })),
  invalidNumericValueArbitrary.map((lateReplyGraceMs) => illegalSidecarFrame({ lateReplyGraceMs })),
  invalidNumericValueArbitrary.map((fence) => illegalSidecarFrame({ fence })),
  invalidNumericValueArbitrary.map((daemonGeneration) => illegalSidecarFrame({ daemonGeneration })),
);

const wrongTypedFieldArbitrary: fc.Arbitrary<IllegalFixture> = fc.oneof(
  fc.constant(illegalSidecarFrame({ requestId: 7 })),
  fc.constant(illegalSidecarFrame({ nodeId: [] })),
  fc.constant(illegalSidecarFrame({ payload: "payload" })),
  fc.constant(illegalRefusalFrame({ requestId: 7 })),
  fc.constant(illegalRefusalFrame({ outcome: false })),
);

const emptyIdentifierArbitrary: fc.Arbitrary<IllegalFixture> = fc.oneof(
  fc.constant(illegalSidecarFrame({ requestId: "" })),
  fc.constant(illegalSidecarFrame({ nodeId: "" })),
  fc.constant(illegalSidecarFrame({ payload: { paneId: "" } })),
  fc.constant(illegalRefusalFrame({ requestId: "" })),
);

void test("connector hello preserves the optional close process capture flag", () => {
  const legacy = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "commit-a", daemonProtocolVersion: 20 };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(legacy)), legacy);
  const advertised = { ...legacy, capturesProcessesOnClose: true };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(advertised)), advertised);
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...legacy, capturesProcessesOnClose: "true" })), legacy);
});

const forbiddenRefusalFieldArbitrary = fc.constantFrom(
  "path",
  "stack",
  "message",
  "absolutePath",
  "workingDirectory",
  "cwd",
);

const forbiddenRefusalFieldFixtureArbitrary: fc.Arbitrary<IllegalFixture> = fc.oneof(
  forbiddenRefusalFieldArbitrary.map((fieldName) =>
    illegalRefusalFrame({ [fieldName]: "/private/secret" })),
  forbiddenRefusalFieldArbitrary.map((fieldName) =>
    illegalRefusalFrame({ reason: { code: "path-outside-root", [fieldName]: "/private/secret" } })),
);

const illegalFrameArbitrary: fc.Arbitrary<IllegalFixture> = fc.oneof(
  fc.integer({ min: -5_000, max: -1 }).map((budgetMs) => ({
    direction: "sidecar" as const,
    text: JSON.stringify({
      type: "connector.action.request",
      requestId: "request-negative-budget",
      nodeId: "node-a",
      budgetMs,
      fence: 0,
      daemonGeneration: 0,
      action: "pane.readiness",
      payload: { paneId: "pane-a" },
    }),
  })),
  fc.constant<IllegalFixture>({
    direction: "sidecar",
    text: JSON.stringify({
      type: "connector.action.request",
      requestId: "request-missing-budget",
      nodeId: "node-a",
      fence: 0,
      daemonGeneration: 0,
      action: "pane.readiness",
      payload: { paneId: "pane-a" },
    }),
  }),
  fc.constant<IllegalFixture>({
    direction: "connector",
    text: JSON.stringify({
      type: "connector.action.reply",
      requestId: "reply-unknown-outcome",
      action: "pane.readiness",
      outcome: "maybe",
    }),
  }),
  fc.constant<IllegalFixture>({
    direction: "connector",
    text: JSON.stringify({
      type: "connector.hello",
      protocolVersion: 2,
      forkCommit: "commit-a",
      daemonProtocolVersion: 20,
      capabilities: ["pane.teleport"],
    }),
  }),
  fc.constant<IllegalFixture>({
    direction: "connector",
    text: JSON.stringify({
      type: "connector.fence.ack",
      fence: 2,
      daemonGeneration: 3,
    }),
  }),
  fc.constant<IllegalFixture>({
    direction: "connector",
    text: JSON.stringify({
      type: "connector.action.reply",
      requestId: "reply-path-refusal",
      action: "directory.list",
      outcome: "refused",
      reason: { code: "path-outside-root", path: "/private/secret" },
    }),
  }),
  invalidNumericFieldArbitrary,
  wrongTypedFieldArbitrary,
  emptyIdentifierArbitrary,
  fc.constant<IllegalFixture>({
    direction: "connector",
    text: JSON.stringify({ type: "connector.unknown" }),
  }),
  forbiddenRefusalFieldFixtureArbitrary,
  fc.constant<IllegalFixture>({
    direction: "sidecar",
    text: JSON.stringify({ type: "connector.fence", nodeId: "node-a" }),
  }),
  fc.constant<IllegalFixture>({
    direction: "sidecar",
    text: JSON.stringify({ type: "connector.fence", fence: 0 }),
  }),
);

void test("a pane.occupancy reply carries agentRecord only as present or absent", () => {
  const occupancyReply = (result: unknown): string => JSON.stringify({
    type: "connector.action.reply",
    requestId: "occupancy-reply",
    action: "pane.occupancy",
    outcome: "ok",
    result,
  });
  assert.deepEqual(parseConnectorFrame(occupancyReply({ status: "occupied", agentRecord: "absent" })), {
    type: "connector.action.reply",
    requestId: "occupancy-reply",
    action: "pane.occupancy",
    outcome: "ok",
    result: { status: "occupied", agentRecord: "absent" },
  });
  // An older connector sends no agentRecord, and the reply must still parse without one.
  assert.deepEqual(parseConnectorFrame(occupancyReply({ status: "occupied" })), {
    type: "connector.action.reply",
    requestId: "occupancy-reply",
    action: "pane.occupancy",
    outcome: "ok",
    result: { status: "occupied" },
  });
  for (const agentRecord of ["missing", true, null]) {
    assert.throws(
      () => parseConnectorFrame(occupancyReply({ status: "occupied", agentRecord })),
      /agentRecord must be present or absent/u,
    );
  }
});

void test("named illegal frames are refused with UplinkWireError", () => {
  assert.deepEqual(
    parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply",
      requestId: "timed-reply",
      action: "agent.prompt",
      outcome: "ok",
      result: { accepted: true },
      executionDurationMs: 304.25,
    })),
    {
      type: "connector.action.reply",
      requestId: "timed-reply",
      action: "agent.prompt",
      outcome: "ok",
      result: { accepted: true },
      executionDurationMs: 304.25,
    },
  );
  for (const executionDurationMs of [-1, Number.POSITIVE_INFINITY, "304", null]) {
    assert.throws(
      () => parseConnectorFrame(JSON.stringify({
        type: "connector.action.reply",
        requestId: "bad-timing",
        action: "agent.prompt",
        outcome: "unknown",
        executionDurationMs,
      })),
      /executionDurationMs.*non-negative finite number/u,
    );
  }
  assert.throws(
    () => parseSidecarFrame(JSON.stringify({
      type: "connector.action.request",
      requestId: "request-negative-budget",
      nodeId: "node-a",
      budgetMs: -1,
      fence: 0,
      daemonGeneration: 0,
      action: "pane.readiness",
      payload: { paneId: "pane-a" },
    })),
    /budgetMs.*non-negative/u,
  );
  assert.throws(
    () => parseSidecarFrame(JSON.stringify({
      type: "connector.action.request",
      requestId: "request-missing-budget",
      nodeId: "node-a",
      fence: 0,
      daemonGeneration: 0,
      action: "pane.readiness",
      payload: { paneId: "pane-a" },
    })),
    /budgetMs.*non-negative/u,
  );
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply",
      requestId: "reply-unknown-outcome",
      action: "pane.readiness",
      outcome: "maybe",
    })),
    /frame field outcome.*not a known reply outcome/u,
  );
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({
      type: "connector.hello",
      protocolVersion: 2,
      forkCommit: "commit-a",
      daemonProtocolVersion: 20,
      capabilities: ["pane.teleport"],
    })),
    /field capabilities.*unknown action/u,
  );
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({
      type: "connector.fence.ack",
      fence: 2,
      daemonGeneration: 3,
    })),
    /legId.*non-empty string/u,
  );
  assert.throws(
    () => parseSidecarFrame(JSON.stringify({
      type: "connector.fence",
      nodeId: "node-a",
    })),
    /fence.*non-negative/u,
  );
  assert.throws(
    () => parseSidecarFrame(JSON.stringify({
      type: "connector.fence",
      fence: 0,
    })),
    /nodeId.*non-empty string/u,
  );
  for (const invalidIncarnation of ["", 7, null]) {
    assert.throws(
      () => parseSidecarFrame(JSON.stringify({
        type: "connector.hello.ack",
        protocolVersion: 2,
        nodeId: "node-a",
        fence: 0,
        incarnation: invalidIncarnation,
      })),
      /incarnation.*non-empty string/u,
    );
  }
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply",
      requestId: "reply-path-refusal",
      action: "directory.list",
      outcome: "refused",
      reason: { code: "path-outside-root", path: "/private/secret" },
    })),
    /refusal reason may carry only a redacted code/u,
  );
  for (const code of ["name-taken", "invalid-name"] as const) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({
      type: "connector.action.reply",
      requestId: `reply-${code}`,
      action: "agent.start",
      outcome: "refused",
      reason: { code },
    })), {
      type: "connector.action.reply",
      requestId: `reply-${code}`,
      action: "agent.start",
      outcome: "refused",
      reason: { code },
    });
  }
});

void test("agent.start carries the expected repository as a normalized owner/name and rejects anything else", () => {
  const start = (expectedRepository: unknown) => JSON.stringify({ ...validPaneReadinessRequest, action: "agent.start",
    payload: { paneId: "pane-a", name: "lane", kind: "claude", args: [], expectedRepository } });
  const frame = parseSidecarFrame(start("Trig-Point/Cairn.git"));
  assert.ok(frame.type === "connector.action.request" && frame.action === "agent.start");
  assert.equal(frame.payload.expectedRepository, "trig-point/cairn");
  for (const bad of ["cairn", "", 7, "owner/name/extra"]) assert.throws(() => parseSidecarFrame(start(bad)), String(bad));
});

void test("waiting agent.start preserves its trust guard and refuses ordinary launch inputs", () => {
  const payload = { paneId: "pane-a", name: "switch-0123456789abcdefghijklmno", kind: "codex", args: [], waitingStart: { terminalId: "terminal-a" },
    workingDirectory: "/worktree", expectedRepository: "example/worktree", cairnAgentId: "11111111-1111-4111-8111-111111111111" };
  const start = (extra: Record<string, unknown>) => parseSidecarFrame(JSON.stringify({
    ...validPaneReadinessRequest, action: "agent.start", payload: { ...payload, ...extra },
  }));
  const accepted = start({});
  assert.ok(accepted.type === "connector.action.request" && accepted.action === "agent.start");
  assert.deepEqual(accepted.payload.waitingStart, payload.waitingStart);
  for (const bad of [{ kind: "gemini" }, { waitingStart: false }, { args: ["--trust-workspace"] }, { workingDirectory: undefined },
    { agentRole: "director" }, { parentName: "another" }, { resumeSessionId: "session" }, { cairnAgentId: undefined }, { expectedRepository: undefined },
    { attempt: { id: "11111111-1111-4111-8111-111111111111", terminalId: "terminal-a" } }]) {
    assert.throws(() => start(bad), UplinkWireError);
  }
});

void test("pane.read allows a recent read up to 1,000 lines and keeps a visible read at 200", () => {
  const readFrame = (source: string, lines: number) => JSON.stringify({
    ...validPaneReadinessRequest,
    action: "pane.read",
    payload: { paneId: "pane-a", source, lines },
  });
  assert.deepEqual(parseSidecarFrame(readFrame("recent", 1_000)), {
    ...validPaneReadinessRequest,
    action: "pane.read",
    payload: { paneId: "pane-a", source: "recent", lines: 1_000 },
  });
  assert.throws(() => parseSidecarFrame(readFrame("recent", 1_001)), UplinkWireError);
  assert.throws(() => parseSidecarFrame(readFrame("visible", 201)), UplinkWireError);
  assert.throws(() => parseSidecarFrame(readFrame("visible", 1_000)), UplinkWireError);
});

void test("a pane.read reply without the daemon's truncated flag is refused, not read as complete", () => {
  const reply = (result: unknown) => JSON.stringify({
    type: "connector.action.reply",
    requestId: "read-reply",
    action: "pane.read",
    outcome: "ok",
    result,
  });
  assert.throws(() => parseConnectorFrame(reply({ text: "rows" })), UplinkWireError);
  assert.throws(() => parseConnectorFrame(reply({ text: "rows", truncated: "no" })), UplinkWireError);
  assert.deepEqual(parseConnectorFrame(reply({ text: "rows", truncated: false })), {
    type: "connector.action.reply",
    requestId: "read-reply",
    action: "pane.read",
    outcome: "ok",
    result: { text: "rows", truncated: false },
  });
});

void test("pane.read row helpers count and keep rows the way herdr lays them out", () => {
  assert.equal(paneReadRowCount(""), 0);
  assert.equal(paneReadRowCount("one"), 1);
  assert.equal(paneReadRowCount("one\n"), 1);
  assert.equal(paneReadRowCount("one\r\ntwo\r\n"), 2);
  assert.equal(paneReadRowCount("\n"), 1);
  assert.equal(newestPaneReadRows("a\nb\nc", 2), "b\nc");
  assert.equal(newestPaneReadRows("a\r\nb\r\nc\r\n", 2), "b\r\nc\r\n");
  assert.equal(newestPaneReadRows("a\nb", 2), "a\nb");
  assert.equal(newestPaneReadRows("", 2), "");
});

void test("rejects deterministic unknown actions and capabilities", () => {
  for (const fileRead of [{ platform: "posix", roots: [{ configured: "/srv/reports" }], home: { configured: "/srv/operator" } }, { platform: "posix", roots: [], home: null }, null, 7]) {
    const legacyHello = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "commit-a", daemonProtocolVersion: 20, capabilities: ["pane.read", "file.read"], fileRead };
    assert.doesNotThrow(() => parseConnectorFrame(JSON.stringify(legacyHello)));
    const parsed = parseConnectorFrame(JSON.stringify(legacyHello));
    assert.ok(parsed.type === "connector.hello");
    assert.deepEqual(parsed.capabilities, ["pane.read"]);
    assert.equal(Object.hasOwn(parsed, "fileRead"), false);
  }
  assert.throws(
    () =>
      parseSidecarFrame(
        JSON.stringify({ ...validPaneReadinessRequest, action: "pane.teleport", payload: {} }),
      ),
    UplinkWireError,
  );
  const invalidCapabilities: readonly unknown[] = [null, 7, {}, ["pane.teleport"], [7], ["pane.read", "file.read", "pane.teleport"], ["file.read", 7]];
  for (const invalidCapabilityValue of invalidCapabilities) {
    assert.throws(
      () =>
        parseConnectorFrame(
          JSON.stringify({
            type: "connector.hello",
            protocolVersion: 2,
            forkCommit: "commit-a",
            daemonProtocolVersion: 20,
            capabilities: invalidCapabilityValue,
          }),
        ),
      UplinkWireError,
      `capabilities ${String(invalidCapabilityValue)}`,
    );
  }
});

void test("preserves deterministic agent results and session outcomes", () => {
  assert.deepEqual(
    parseConnectorFrame(
      JSON.stringify({
        type: "connector.action.reply",
        requestId: "agent-null-session",
        action: "agent.start",
        outcome: "ok",
        result: {
          agentId: "agent-a",
          sessionId: null,
          paneId: "pane-a",
          groupingStatus: "grouped",
          groupingReason: "ahead reason is preserved",
          occurrenceId: "contract-ahead-field-is-ignored",
        },
      }),
    ),
    {
      type: "connector.action.reply",
      requestId: "agent-null-session",
      action: "agent.start",
      outcome: "ok",
      result: {
        agentId: "agent-a",
        sessionId: null,
        paneId: "pane-a",
        groupingStatus: "grouped",
        groupingReason: "ahead reason is preserved",
      },
    },
  );
  assert.deepEqual(
    parseConnectorFrame(
      JSON.stringify({
        type: "connector.action.reply",
        requestId: "agent-live-session",
        action: "agent.start",
        outcome: "ok",
        result: {
          agentId: "agent-a",
          sessionId: "session-a",
          paneId: "pane-a",
        },
      }),
    ),
    {
      type: "connector.action.reply",
      requestId: "agent-live-session",
      action: "agent.start",
      outcome: "ok",
      result: {
        agentId: "agent-a",
        sessionId: "session-a",
        paneId: "pane-a",
      },
    },
  );
  const invalidSessionIds: readonly unknown[] = [7, "", undefined];
  for (const invalidSessionId of invalidSessionIds) {
    assert.throws(
      () =>
        parseConnectorFrame(
          JSON.stringify({
            type: "connector.action.reply",
            requestId: "agent-invalid-session",
            action: "agent.start",
            outcome: "ok",
            result: {
              agentId: "agent-a",
              sessionId: invalidSessionId,
              paneId: "pane-a",
            },
          }),
        ),
      UplinkWireError,
      `sessionId ${String(invalidSessionId)}`,
    );
  }
});

const refusalFrame = { type: "connector.action.reply", requestId: "malicious-refusal", outcome: "refused" };
void test("refusal parser replaces untrusted codes with a generic refusal", () => {
  const frame = { ...refusalFrame, action: "directory.list", reason: { code: "unknown:/private/secret" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), { ...frame, reason: { code: "internal" } });
});
void test("start refusal parser rejects arbitrary cause text", () => {
  const frame = { ...refusalFrame, action: "agent.start", reason: { code: "gateway-unreachable", cause: "model gateway unreachable: relay (refused)" } };
  assert.throws(() => parseConnectorFrame(JSON.stringify(frame)), /Invalid agent start refusal cause/u);
});

void test("start refusal parser accepts both product names during an update", () => {
  assert.deepEqual(START_REFUSAL_DISPLAY, new Map([
    ["Cairn can't read this agent's permission mode", "Harborwall can't read this agent's permission mode"],
    ["Could not read connector.githubForAgentsWithoutRepository from the Cairn config.", "Could not read connector.githubForAgentsWithoutRepository from the Harborwall config."],
    ["Cairn could not write agy's gateway settings.", "Harborwall could not write agy's gateway settings."],
    ["Update Cairn to use this agy version.", "Update Harborwall to use this agy version."],
    ["Resume it in Cairn Web", "Resume it in Harborwall Web"],
    ["Launch it in Cairn Web", "Launch it in Harborwall Web"],
    ["Paid conversation: resume it in Cairn Web", "Paid conversation: resume it in Harborwall Web"],
    ["Grok conversation: resume it in Cairn Web", "Grok conversation: resume it in Harborwall Web"],
    ["Cairn could not open the paid key's port.", "Harborwall could not open the paid key's port."],
    ["Cairn could not open the Grok account's port.", "Harborwall could not open the Grok account's port."],
  ]));
  for (const cause of [
    "Cairn can't read this agent's permission mode", "Harborwall can't read this agent's permission mode",
    "Could not read connector.githubForAgentsWithoutRepository from the Cairn config.",
    "Could not read connector.githubForAgentsWithoutRepository from the Harborwall config.",
    "Cairn could not write agy's gateway settings.", "Harborwall could not write agy's gateway settings.",
    "Update Cairn to use this agy version.", "Update Harborwall to use this agy version.",
    "Resume it in Cairn Web", "Resume it in Harborwall Web",
    "Launch it in Cairn Web", "Launch it in Harborwall Web",
    "Paid conversation: resume it in Cairn Web", "Paid conversation: resume it in Harborwall Web",
    "Grok conversation: resume it in Cairn Web", "Grok conversation: resume it in Harborwall Web",
    "Cairn could not open the paid key's port.", "Harborwall could not open the paid key's port.",
    "Cairn could not open the Grok account's port.", "Harborwall could not open the Grok account's port.",
  ]) {
    const frame = { ...refusalFrame, action: "agent.start", reason: { code: "launch-precondition-failed", cause } };
    assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame, cause);
  }
});

void test("start refusal parser accepts a changed Gemini gateway route", () => {
  const reason = { code: "launch-precondition-failed", cause: "Gemini gateway route changed" };
  const frame = { ...refusalFrame, action: "agent.start", reason };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
});
void test("fast-check refuses every generated illegal control-leg frame", () => {
  fc.assert(
    fc.property(illegalFrameArbitrary, (fixture) => {
      const parse = fixture.direction === "connector" ? parseConnectorFrame : parseSidecarFrame;
      assert.throws(() => parse(fixture.text), UplinkWireError);
    }),
    { numRuns: 100 },
  );
});

void test("every sidecar frame round trips through the wire", () => {
  for (const frame of sidecarFrames) {
    assert.deepEqual(parseSidecarFrame(serializeFrame(frame)), frame, frame.type);
  }
});

void test("observe.open preserves optional observer geometry", () => {
  const parsed = parseSidecarFrame(
    serializeFrame({
      type: "connector.observe.open",
      observationId: "obs-2",
      sessionId: "s-2",
      paneId: "w0P:p2",
      geometry: { width: 132, height: 50 },
    }),
  );
  assert.deepEqual(parsed, {
    type: "connector.observe.open",
    observationId: "obs-2",
    sessionId: "s-2",
    paneId: "w0P:p2",
    geometry: { width: 132, height: 50 },
  });
  assert.deepEqual(
    parseSidecarFrame(
      JSON.stringify({
        type: "connector.observe.open",
        observationId: "obs-3",
        sessionId: "s-3",
        paneId: "w0P:p3",
      }),
    ),
    {
      type: "connector.observe.open",
      observationId: "obs-3",
      sessionId: "s-3",
      paneId: "w0P:p3",
    },
  );
  assert.throws(
    () =>
      parseSidecarFrame(
        JSON.stringify({
          type: "connector.observe.open",
          observationId: "obs-4",
          sessionId: "s-4",
          paneId: "w0P:p4",
          geometry: { width: 0, height: 50 },
        }),
      ),
    UplinkWireError,
  );
});

void test("the two directions refuse each other's frames", () => {
  assert.throws(() => parseSidecarFrame(serializeFrame(connectorFrames[1]!)), UplinkWireError);
  assert.throws(() => parseConnectorFrame(serializeFrame(sidecarFrames[1]!)), UplinkWireError);
});

void test("a malformed frame is refused rather than read as a default", () => {
  assert.throws(() => parseConnectorFrame("not json"), UplinkWireError);
  assert.throws(() => parseConnectorFrame(JSON.stringify([1, 2])), UplinkWireError);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ type: "" })), UplinkWireError);
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({ type: "connector.frame", sequence: 1 })),
    UplinkWireError,
  );
  assert.throws(
    () =>
      parseConnectorFrame(
        JSON.stringify({
          type: "connector.frame",
          observationEpoch: 1,
          sequence: 1,
          full: true,
          geometry: { width: 0, height: 1 },
          data: "",
        }),
      ),
    UplinkWireError,
  );
  assert.throws(
    () =>
      parseConnectorFrame(
        JSON.stringify({
          type: "connector.frame",
          observationEpoch: 1,
          sequence: 1,
          full: true,
          geometry: { width: 1, height: 1 },
          data: "not base64!",
        }),
      ),
    UplinkWireError,
  );
});

void test("every epoch reason crosses the connector leg, and nothing else does", () => {
  const frameOf = (epochReason: string) =>
    JSON.stringify({
      type: "connector.frame",
      observationEpoch: 4,
      sequence: 1,
      full: true,
      geometry: { width: 120, height: 40 },
      data: Buffer.from("baseline").toString("base64"),
      epochReason,
    });
  for (const reason of UPLINK_EPOCH_REASONS) {
    const parsed = parseConnectorFrame(frameOf(reason));
    assert.equal(parsed.type === "connector.frame" ? parsed.epochReason : undefined, reason);
  }
  assert.throws(() => parseConnectorFrame(frameOf("frame-too-large")), UplinkWireError);
  assert.throws(() => parseConnectorFrame(frameOf("")), UplinkWireError);
});

void test("a refresh reason outside the pair is refused", () => {
  assert.throws(
    () =>
      parseSidecarFrame(
        JSON.stringify({ type: "connector.observe.refresh", observationId: "o", reason: "resize" }),
      ),
    UplinkWireError,
  );
});

void test("the credential travels as a subprotocol and decodes back to the secret", () => {
  const secret = "a-machine-secret-of-length";
  const protocols = machineSubprotocols(secret);
  const machineProtocol = protocols.find((protocol) =>
    protocol.startsWith(MACHINE_TOKEN_SUBPROTOCOL_PREFIX),
  );
  assert.ok(machineProtocol !== undefined);
  assert.equal(decodeMachineSubprotocol(machineProtocol), secret);
  assert.equal(decodeMachineSubprotocol("cairn-auth-v1"), undefined);
  // A payload that is not base64url is an absent credential, never a throw on the auth path.
  assert.equal(decodeMachineSubprotocol("cairn-machine.a"), undefined);
  assert.equal(decodeMachineSubprotocol("cairn-machine.!!!!"), undefined);
  assert.equal(decodeMachineSubprotocol("cairn-machine."), "");
});

void test("a credential shorter than the minimum secret is refused", () => {
  assert.throws(() => parseMachineCredential({ nodeId: "a", secret: "short" }), MachineCredentialError);
  assert.throws(() => parseMachineCredential({ secret: "a-secret-long-enough-here" }), MachineCredentialError);
  assert.throws(() => parseMachineCredential("not an object"), MachineCredentialError);
});

void test("a forwarded feed event is revalidated, never taken on the wire's word", () => {
  const statusEvent = { event: "pane.agent_status_changed", data: { pane_id: "p", workspace_id: "w", agent_status: "working" } };
  for (const metadata of [{ display_agent: null }, { state_labels: null }, { state_labels: { busy: 7 } }, { display_agent: 7, state_labels: [] }, { display_agent: "", state_labels: false }, {}, { display_agent: "Claude", state_labels: { busy: "Busy" } }]) {
    assert.doesNotThrow(() => parseRawFeedEvent({ ...statusEvent, data: { ...statusEvent.data, ...metadata } }));
    assert.deepEqual(parseRawFeedEvent({ ...statusEvent, data: { ...statusEvent.data, ...metadata } }), statusEvent);
  }
  for (const field of ["pane_id", "workspace_id", "agent_status"]) for (const value of [undefined, "", null, 7]) {
    assert.throws(() => parseRawFeedEvent({ ...statusEvent, data: { ...statusEvent.data, [field]: value } }), UplinkWireError);
  }
  const snapshot = { terminal_id: "term_1", agent_status: "working", pane_id: "w0P:p1", workspace_id: "w0P",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "s-1" }, cwd: null };
  for (const agent of [snapshot, ...["director", "orchestrator", "lane"].map(role => ({ ...snapshot, role }))]) {
    const listed = { event: "agent.list", agents: [agent] };
    assert.deepEqual(parseRawFeedEvent(listed), listed);
  }
  for (const role of ["member", "", null]) {
    assert.throws(() => parseRawFeedEvent({ event: "agent.list", agents: [{ ...snapshot, role }] }), UplinkWireError);
  }
  assert.throws(
    () => parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "t" }] }),
    UplinkWireError,
  );
  assert.throws(() => parseRawFeedEvent({ event: "pane.opened", data: {} }), UplinkWireError);
  assert.throws(
    () =>
      parseRawFeedEvent({
        event: "pane.agent_status_changed",
        data: { pane_id: "p", workspace_id: "w", agent_status: "confused" },
      }),
    UplinkWireError,
  );
});

/**
 * The forwarded event names are a closed set the sidecar's feed consumer switches on, and no
 * mutation run reaches inside the literal that holds them.
 */
void test("the forwarded feed events are exactly the six the consumer handles", () => {
  const accepted = [
    { input: { event: "subscription.started" }, name: "subscription.started" },
    { input: { event: "agent.list", agents: [] }, name: "agent.list" },
    {
      input: {
        event: "pane.agent_status_changed",
        data: { pane_id: "p", workspace_id: "w", agent_status: "idle" },
      },
      name: "pane.agent_status_changed",
    },
    {
      input: { event: "pane.agent_detected", data: { pane_id: "p", workspace_id: "w" } },
      name: "pane.agent_detected",
    },
    { input: { event: "pane.closed", data: { pane_id: "p", workspace_id: "w" } }, name: "pane.closed" },
    { input: { event: "pane.exited", data: { pane_id: "p", workspace_id: "w" } }, name: "pane.exited" },
  ];
  assert.deepEqual(
    accepted.map((entry) => parseRawFeedEvent(entry.input).event),
    accepted.map((entry) => entry.name),
  );
  for (const rejected of ["pane.opened", "agent.gone", "", "AGENT.LIST"]) {
    assert.throws(() => parseRawFeedEvent({ event: rejected, data: {} }), UplinkWireError, rejected);
  }
});

const REQUIRED_SNAPSHOT_FIELDS = {
  terminal_id: "term_1",
  agent_status: "blocked",
  pane_id: "w0P:p1",
  workspace_id: "w0P",
} as const;

/**
 * Every optional field the daemon may send. A field the uplink parser drops is invisible to the
 * required-field checks, and the consumer then sees a remote machine as permanently missing it.
 */
const OPTIONAL_SNAPSHOT_FIELDS = [
  { key: "interactive_ready", value: true },
  { key: "background_work", value: false },
  { key: "state_change_seq", value: 42 },
  { key: "completion_seq", value: 0 },
  { key: "cwd", value: "/work/cairn" },
  { key: "name", value: "lane-a" },
  { key: "parent_agent_id", value: "wM4:p2" },
  { key: "parent_label", value: "fable-cairn-orch" },
  { key: "native_rows", value: 61 },
  { key: "native_columns", value: 107 },
  { key: "role", value: "orchestrator" },
  {
    key: "agent_session",
    value: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-1" },
  },
] as const;

function parseOneSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  const event = parseRawFeedEvent({ event: "agent.list", agents: [snapshot] });
  assert.equal(event.event, "agent.list");
  if (event.event !== "agent.list") {
    throw new Error("the parser returned another event");
  }
  const [parsed] = event.agents;
  assert.ok(parsed !== undefined);
  return parsed;
}

/**
 * Every subset rather than a sample: an omitted field must stay omitted and a present one must
 * arrive unchanged, and only the whole power set proves the parser has no field-specific hole.
 */
void test("every subset of the optional snapshot fields round trips through the uplink", () => {
  const subsetCount = 2 ** OPTIONAL_SNAPSHOT_FIELDS.length;
  for (let subsetIndex = 0; subsetIndex < subsetCount; subsetIndex += 1) {
    const sent = Object.assign(
      Object.create(null) as Record<string, unknown>,
      REQUIRED_SNAPSHOT_FIELDS,
    );
    for (const [fieldIndex, field] of OPTIONAL_SNAPSHOT_FIELDS.entries()) {
      if ((subsetIndex & (1 << fieldIndex)) !== 0) {
        sent[field.key] = field.value;
      }
    }
    const parsed = parseOneSnapshot(sent);
    assert.deepEqual(
      parsed,
      { ...sent },
      `subset ${subsetIndex} did not survive the wire: ${JSON.stringify(sent)}`,
    );
  }
});

void test("a null completion_seq arrives absent and a malformed one is refused", () => {
  assert.deepEqual(parseOneSnapshot({ ...REQUIRED_SNAPSHOT_FIELDS, completion_seq: null }), { ...REQUIRED_SNAPSHOT_FIELDS });
  assert.throws(() => parseOneSnapshot({ ...REQUIRED_SNAPSHOT_FIELDS, completion_seq: -1 }), UplinkWireError);
});

/**
 * Written out by hand rather than derived from the parsers, so a frame added to one union and
 * forgotten in the other's parser is caught. The two Records are the compile-time half: a union
 * member missing from either list fails typecheck (AGENTS.md, totality over a lookup).
 */
const CONNECTOR_FRAME_TYPES: Record<ConnectorToSidecarFrame["type"], true> = {
  "connector.hello": true,
  "connector.heartbeat": true,
  "connector.provider-usage": true,
  "connector.action.reply": true,
  "connector.fence.ack": true,
  "connector.session.bind": true,
  "connector.feed": true,
  "connector.feed.status": true,
  "connector.observation.failed": true,
  "connector.frame": true,
  "connector.agent.spawn": true,
  "connector.agent.report": true,
  "connector.corpus.write": true,
  "connector.corpus.read": true,
  "connector.corpus.serve.reply": true,
  "connector.app-agent.event": true,
  "connector.app-agent.corpus": true,
  "connector.revoke.self": true,
  "connector.github-token.request": true,
  "connector.merged-pulls.request": true,
  "connector.lane-attempts.read": true,
  "connector.agent-profile.request": true,
};

const SIDECAR_FRAME_TYPES: Record<SidecarToConnectorFrame["type"], true> = {
  "connector.hello.ack": true,
  "connector.heartbeat.ack": true,
  "connector.action.request": true,
  "connector.fence": true,
  "connector.observe.open": true,
  "connector.observe.refresh": true,
  "connector.observe.resize": true,
  "connector.observe.close": true,
  "connector.agent.spawn.reply": true,
  "connector.corpus.write.reply": true,
  "connector.corpus.read.reply": true,
  "connector.corpus.serve": true,
  "corpus.section.search": true,
  "corpus.section.get": true,
  "corpus.section.list": true,
  "connector.revoke.self.reply": true,
  "connector.github-token.reply": true,
  "connector.merged-pulls.reply": true,
  "connector.lane-attempts.reply": true,
  "connector.agent-profile.reply": true,
};

/** The message a parser gives a type it does not carry, the rejection under test. */
function unknownTypeRejection(parse: (text: string) => unknown, frameType: string): string {
  try {
    parse(JSON.stringify({ type: frameType }));
  } catch (error: unknown) {
    return error instanceof UplinkWireError ? error.message : String(error);
  }
  return "";
}

void test("every connector frame type in the union reaches a parser branch", () => {
  for (const frameType of Object.keys(CONNECTOR_FRAME_TYPES)) {
    assert.notEqual(
      unknownTypeRejection(parseConnectorFrame, frameType),
      "Uplink frame field type is not a connector frame",
      `${frameType} is in the union but no parser branch claims it`,
    );
  }
  assert.equal(
    unknownTypeRejection(parseConnectorFrame, "connector.not.a.frame"),
    "Uplink frame field type is not a connector frame",
    "a type outside the union is still refused, so the check above can fail",
  );
});

void test("every sidecar frame type in the union reaches a parser branch", () => {
  for (const frameType of Object.keys(SIDECAR_FRAME_TYPES)) {
    assert.notEqual(
      unknownTypeRejection(parseSidecarFrame, frameType),
      "Uplink frame field type is not a sidecar frame",
      `${frameType} is in the union but no parser branch claims it`,
    );
  }
  assert.equal(
    unknownTypeRejection(parseSidecarFrame, "connector.not.a.frame"),
    "Uplink frame field type is not a sidecar frame",
    "a type outside the union is still refused, so the check above can fail",
  );
});

void test("connector self-revocation frames parse only the bounded request and closed reply shapes", () => {
  const request = { type: "connector.revoke.self", requestId: "revoke-1" } as const;
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...request, nodeId: "ignored-foreign-node" })), request);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...request, requestId: "" })), UplinkWireError);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...request, requestId: "r".repeat(129) })), UplinkWireError);
  assert.throws(() => parseSidecarFrame(JSON.stringify(request)), UplinkWireError);

  for (const result of [
    { kind: "committed", generation: 7 },
    { kind: "refused", reason: "self" },
    { kind: "refused", reason: "gateway-role" },
    { kind: "refused", reason: "lock-busy" },
    { kind: "refused", reason: "lock-busy", holder: { pid: 4217, command: "cairn admit", acquiredAt: "2026-11-20T18:35:05.000Z" } },
    { kind: "refused", reason: "lock-unavailable" },
    { kind: "refused", reason: "config-changed" },
    { kind: "refused", reason: "validation" },
    { kind: "refused", reason: "commit" },
    { kind: "refused", reason: "indeterminate" },
    { kind: "refused", reason: "session-leg" },
    { kind: "refused", reason: "duplicate-request" },
    { kind: "unconfirmed" },
  ]) {
    const reply = { type: "connector.revoke.self.reply", requestId: "revoke-1", result };
    assert.deepEqual(parseSidecarFrame(serializeFrame(reply as never)), reply);
  }
  const busy = { type: "connector.revoke.self.reply", requestId: "r", result: { kind: "refused", reason: "lock-busy" } };
  const holder = { pid: 4217, command: "cairn admit", acquiredAt: "2026-11-20T18:35:05.000Z" };
  for (const invalid of [{}, { ...holder, command: "cairn\nadmit" }, { ...holder, acquiredAt: "" }]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...busy, result: { ...busy.result, holder: invalid } })), busy);
  }
  assert.throws(() => parseSidecarFrame(JSON.stringify({
    type: "connector.revoke.self.reply", requestId: "r", result: { kind: "refused", reason: "unknown" },
  })), UplinkWireError);
  assert.throws(() => parseSidecarFrame(JSON.stringify({
    type: "connector.revoke.self.reply", requestId: "r", result: { kind: "committed", generation: -1 },
  })), UplinkWireError);
});

void test("the heartbeat pair round-trips its nonce and its monotonic stamp", () => {
  const heartbeat = parseConnectorFrame(serializeFrame({
    type: "connector.heartbeat",
    nonce: "nonce-one",
    sentAtMilliseconds: 4_096,
  }));
  assert.deepEqual(heartbeat, {
    type: "connector.heartbeat",
    nonce: "nonce-one",
    sentAtMilliseconds: 4_096,
  });
  assert.deepEqual(
    parseSidecarFrame(serializeFrame({ type: "connector.heartbeat.ack", nonce: "nonce-one" })),
    { type: "connector.heartbeat.ack", nonce: "nonce-one" },
  );
  assert.throws(
    () => parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", nonce: "n" })),
    UplinkWireError,
    "a heartbeat without its stamp is refused",
  );
});

void test("a heartbeat carries the tool report, and an unknown one is left out without costing the heartbeat", () => {
  const heartbeat = { type: "connector.heartbeat", nonce: "tools", sentAtMilliseconds: 1 } as const;
  const corpusTools = { claude: "registered", codex: "missing", gemini: "disabled" } as const;
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ nonce: "tools", sentAtMilliseconds: 1, corpusTools })), { ...heartbeat, corpusTools });
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...heartbeat, corpusTools: { claude: "maybe" } })), heartbeat);
});

void test("machine load preserves valid fields without invalidating a heartbeat", () => {
  const heartbeat = { type: "connector.heartbeat", nonce: "load", sentAtMilliseconds: 1 } as const;
  const memory = { freeBytes: 0, totalBytes: 100 };
  const machineLoad = { sequence: 2, cpuBusy: 20, cpuCount: 4, loadAverage: [0, 0, 0], loadAverageUnsupported: true, memory };
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...heartbeat, machineLoad })), {
    ...heartbeat, machineLoad: { ...machineLoad, cpuBusy: null, loadAverage: null },
  });
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...heartbeat, machineLoad: { sequence: -1 } })), heartbeat);
});

void test("a machine's disks arrive with its load, and a wrong disk is unread without costing the load", () => {
  const load = { sequence: 1, cpuBusy: 0.5, cpuCount: 4, loadAverage: [0, 0, 0], loadAverageUnsupported: false, memory: null };
  const space = { freeBytes: 5, totalBytes: 100 };
  for (const [sent, read] of [
    [{ state: space }, { state: space }],
    [{ state: space, lanes: { freeBytes: 101, totalBytes: 100 } }, { state: space, lanes: null }],
    [{ state: { freeBytes: 0, totalBytes: 0 } }, { state: null }],
    [{ state: { freeBytes: 0.5, totalBytes: 100 }, lanes: null }, { state: null, lanes: null }],
    [{}, { state: null }],
  ]) assert.deepEqual(parseMachineLoad({ ...load, disks: sent }), { ...load, disks: read });
  for (const sent of [undefined, null, "full"]) assert.deepEqual(parseMachineLoad({ ...load, disks: sent }), load, "an older connector sends none");
});

void test("a disk is low below the larger limit and recovered only a tenth above it", () => {
  const limit = { freeGigabytes: 20, freePercent: 5 };
  const judged = (free: number, total: number) => {
    const { limitBytes, low, recovered } = judgeDisk({ freeBytes: free * 1e9, totalBytes: total * 1e9 }, limit);
    return [limitBytes / 1e9, low, recovered];
  };
  assert.deepEqual(judged(19, 100), [20, true, false]);
  assert.deepEqual(judged(20, 100), [20, false, false]);
  assert.deepEqual(judged(21, 100), [20, false, false]);
  assert.deepEqual(judged(22, 100), [20, false, true]);
  assert.deepEqual(judged(49, 1000), [50, true, false]);
  assert.deepEqual(judged(55, 1000), [50, false, true]);
  assert.equal(diskSpaceText({ freeBytes: 291_900_000, totalBytes: 994_700_000_000 }), "291 MB free of 994 GB");
});

void test("the echo reader claims a well-formed echo and nothing else", () => {
  assert.equal(
    heartbeatAckNonce(serializeFrame({ type: "connector.heartbeat.ack", nonce: "nonce-one" })),
    "nonce-one",
  );
  assert.equal(heartbeatAckNonce("not json at all"), undefined);
  assert.equal(heartbeatAckNonce(JSON.stringify(["connector.heartbeat.ack"])), undefined);
  assert.equal(heartbeatAckNonce(JSON.stringify({ type: "connector.fence", nodeId: "a", fence: 1 })), undefined);
  assert.equal(
    heartbeatAckNonce(JSON.stringify({ type: "connector.heartbeat.ack", nonce: 7 })),
    undefined,
    "a malformed echo falls through to the router, which owns wire errors",
  );
});

void test("a pane.resize names the agent it was sized for, and a missing or malformed one is refused", () => {
  const resizeRequest = (payload: unknown): string => JSON.stringify({
    type: "connector.action.request",
    requestId: "resize-occupant",
    nodeId: "node-a",
    budgetMs: 1_000,
    fence: 0,
    daemonGeneration: 0,
    action: "pane.resize",
    payload,
  });
  const base = { paneId: "w1:p1", columns: 100, rows: 30 };
  for (const occupant of [
    { terminalId: "term-a", sessionId: "session-a" },
    { terminalId: "term-a", sessionId: null },
  ]) {
    const parsed = parseSidecarFrame(resizeRequest({ ...base, occupant }));
    assert.deepEqual(parsed.type === "connector.action.request" ? parsed.payload : undefined, { ...base, occupant });
  }
  for (const [label, payload] of [
    ["no occupant", base],
    ["an occupant with no terminal", { ...base, occupant: { sessionId: "session-a" } }],
    ["an empty terminal id", { ...base, occupant: { terminalId: "", sessionId: null } }],
    ["a missing session field", { ...base, occupant: { terminalId: "term-a" } }],
    ["an empty session id", { ...base, occupant: { terminalId: "term-a", sessionId: "" } }],
  ] as const) {
    assert.throws(() => parseSidecarFrame(resizeRequest(payload)), UplinkWireError, label);
  }
});

void test("an agent's observed launch crosses the uplink intact, and an unknown effort is refused", () => {
  const snapshot = {
    terminal_id: "term_lane",
    agent_status: "working",
    pane_id: "w1WC:p1",
    workspace_id: "w1WC",
    agent: "claude",
    observed_launch: { source: "observed", model: "claude-opus-5-5", effort: "medium" },
  };
  const parsed = parseRawFeedEvent({ event: "agent.list", agents: [snapshot] });
  assert.deepEqual(parsed.event === "agent.list" ? parsed.agents[0]?.observed_launch : undefined, {
    source: "observed",
    model: "claude-opus-5-5",
    effort: "medium",
  });
  assert.throws(
    () => parseRawFeedEvent({
      event: "agent.list",
      agents: [{ ...snapshot, observed_launch: { source: "observed", effort: "turbo" } }],
    }),
    UplinkWireError,
  );
});

void test("parent assignment, explicit null and an unreadable dispatch roster survive the connector wire and raw feed", () => {
  const parent = { ref: { kind: "session", node: "parent-node", value: '["codex","session-2"]' }, label: "parent-orch" } as const;
  for (const selection of [parent, null]) {
    const frame = { type: "connector.action.request", requestId: "set-1", nodeId: "child-node", budgetMs: 1000, fence: 1, daemonGeneration: 1, action: "agent.parent.set", payload: { paneId: "pane-1", occupant: { terminalId: "term-1", sessionId: "session-1" }, parent: selection } };
    assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame);
    const reply = { type: "connector.action.reply", requestId: "set-1", action: "agent.parent.set", outcome: "ok", result: {} };
    assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
    const event = { event: "agent.list", agents: [{ terminal_id: "term-1", pane_id: "pane-1", workspace_id: "workspace-1", agent_status: "idle", parent_link: selection }] };
    assert.deepEqual(parseRawFeedEvent(event), event);
  }
  const unreadableRoster = { event: "agent.list", agents: [{ terminal_id: "term-1", pane_id: "pane-1", workspace_id: "workspace-1", agent_status: "idle", dispatch_roster_unavailable: true }] };
  assert.deepEqual(parseRawFeedEvent(unreadableRoster), unreadableRoster);
  const hello = { type: "connector.hello", protocolVersion: 30, forkCommit: "test", daemonProtocolVersion: 20, agentParentSet: true };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(hello)), hello);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...hello, agentParentSet: "yes" })));
});

void test("a ticket change crosses the connector wire with its pane, occupant and key, and a malformed key is refused", () => {
  const payload = { paneId: "pane-1", occupant: { terminalId: "term-1", sessionId: null }, ticket: "CAI-2" };
  const frame = { type: "connector.action.request", requestId: "ticket-1", nodeId: "node-a", budgetMs: 1000, fence: 1, daemonGeneration: 1, action: "agent.ticket.set", payload };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...frame, payload: { ...payload, ticket: "cai-2" } })), UplinkWireError);
  const reply = { type: "connector.action.reply", requestId: "ticket-1", action: "agent.ticket.set", outcome: "ok", result: {} };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
  const hello = { type: "connector.hello", protocolVersion: 30, forkCommit: "test", daemonProtocolVersion: 20, agentTicketSet: true };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(hello)), hello);
});

void test("join answers and results validate public handles and fixed outcomes", async () => {
  const { clientMessageSchema, serverMessageSchema, wireMessageTable } = await import("../src/index.ts");
  assert.deepEqual(wireMessageTable["fleet.join.answer"], {
    direction: "client-to-server", fields: {
      type: { kind: "literal", value: "fleet.join.answer" }, requestId: { kind: "string", minLength: 1 },
      joinRequestId: { kind: "string", pattern: "^[0-9a-f]{32}$" }, decision: { kind: "enum", values: ["approve", "deny"] },
      role: { kind: "enum", values: ["member", "director", "orchestrator"], optional: true },
      crew: { kind: "string", minLength: 1, pattern: "\\S", optional: true },
    },
  });
  assert.deepEqual(wireMessageTable["fleet.join.result"], {
    direction: "server-to-client", fields: {
      type: { kind: "literal", value: "fleet.join.result" }, requestId: { kind: "string", minLength: 1, optional: true },
      joinRequestId: { kind: "string", pattern: "^[0-9a-f]{32}$" }, status: { kind: "enum", values: ["approved", "denied", "admitted", "incomplete", "failed"] },
      reason: { kind: "enum", values: ["Request already answered", "Request expired", "Host unavailable", "Waiting for host", "Admission failed", "Admission timed out", "Admission unconfirmed", "Host setup unconfirmed", "Only members can join", "Members cannot have a crew", "Invalid admission request"], optional: true },
      refusal: { kind: "enum", optional: true, values: ["Unsafe protected path", "Protected ancestor unreadable", "Unsafe protected ancestor", "Protected directory unreadable", "Unsafe protected directory", "Protected file unreadable", "Unsafe protected file",
        "Protected file changed", "Protected read failed", "Invalid protected JSON", "Invalid host config", "Host config missing", "Install record changed", "Host service unavailable", "Host registry unavailable",
        "Host registry rejected admission", "Host install or admission busy", "Host repair required", "Member credential conflict", "Member credential missing", "Node already in use",
      ] },
    },
  });
  const answer = { type: "fleet.join.answer", requestId: "answer-1", joinRequestId: "a".repeat(32), decision: "approve" };
  for (const decision of ["approve", "deny"]) assert.equal(clientMessageSchema.safeParse({ ...answer, decision }).success, true);
  const assignedAnswer = { ...answer, role: "director", crew: "crew-a" };
  assert.deepEqual(clientMessageSchema.parse(assignedAnswer), assignedAnswer);
  for (const change of [{ joinRequestId: undefined }, { joinRequestId: "bad" }, { decision: "admit" }, { role: "host" }, { crew: " " }]) {
    assert.equal(clientMessageSchema.safeParse({ ...answer, ...change }).success, false);
  }
  const response = { type: "fleet.join.result", joinRequestId: answer.joinRequestId };
  for (const [status, accepted] of [["approved", true], ["denied", true], ["admitted", true], ["incomplete", true], ["failed", true], ["repaired", false]])
    assert.equal(serverMessageSchema.safeParse({ ...response, status }).success, accepted);
});

void test("join frames, close outcomes and comparison values are a separate browser-safe contract", async () => {
  const { JOIN_CLOSE, JOIN_UPGRADE_REFUSALS, JOIN_PROTOCOL_VERSIONS, connectorJoinSchema, connectorJoinPendingSchema, validInstallerNodeId, formatJoinComparisonValue } = await import("../src/fleet.ts");
  const { joinComparisonValue, machineSecretHash } = await import("../src/fleet-revocation.ts");
  assert.deepEqual(JOIN_CLOSE, {
    "join-refused": { code: 4410, reason: "join-refused", retryable: false },
    "join-too-soon": { code: 4411, reason: "join-too-soon", retryable: true },
    "join-queue-full": { code: 4412, reason: "join-queue-full", retryable: true },
    "already-admitted": { code: 4413, reason: "already-admitted", retryable: false },
  });
  assert.deepEqual(JOIN_UPGRADE_REFUSALS, { denied: { status: 403, retryable: false }, revoked: { status: 403, retryable: false }, unavailable: { status: 503, retryable: true } });
  assert.deepEqual(JOIN_PROTOCOL_VERSIONS, [29]);
  const frame = { type: "connector.join", protocolVersion: 29, nodeId: "node-a", machineName: "Machine A", os: "darwin" };
  assert.equal(validInstallerNodeId(frame.nodeId), true);
  assert.deepEqual(connectorJoinSchema.parse(frame), frame);
  for (const assignment of [{ role: "member" }, { crew: "crew-a" }]) {
    assert.equal(connectorJoinSchema.safeParse({ ...frame, ...assignment }).success, false);
  }
  assert.equal(connectorJoinSchema.safeParse({ ...frame, machineName: "a".repeat(65) }).success, false);
  assert.throws(() => parseConnectorFrame(JSON.stringify(frame)));
  assert.throws(() => parseSidecarFrame(JSON.stringify(frame)));
  const acknowledgment: ConnectorJoinPendingFrame = { type: "connector.join.pending", requestId: "a".repeat(32), comparisonValue: "0123-4567-89ab-cdef" };
  assert.deepEqual(connectorJoinPendingSchema.parse(acknowledgment), acknowledgment);
  for (const phase of ["approved", "queued", "checking", "reloading", "proving"]) {
    assert.deepEqual(connectorJoinPendingSchema.parse({ ...acknowledgment, phase }), { ...acknowledgment, phase });
  }
  for (const phase of [null, "", "admitted", 1]) assert.equal(connectorJoinPendingSchema.safeParse({ ...acknowledgment, phase }).success, false);
  assert.equal(formatJoinComparisonValue("0123456789abcdef".repeat(4)), "0123-4567-89ab-cdef");
  for (const hash of ["", "a".repeat(63), "A".repeat(64)]) assert.throws(() => formatJoinComparisonValue(hash));
  assert.equal(joinComparisonValue("a printable secret"), formatJoinComparisonValue(machineSecretHash("a printable secret")));
  const { parseServerMessage, wireMessageTable } = await import("../src/index.ts");
  const request = { requestId: "a".repeat(32), nodeId: "node-a", machineName: "Machine A", os: "darwin", comparisonValue: "0123-4567-89ab-cdef", firstSeen: "2026-11-01T12:00:00.000Z", lastSeen: "2026-11-01T12:00:00.000Z" };
  const snapshot = { type: "fleet.join.requests", requests: [request] };
  assert.deepEqual(parseServerMessage(snapshot), snapshot);
  assert.deepEqual(parseServerMessage({ type: snapshot.type, requests: [] }), { type: snapshot.type, requests: [] });
  assert.deepEqual(parseServerMessage({ ...snapshot, requests: [{ ...request, secret: "never sent", secretHash: "b".repeat(64) }] }), snapshot);
  for (const invalid of [undefined, null, Array(9).fill(request), [{ ...request, os: "unknown" }], [{ ...request, requestId: "bad" }], [{ ...request, comparisonValue: "bad" }], [{ ...request, firstSeen: "bad" }], [{ ...request, machineName: " bad" }]]) {
    assert.throws(() => parseServerMessage({ type: snapshot.type, requests: invalid }));
  }
  assert.deepEqual(wireMessageTable["fleet.join.requests"], {
    direction: "server-to-client",
    fields: {
      type: { kind: "literal", value: "fleet.join.requests" },
      requests: { kind: "array", maxItems: 8, items: { kind: "object", fields: {
        requestId: { kind: "string", pattern: "^[0-9a-f]{32}$" }, nodeId: { kind: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
        machineName: { kind: "string", pattern: "^(?=.{1,64}$)[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$" },
        os: { kind: "enum", values: ["darwin", "linux", "win32"] }, comparisonValue: { kind: "string", pattern: "^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$" },
        firstSeen: { kind: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" }, lastSeen: { kind: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" },
      } } },
    },
  });
});

const profileIdentity = { hostId: "profile-host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
void test("profile replies fit legal escaped files and reject decoded bytes over the file limit", () => {
  const entry = { path: "AGENTS.md", sha256: "b".repeat(64) };
  const frame = {
    type: "connector.agent-profile.reply", operation: "file", requestId: "profile-read",
    result: { outcome: "file", identity: profileIdentity, entry, content: Array.from({ length: 16 }, () => "\u0001".repeat(4095) + "\n").join("") },
  } as const;
  assert.deepEqual(parseSidecarFrame(serializeFrame(frame)), frame);
  assert.throws(() => parseSidecarFrame(serializeFrame({
    ...frame, result: { ...frame.result, content: "é".repeat(32_769) },
  })), UplinkWireError);
});

void test("profile manifests reject unknown versions and duplicate or unsafe entries", () => {
  const entries = Array.from({ length: 64 }, (_entry, index) => ({ path: `skills/skill-${index}/SKILL.md`, sha256: "b".repeat(64) }));
  const frame = (version: number, manifestEntries: typeof entries) => JSON.stringify({
    type: "connector.agent-profile.reply", operation: "desired", requestId: "profile-read",
    result: { outcome: "desired", identity: profileIdentity, manifest: { version, entries: manifestEntries } },
  });
  assert.equal(parseSidecarFrame(frame(1, entries)).type, "connector.agent-profile.reply");
  assert.throws(() => parseSidecarFrame(frame(2, entries)), UplinkWireError);
  assert.throws(() => parseSidecarFrame(frame(1, [entries[0]!, entries[0]!])), UplinkWireError);
  assert.throws(() => parseSidecarFrame(frame(1, [{ path: "../AGENTS.md", sha256: entries[0]!.sha256 }])), UplinkWireError);
});

void test("a heartbeat with the retired push-check count is accepted without it", () => {
  const sent = { type: "connector.heartbeat", nonce: "push-checks", sentAtMilliseconds: 0 };
  const frame = parseConnectorFrame(JSON.stringify({ ...sent, pushChecks: { sequence: 2, count: 0, unavailable: null } }));
  assert.equal(frame.type, "connector.heartbeat");
  assert.equal(Object.hasOwn(frame, "pushChecks"), false);
});

void test("managed start attempt frames preserve binding and reject incomplete authorization", () => {
  const attemptId = "a0000000-0000-4000-8000-000000000000";
  const request = { type: "connector.action.request", requestId: "start", nodeId: "node-a", budgetMs: 100,
    fence: 1, daemonGeneration: 1, action: "agent.start", payload: { paneId: "pane", name: "lane", kind: "claude",
      args: [], attempt: { id: attemptId, terminalId: "terminal" } } };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(request)), request);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...request, payload: { ...request.payload, attempt: { id: attemptId } } })), UplinkWireError);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...request, action: "agent.start.attempt", payload: { attemptId } })), UplinkWireError);
  const reply = { type: "connector.action.reply", requestId: "status", action: "agent.start.attempt", outcome: "ok",
    result: { kind: "bound", pane: { workspaceId: "work", paneId: "pane", terminalId: "terminal" }, start: "revoked" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { kind: "bound", pane: reply.result.pane } })), UplinkWireError);
});

void test("a fence proof requires a consumed start receipt", () => {
  const pane = { workspaceId: "work", paneId: "pane", terminalId: "terminal" };
  const receipt = { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null } };
  const reply = { type: "connector.action.reply", requestId: "status", action: "agent.start.attempt", outcome: "ok" };
  const bound = { kind: "bound", pane, start: "consumed", receipt };
  const attemptId = "a0000000-0000-4000-8000-000000000000";
  const ready = { kind: "ready", attemptId, process: "running", sequence: 9, name: null };
  for (const settlement of [{ kind: "fenced", attemptId }, { kind: "no-write", attemptId }, ready, { kind: "ready", attemptId, process: "exited" }]) {
    const frame = { ...reply, result: { ...bound, settlement } };
    assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
  }
  const settlement = { kind: "fenced", attemptId };
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { kind: "bound", pane, start: "revoked", settlement } })), UplinkWireError);
  const revoked = { ...reply, result: { kind: "bound", pane, start: "revoked", settlement: { kind: "no-write", attemptId } } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(revoked)), revoked);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { ...bound, settlement: { kind: "ready", attemptId } } })), UplinkWireError);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { kind: "bound", pane, start: "revoked", settlement: ready } })), UplinkWireError);
});

void test("optional launch proof preserves the ordinary attempt reply", () => {
  const attemptId = "a0000000-0000-4000-8000-000000000000";
  const pane = { workspaceId: "work", paneId: "pane", terminalId: "terminal" };
  const bound = { kind: "bound", pane, start: "consumed", foreground: { kind: "claude", sequence: 9, name: null },
    receipt: { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null } } };
  const reply = { type: "connector.action.reply", requestId: "status", action: "agent.start.attempt", outcome: "ok" };
  const launchProof = { ...pane, ...bound.foreground, format: 1, attemptId };
  const parse = (result: object) => parseConnectorFrame(JSON.stringify({ ...reply, result }));
  assert.deepEqual(parse({ ...bound, launchProof }), { ...reply, result: { ...bound, launchProof } });
  for (const invalid of [null, { ...launchProof, format: 2 }, { ...launchProof, kind: "codex" },
    { ...launchProof, sequence: 10 }, { ...launchProof, name: "other" }, { ...launchProof, terminalId: "other" }])
    assert.deepEqual(parse({ ...bound, launchProof: invalid }), { ...reply, result: bound });
  const settlement = { kind: "fenced", attemptId };
  assert.deepEqual(parse({ ...bound, settlement, launchProof }), { ...reply, result: { ...bound, settlement } });
});

void test("pair membership fields stay optional on connector heartbeats", () => {
  const heartbeat = { nonce: "42", sentAtMilliseconds: 100 };
  const signInPairRequest = { version: 1 as const, peerNodeId: "fixture peer" };
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...heartbeat, signInPairRequest })),
    { type: "connector.heartbeat", ...heartbeat, signInPairRequest });
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat(heartbeat)), { type: "connector.heartbeat", ...heartbeat });
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", ...heartbeat,
    signInPairRequest: { ...signInPairRequest, extra: true },
  })), { type: "connector.heartbeat", ...heartbeat });
  const ack = { type: "connector.heartbeat.ack", nonce: heartbeat.nonce };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(ack)), ack);
  assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, signInPairSupported: true, signInPairReply: { version: 2 } })),
    { ...ack, signInPairSupported: true });
  assert.equal(heartbeatAckNonce(JSON.stringify({ ...ack, signInPairSupported: true })), heartbeat.nonce);
});

void test("registry v2 rejects duplicate identities while v1 preserves them", async (context) => {
  const { machineSecretHash, parseRevocationDocument } = await import("../src/fleet-revocation.ts");
  const first = { nodeId: "first", secretHash: machineSecretHash("first secret"), credentialGeneration: 1 };
  const second = { nodeId: "second", secretHash: machineSecretHash("second secret"), credentialGeneration: 1 };
  const cases = [
    { title: "duplicate node ID", row: { ...second, nodeId: first.nodeId }, error: /duplicate node id/u },
    { title: "duplicate admitted hash", row: { ...second, secretHash: first.secretHash }, error: /duplicate admitted hash/u },
  ];
  for (const { title, row, error } of cases) {
    await context.test(title, () => {
      const snapshot = { generation: 1, admitted: [first, row], revokedHashes: [] };
      assert.deepEqual(parseRevocationDocument(JSON.stringify({ version: 1, ...snapshot })), snapshot);
      const admitted = snapshot.admitted.map(credential => ({ ...credential, role: "member" }));
      assert.throws(() => parseRevocationDocument(JSON.stringify({ version: 2, ...snapshot, admitted })), error);
    });
  }
});

void test("an agy foreground sends and accepts a Gemini marked-launch proof", () => {
  const pane = { workspaceId: "work", paneId: "pane", terminalId: "terminal" };
  const foreground = managedStartForeground({ workspace_id: pane.workspaceId, pane_id: pane.paneId,
    terminal_id: pane.terminalId, agent: "agy", agent_status: "idle", state_change_seq: 9 });
  assert.deepEqual(foreground, { kind: "gemini", name: null, sequence: 9 });
  const launchProof = { ...pane, ...foreground, format: 1, attemptId: "a0000000-0000-4000-8000-000000000000" };
  const frame = { type: "connector.action.reply", requestId: "status", action: "agent.start.attempt", outcome: "ok",
    result: { kind: "bound", pane, start: "consumed", foreground, launchProof,
      receipt: { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null } } } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
});

void test("a single-use observation id round-trips its base and an unmarked id stays reopenable", async () => {
  const { isSingleUseObservationId, singleUseObservationBase, singleUseObservationId } = await import("../src/fleet.ts");
  const minted = singleUseObservationId("3f2a-base", 7);
  assert.equal(minted, "once:3f2a-base:7");
  assert.equal(isSingleUseObservationId(minted), true);
  assert.equal(singleUseObservationBase(minted), "3f2a-base");
  for (const legacy of ["8aba8dbd-c12c-4f61-834f-3c021f31d0d1", "observation-1"]) {
    assert.equal(isSingleUseObservationId(legacy), false);
    assert.equal(singleUseObservationBase(legacy), undefined);
  }
  assert.equal(singleUseObservationBase("once:"), undefined, "a marked id with no base is malformed");
  assert.equal(singleUseObservationBase("once::3"), undefined);
});

void test("an agent list keeps a well-formed active run and reads a malformed one as no run", () => {
  const snapshot = { terminal_id: "term_1", agent_status: "idle", pane_id: "wSB:p1", workspace_id: "wSB" };
  const run = { label: "web tests", started_at: "2026-12-17T12:10:04.512Z" };
  const parsedRun = (activeRun: unknown) => {
    const parsed = parseRawFeedEvent({ event: "agent.list", agents: [{ ...snapshot, active_run: activeRun }] });
    return parsed.event === "agent.list" ? parsed.agents[0]?.active_run : "not a list";
  };
  assert.deepEqual(parsedRun(run), run);
  for (const malformed of [null, "web tests", { ...run, label: "" }, { ...run, label: "x".repeat(81) }, { ...run, started_at: "soon" }, { label: "web tests" }]) {
    assert.equal(parsedRun(malformed), undefined, JSON.stringify(malformed));
  }
});

void test("the hello acknowledgement carries start-only support when offered", () => {
  const ack = { type: "connector.hello.ack", protocolVersion: 58, nodeId: "host", fence: 0 };
  assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, startOnlyRelay: true })), { ...ack, startOnlyRelay: true });
  for (const startOnlyRelay of [undefined, false, "true"]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, startOnlyRelay })), ack);
  }
});

void test("a judge tier is all four fields, or only the model and effort a replay recorded", () => {
  const reply = (tier: Record<string, string>) => parseLocalReviewJudgeReply(JSON.stringify({ kind: "judge", invocationId: randomUUID(), tier,
    result: { ok: false, status: "failed", code: "budget_exhausted", message: "Spent", judgeRunId: "run", costUsd: 0, costStatus: "known", costUnavailable: null } }));
  const recorded = { model: "fixture-judge", effort: "medium" };
  assert.ok(reply(recorded));
  assert.ok(reply({ ...recorded, pool: "dollars", route: "direct" }));
  assert.equal(reply({ ...recorded, pool: "dollars" }), undefined);
  assert.equal(reply({ ...recorded, route: "direct" }), undefined);
});

void test("an expected terminal id survives parsing on every frame that carries one", () => {
  const base = { type: "connector.action.request", requestId: "r", nodeId: "n", budgetMs: 1_000, fence: 1, daemonGeneration: 1 };
  const payloads = {
    "pane.input": { paneId: "p", text: "a" },
    "pane.keys": { paneId: "p", keys: ["enter"] },
    "pane.read": { paneId: "p", source: "visible", lines: 10 },
    "pane.close": { paneId: "p" },
    "pane.resize": { paneId: "p", columns: 100, rows: 30 },
    "terminal.close": { id: "one", paneId: "p" },
  };
  for (const [action, payload] of Object.entries(payloads)) {
    const frame = { ...base, action, payload: { ...payload, expectedTerminalId: "term-a" } };
    assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame, action);
  }
  const observe = { type: "connector.observe.open", observationId: "o", sessionId: "s", paneId: "p", expectedTerminalId: "term-a" };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(observe)), observe);
});

void test("terminal.open carries that it is for a command only when the host says so", () => {
  const parsed = (payload: Record<string, unknown>) => (parseSidecarFrame(JSON.stringify({ type: "connector.action.request", requestId: "r", nodeId: "n",
    budgetMs: 1_000, fence: 1, daemonGeneration: 1, action: "terminal.open", payload })) as { payload: unknown }).payload;
  const plain = { id: "one", workingDirectory: "/work" };
  assert.deepEqual(parsed({ ...plain, forCommand: true }), { ...plain, forCommand: true });
  for (const forCommand of [undefined, false, "yes"]) assert.deepEqual(parsed({ ...plain, forCommand }), plain, String(forCommand));
});

void test("terminal.run refuses a control character, a long command and a malformed nonce or result", () => {
  const run = { paneId: "p", expectedTerminalId: "t", folder: "/w", command: "echo '\u2019' \"x\" $y", nonce: "abc123def456" };
  const frame = (payload: object) => JSON.stringify({ type: "connector.action.request", requestId: "r", nodeId: "n",
    budgetMs: 1_000, fence: 1, daemonGeneration: 1, action: "terminal.run", payload });
  assert.doesNotThrow(() => parseSidecarFrame(frame(run)));
  assert.doesNotThrow(() => parseSidecarFrame(frame({ ...run, command: "x".repeat(4_000) })));
  for (const bad of [{ command: "a\nb" }, { command: "a\tb" }, { command: "a\u001bb" }, { command: "a\u0003" }, { command: "a\u2028b" },
    { folder: "/w\r" }, { command: "x".repeat(4_001) }, { command: "" }, { nonce: "a:b" }, { nonce: "short" }]) {
    assert.throws(() => parseSidecarFrame(frame({ ...run, ...bad })), JSON.stringify(bad).slice(0, 60));
  }
  const reply = (action: string, result: object) => parseConnectorFrame(JSON.stringify({
    type: "connector.action.reply", requestId: "r", action, outcome: "ok", result }));
  assert.ok(reply("terminal.run", { sent: false, shell: "bash" }));
  assert.ok(reply("terminal.run.read", { ended: true, exitCode: -1, output: "o" }));
  assert.throws(() => reply("terminal.run", { sent: false }));
  assert.throws(() => reply("terminal.run.read", { ended: true, exitCode: 2 ** 31, output: "" }));
  assert.throws(() => reply("terminal.run.read", { ended: true, exitCode: 0, output: "x".repeat(4_097) }));
});

void test("a terminal.run.read result says that the start marker was seen only when the connector did", () => {
  const resultOf = (result: object) => (parseConnectorFrame(JSON.stringify({
    type: "connector.action.reply", requestId: "r", action: "terminal.run.read", outcome: "ok", result })) as { result: unknown }).result;
  assert.deepEqual(resultOf({ ended: false, startSeen: true }), { ended: false, startSeen: true });
  for (const startSeen of [undefined, false, "yes"]) assert.deepEqual(resultOf({ ended: false, startSeen }), { ended: false });
});

void test("an agent.start result keeps a repository key, parses without one and refuses a malformed one", () => {
  const parse = (result: object) => parseConnectorFrame(JSON.stringify({
    type: "connector.action.reply", requestId: "request-1", action: "agent.start", outcome: "ok",
    result: { agentId: "term-1", sessionId: null, paneId: "w1:p1", ...result },
  }));
  const resultOf = (result: object) => (parse(result) as { result: Record<string, unknown> }).result;
  assert.equal(resultOf({ repository: "owner/repo" }).repository, "owner/repo");
  assert.equal(Object.hasOwn(resultOf({}), "repository"), false);
  for (const repository of ["Owner/Repo", "owner/repo.git", `${GITHUB_WEB_ORIGIN}/owner/repo`, "owner", 7, null]) {
    assert.throws(() => parse({ repository }), /field repository/u, String(repository));
  }
});

void test("the feed keeps an owner/repo, and drops any other repository value without refusing the list", () => {
  const parsed = (extra: Record<string, unknown>) => {
    const event = parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "t1", agent_status: "idle", pane_id: "p1", workspace_id: "w1", ...extra }] });
    assert.ok(event.event === "agent.list" && event.agents[0] !== undefined);
    return event.agents[0];
  };
  for (const repository of ["owner/name", "Owner-1/repo.js_2", "a--b/.github"]) {
    assert.equal(parsed({ github_repo: repository }).github_repo, repository);
  }
  for (const refused of ["name", "owner/", "/name", "owner/name/more", "owner /name", "-owner/name", "owner/..", "owner/.", "owner/na me", "", 7, null]) {
    assert.equal(Object.hasOwn(parsed({ github_repo: refused }), "github_repo"), false, JSON.stringify(refused));
  }
  assert.equal(Object.hasOwn(parsed({}), "github_repo"), false);
});

void test("the Gemini gateway refusal table holds exactly these reasons and sentences", () => {
  assert.deepEqual(GEMINI_GATEWAY_REFUSALS, {
    "route-missing": "Gateway route missing.",
    "choice-unknown": "Fleet gateway choice is not known.",
    "kinds-unreadable": "Gateway agent kinds are unreadable.",
    "route-mismatch": "Gateway route does not match fleet mode.",
    "record-pending": "Fleet mode change pending.",
    "record-unreadable": "Fleet mode record unreadable.",
    "gateway-unreachable": "Model gateway unreachable.",
    "port-not-ready": "Gemini gateway port not ready.",
    "balancer-missing": "Gateway lacks gemini; rerun the gateway install with gemini.",
    "model-not-served": "Gemini is not served by the gateway.",
    "key-rejected": "Gateway rejected this machine's key.",
    "start-refused": "Gateway refused the Gemini start.",
    "agy-settings-unwritten": "Cairn could not write agy's gateway settings.",
    "agy-option-unsupported": "Update Cairn to use this agy version.",
    "agy-unregistered": "agy path is not registered.",
    "agy-never-opened": "agy was never opened on this machine.",
    "gateway-key-missing": "Gateway key missing.",
    "gateway-key-unsafe": "Gateway key file is not private.",
    "herdr-native-restore-unverified": "Herdr still restores agents itself.",
    "herdr-config-unverified": "Herdr's restore setting could not be checked.",
    "gemini-marked-platform-unsupported": "Gemini gateway needs macOS, Linux or Windows.",
    "pane-shell-unsupported": "This pane's shell can't run the Gemini launcher.",
    "agy-location-unsupported": "Install Antigravity in its default folder.",
    "missing-route-key": "Gateway route missing.",
    "unknown-route-key": "Gemini gateway start refused.",
    "bad-label": "Gemini gateway start refused.",
    "bad-provider-name": "Gemini gateway start refused.",
    "route-target-not-absolute": "Gemini gateway start refused.",
    "route-target-missing": "Gemini gateway start refused.",
    "route-target-not-file": "Gemini gateway start refused.",
    "route-target-unreadable": "Gemini gateway start refused.",
    "route-target-invalid": "Gemini gateway start refused.",
    "resume-unavailable": "Gemini gateway resume unavailable",
    "acp-unavailable": "Gemini gateway ACP unavailable",
    "route-changed": "Gemini gateway route changed",
    "receipt-unavailable": "Gemini gateway launch receipt unavailable",
    "marked-launch-unavailable": "Gemini gateway marked launch unavailable",
    "agy-unavailable": "Gemini gateway agy executable unavailable",
    "agy-script": "Gemini gateway agy resolved to a script",
    "conversation-on-gateway": "Conversation runs on the gateway.",
    "conversation-on-own-sign-in": "Conversation runs on its own sign-in.",
    "conversation-unrecorded": "Gateway conversation was not recorded.",
    "conversations-unreadable": "Conversation records cannot be read.",
  });
});

void test("the Muse gateway refusal table holds exactly these reasons and sentences", () => {
  assert.deepEqual(MUSE_GATEWAY_REFUSALS, {
    "route-missing": "Gateway route missing.",
    "choice-unknown": "Fleet gateway choice is not known.",
    "kinds-unreadable": "Gateway agent kinds are unreadable.",
    "route-mismatch": "Gateway route does not match fleet mode.",
    "record-pending": "Fleet mode change pending.",
    "record-unreadable": "Fleet mode record unreadable.",
    "gateway-unreachable": "Model gateway unreachable.",
    "port-not-ready": "Muse gateway port not ready.",
    "balancer-missing": "Gateway lacks gemini; rerun the gateway install with gemini.",
    "model-not-served": "Muse is not served by the gateway.",
    "key-rejected": "Gateway rejected this machine's key.",
    "start-refused": "Gateway refused the Muse start.",
    "agy-settings-unwritten": "Cairn could not write agy's gateway settings.",
    "agy-option-unsupported": "Update Cairn to use this agy version.",
    "agy-unregistered": "agy path is not registered.",
    "agy-never-opened": "agy was never opened on this machine.",
    "gateway-key-missing": "Gateway key missing.",
    "gateway-key-unsafe": "Gateway key file is not private.",
    "herdr-native-restore-unverified": "Herdr still restores agents itself.",
    "herdr-config-unverified": "Herdr's restore setting could not be checked.",
    "gemini-marked-platform-unsupported": "Muse gateway needs macOS, Linux or Windows.",
    "pane-shell-unsupported": "This pane's shell can't take Muse's settings.",
    "agy-location-unsupported": "Install Antigravity in its default folder.",
    "missing-route-key": "Gateway route missing.",
    "unknown-route-key": "Muse gateway start refused.",
    "bad-label": "Muse gateway start refused.",
    "bad-provider-name": "Muse gateway start refused.",
    "route-target-not-absolute": "Muse gateway start refused.",
    "route-target-missing": "Muse gateway start refused.",
    "route-target-not-file": "Muse gateway start refused.",
    "route-target-unreadable": "Muse gateway start refused.",
    "route-target-invalid": "Muse gateway start refused.",
    "resume-unavailable": "Gemini gateway resume unavailable",
    "acp-unavailable": "Gemini gateway ACP unavailable",
    "route-changed": "Muse gateway route changed.",
    "receipt-unavailable": "Gemini gateway launch receipt unavailable",
    "marked-launch-unavailable": "Gemini gateway marked launch unavailable",
    "agy-unavailable": "Gemini gateway agy executable unavailable",
    "agy-script": "Gemini gateway agy resolved to a script",
    "conversation-on-gateway": "Conversation runs on the gateway.",
    "conversation-on-own-sign-in": "Conversation runs on its own sign-in.",
    "conversation-unrecorded": "Gateway conversation was not recorded.",
    "conversations-unreadable": "Conversation records cannot be read.",
  });
});

void test("a connector's agent list keeps the shell's folder and the agent's own", () => {
  const listed = { terminal_id: "term-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", cwd: "/work/one", foreground_cwd: "/work/one/wt" };
  const event = parseRawFeedEvent({ event: "agent.list", agents: [listed] });
  assert.deepEqual(event.event === "agent.list" ? [event.agents[0]?.cwd, event.agents[0]?.foreground_cwd] : [], ["/work/one", "/work/one/wt"]);
});

void test("the refusals of a start without a repository are exactly these five", () => {
  assert.deepEqual(GITHUB_WITHOUT_REPOSITORY_REFUSALS, {
    settingUnknown: 'connector.githubForAgentsWithoutRepository must be "machine" or "cairn".',
    settingUnreadable: "Could not read connector.githubForAgentsWithoutRepository from the Cairn config.",
    relayUnavailable: "GitHub Git relay unavailable.",
    cliMissing: "GitHub CLI not found on this machine",
    gitMissing: "Git not found on this machine",
  });
});

void test("the unchecked Muse refusals are one sentence for Forget and one for Resume", () => {
  assert.deepEqual(MUSE_UNCHECKED_REFUSALS, {
    forget: "Could not check whether Muse is still running",
    resume: "Could not check whether that Muse conversation is running",
  });
});

void test("a missing GitHub token reply keeps only a bare HTTPS origin", () => {
  const type = "connector.github-token.reply";
  const read = (browserOrigin: string) => {
    const frame = parseSidecarFrame(JSON.stringify({ type, requestId: randomUUID(), result: { kind: "missing", browserOrigin } }));
    assert.ok(frame.type === type && frame.result.kind === "missing");
    return frame.result.browserOrigin;
  };
  assert.equal(read("https://cairn-host"), "https://cairn-host");
  for (const bad of ["https://user:pw@cairn-host", "https://cairn-host/?key=1", "https://cairn-host/#t",
    "https://cairn-host/", "http://cairn-host", "cairn"]) assert.equal(read(bad), undefined, bad);
});

void test("a merged pull requests question and its answer cross the wire, and a bad one is refused", () => {
  const requestId = randomUUID();
  const request = { type: "connector.merged-pulls.request", requestId, repository: "owner/repo", branches: ["agent/x"] };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(request)), request);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...request, branches: [] })), UplinkWireError);
  const reply = { type: "connector.merged-pulls.reply", requestId, result: { kind: "unread" } };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(reply)), reply);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...reply, result: { kind: "none" } })), UplinkWireError);
  const read = { ...reply, result: { kind: "read", pulls: [], truncatedBranches: ["agent/x"] } };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(read)), read);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...reply, result: { kind: "read", pulls: [] } })), UplinkWireError);
});

void test("a lane copy request and its answers cross the wire, and a bad one is refused", () => {
  const frame = { type: "connector.action.request", requestId: "copy-1", nodeId: "node-a", budgetMs: 1000, fence: 1, daemonGeneration: 1, action: "lane.copy" };
  const make = { op: "make", attemptId: "start-1", lane: "lane-a", ticket: "ABC-1", kind: "claude", workingDirectory: "/work" };
  for (const payload of [make, { op: "remove", attemptId: "start-1" }, { op: "remove", attemptId: "copy-1", startId: "start-1" }]) {
    assert.deepEqual((parseSidecarFrame(JSON.stringify({ ...frame, payload })) as { payload: unknown }).payload, payload);
  }
  for (const payload of [{ ...make, ticket: "nope" }, { ...make, workingDirectory: "" }, { op: "list", attemptId: "start-1" }]) {
    assert.throws(() => parseSidecarFrame(JSON.stringify({ ...frame, payload })), UplinkWireError);
  }
  const reply = { type: "connector.action.reply", requestId: "copy-1", action: "lane.copy", outcome: "ok" };
  for (const result of [{ kind: "removed" }, { kind: "kept", line: "It holds changes or files.", folder: "/r" },
    { kind: "copy", root: "/r", startFolder: "/r/s", mainCheckout: "/m", branch: "agent/x", others: ["/r2/s"] }]) {
    assert.deepEqual((parseConnectorFrame(JSON.stringify({ ...reply, result })) as { result: unknown }).result, result);
  }
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { kind: "copy", root: "/r" } })), UplinkWireError);
});
void test("app agent event frames require a positive worker generation and preserve both turn IDs", () => {
  const frame = { type: "connector.app-agent.event", nodeId: "worker", conversationId: "chat", workerGeneration: 1, turnId: "turn",
    event: { type: "turn_done", turnId: "turn", reason: "completed" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...frame, turnId: "another" })), { ...frame, turnId: "another" });
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...frame, workerGeneration: 0 })));
});

void test("the harness end only publishes its fixed refusal words", () => {
  const words = {
    unread: "The agent identity store could not be read.",
    missing: "The agent identity was not found.",
    recorded: "Another end is still recorded.",
    binding: "The saved agent does not match this pane and session.",
    reservation: "The saved end changed.",
    pane: "The expected terminal could not be confirmed.",
    session: "The expected agent session could not be confirmed.",
    process: "The expected agent process could not be confirmed.",
    unrecorded: "The close was not recorded.",
    permission: "A permission switch is already open.",
    confirmation: "closing this pane would close a worktree group",
  };
  assert.deepEqual(HARNESS_END_REFUSALS, words);
  const frame = (cause: string) => ({ type: "connector.action.reply", requestId: "end-fixture", action: "agent.harness.end",
    outcome: "refused", reason: { code: "launch-precondition-failed", cause } });
  for (const cause of Object.values(words)) assert.deepEqual(parseConnectorFrame(JSON.stringify(frame(cause))), frame(cause));
  assert.throws(() => parseConnectorFrame(JSON.stringify(frame("/fixture/private/path"))), UplinkWireError);
});

void test("Gemini client key refusals carry only the shared continuation message", () => {
  const message = "A cliproxyapi update is not finished. Run: cairn model-gateway update gemini";
  const issue = (cause: string) => ({ type: "connector.action.reply", requestId: "update", action: "gateway.key.issue",
    outcome: "refused", reason: { code: "gateway-update-open", cause } });
  const cleanup = (writeRefusal: string) => ({ type: "connector.action.reply", requestId: "update", action: "gateway.keys.reconcile",
    outcome: "ok", result: { expected: ["gemini"], gemini: { available: false, cleanup: [], writeRefusal } } });
  for (const frame of [issue, cleanup]) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify(frame(message))), frame(message));
    assert.throws(() => parseConnectorFrame(JSON.stringify(frame("unexpected refusal"))), UplinkWireError);
  }
});
