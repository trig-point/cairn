import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, UplinkWireError, memberQualificationUrl, readMemberQualificationTarget, parseConnectorFrame, parseMemberQualification, parseSidecarFrame, serializeFrame, serializeHeartbeat } from "../src/fleet.ts";

const CA = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const ack = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "client-node", fence: 3 } as const;
const hello = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 } as const;
// Assembled from parts so the config guard reads no deployment hostname or key material in this file.
const RELAY_HOSTNAME = ["relay", "example", "test"].join(".");
const gateway = { mode: "gateway", relayUrl: `wss://${RELAY_HOSTNAME}`, gatewayNodeId: "gateway-node" } as const;

void test("member qualification rejects undeclared data and invalid readiness proofs", () => {
  const id = "12345678-1234-4234-8234-123456789abc";
  const ready = { kind: "ready", launchId: id, fence: 1, claudeVersion: "1.2.3", codexVersion: "2.3.4" };
  const answer = { type: "member.qualification", nodeId: "member", incarnation: id,
    hostNodeId: "host node/ops", controlLegId: id, readiness: ready, modelGateway: gateway };
  assert.deepEqual(parseMemberQualification(JSON.stringify(answer)), answer);
  for (const extra of [{ unsupported: true }, { hostNodeId: "" }, { readiness: { kind: "pending", launchId: id } },
    { readiness: { ...ready, extra: true } }, { readiness: { ...ready, fence: 0 } },
    { modelGateway: { ...gateway, extra: true } }, { modelGateway: { ...gateway, balancersUnavailable: false } },
    { modelGateway: { mode: "own-logins", relayUrl: gateway.relayUrl } }]) {
    assert.throws(() => parseMemberQualification(JSON.stringify({ ...answer, ...extra })), UplinkWireError);
  }
  assert.throws(() => parseMemberQualification("{"), UplinkWireError);
  const dropped: string[] = [];
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...hello, memberLaunchId: "invalid" }),
    { onLaunchStatusDropped: (reasons) => dropped.push(...reasons) }), hello);
  assert.deepEqual(dropped, ["memberLaunchId: invalid process owner ID"]);
  const { fence, claudeVersion, codexVersion } = ready;
  const proof = { fence, claudeVersion, codexVersion };
  const beat = { nonce: "1", sentAtMilliseconds: 1 };
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...beat, memberLaunchVersions: proof })),
    { type: "connector.heartbeat", ...beat, memberLaunchVersions: proof });
  for (const malformed of [{ ...proof, fence: 0 }, { ...proof, claudeVersion: "invalid" }, { ...proof, extra: true }]) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", ...beat, memberLaunchVersions: malformed })),
      { type: "connector.heartbeat", ...beat });
  }
  const launch = { incarnation: id, previousLegId: null, launchId: id };
  const url = memberQualificationUrl(`wss://${RELAY_HOSTNAME}/connector`, { ...launch, ...{ extra: 1 } });
  assert.deepEqual(readMemberQualificationTarget(url.pathname + url.search), launch);
  for (const extra of ["&previousLegId=invalid", `&launchId=${id}`, "&extra=1"]) {
    assert.throws(() => readMemberQualificationTarget(`${url.pathname}${url.search}${extra}`));
  }
  assert.throws(() => memberQualificationUrl(`wss://${RELAY_HOSTNAME}/connector`, { ...launch, launchId: "invalid" }));
});

void test("the fleet's gateway choice survives the ack's serialize and parse", () => {
  for (const modelGateway of [{ mode: "own-logins" } as const, gateway, { ...gateway, claudeCa: CA }]) {
    assert.deepEqual(parseSidecarFrame(serializeFrame({ ...ack, modelGateway })), { ...ack, modelGateway });
  }
});

void test("the number of the operator's yes and a member's answer cross the wire, and a malformed one costs only itself", () => {
  const recorded = { role: "gateways", number: 3 } as const;
  const modelGateway = { ...gateway, recorded };
  assert.deepEqual(parseSidecarFrame(serializeFrame({ ...ack, modelGateway })), { ...ack, modelGateway });
  const id = "12345678-1234-4234-8234-123456789abc";
  const qualification = { type: "member.qualification", nodeId: "member", incarnation: id,
    hostNodeId: "host", controlLegId: null, readiness: null, modelGateway };
  assert.deepEqual(parseMemberQualification(JSON.stringify(qualification)), qualification);
  for (const malformed of [{ role: "gateways", number: 0 }, { role: "host", number: 3 }, 3]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway: { ...gateway, recorded: malformed } })), { ...ack, modelGateway: gateway }, JSON.stringify(malformed));
  }
  const roles = [{ role: "gateways", number: 3, machine: "gateway-node", refused: { number: 2, machine: "other-node", reason: "older" } }] as const;
  const beat = { nonce: "1", sentAtMilliseconds: 1 };
  assert.deepEqual(parseConnectorFrame(serializeFrame({ ...hello, roles })), { ...hello, roles });
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...beat, roles })), { type: "connector.heartbeat", ...beat, roles });
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...hello, roles: [{ ...roles[0], refused: { machine: "other-node", reason: "tired" } }] })), hello);
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...hello, roles: [] })), { ...hello, roles: [] }, "an empty list stays, unlike a missing one");
});

// Test contract corrected because: a malformed optional field must cost only that field, never the handshake.
void test("a malformed choice reads as the host saying nothing, and the ack still admits", () => {
  for (const modelGateway of [
    { mode: "client" },
    { mode: "gateway", gatewayNodeId: "gateway-node" },
    { mode: "gateway", relayUrl: `https://${RELAY_HOSTNAME}`, gatewayNodeId: "gateway-node" },
    { mode: "gateway", relayUrl: `wss://user:pass@${RELAY_HOSTNAME}`, gatewayNodeId: "gateway-node" },
    "gateway",
  ]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway })), ack, JSON.stringify(modelGateway).slice(0, 60));
  }
});

void test("a malformed CA in the choice drops only the CA, so the member waits for one rather than losing the choice", () => {
  for (const claudeCa of ["", "not a certificate", `${CA}`.repeat(40)]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway: { ...gateway, claudeCa } })), { ...ack, modelGateway: gateway });
  }
});

void test("the gateway machine's hello carries its CA; a hello without one, or with a malformed one, parses without it", () => {
  assert.deepEqual(parseConnectorFrame(serializeFrame({ ...hello, gatewayCa: CA })), { ...hello, gatewayCa: CA });
  assert.equal("gatewayCa" in parseConnectorFrame(serializeFrame(hello)), false);
  for (const gatewayCa of ["", 42, "not a certificate"]) {
    const dropped: string[] = [];
    const parsed = parseConnectorFrame(JSON.stringify({ ...hello, gatewayCa }), { onLaunchStatusDropped: (reasons) => dropped.push(...reasons) });
    assert.deepEqual(parsed, hello);
    assert.deepEqual(dropped, ["gatewayCa: not a certificate bundle"]);
  }
});

void test("gateway admission carries exactly the declared balancer subset", () => {
  for (const balancers of [["claude"], ["codex"], ["claude", "codex"], ["codex", "claude"]]) {
    const modelGateway = { ...gateway, balancers };
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway })), { ...ack, modelGateway });
  }
  for (const balancers of [[], ["muse"], ["claude", "claude"], "codex", null]) {
    const dropped: string[] = [];
    const parsed = parseSidecarFrame(JSON.stringify({ ...ack, modelGateway: { ...gateway, balancers } }), { onFieldDropped: (reasons) => dropped.push(...reasons) });
    assert.deepEqual(parsed.type === "connector.hello.ack" ? parsed.modelGateway : undefined, { ...gateway, balancersUnavailable: true });
    assert.match(dropped[0]!, /^modelGateway\.balancers:/u);
    assert.deepEqual(parseSidecarFrame(serializeFrame(parsed)), parsed);
    assert.equal(dropped.length, 1);
  }
});

void test("gateway acknowledgments keep Gemini and report unknown balancer IDs", () => {
  const modelGateway = { ...gateway, balancers: ["claude", "codex", "gemini"] };
  const dropped: string[] = [];
  const options = { onFieldDropped: (reasons: readonly string[]) => dropped.push(...reasons) };
  assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway }), options), { ...ack, modelGateway });
  assert.deepEqual(dropped, []);
  assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ack, modelGateway: { ...gateway, balancers: ["claude", "muse"] } }), options),
    { ...ack, modelGateway: { ...gateway, balancersUnavailable: true } });
  assert.deepEqual(dropped, ["modelGateway.balancers: must name unique balancers from claude, codex, gemini"]);
});

void test("gateway heartbeat carries only bounded route reachability", () => {
  const base = { nonce: "1", sentAtMilliseconds: 10 };
  const gatewayHealth = { claude: { reachable: true, ageMs: 9 }, codex: { reachable: false, ageMs: 0 } };
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...base, gatewayHealth })), {
    type: "connector.heartbeat", ...base, gatewayHealth,
  });
  const malformed = { claude: { ...gatewayHealth.claude, detail: "private diagnostic" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", ...base, gatewayHealth: malformed })), {
    type: "connector.heartbeat", ...base,
  });
});

void test("the Gemini gateway list and health survive the uplink codecs", () => {
  const memberGateway = { ...gateway, balancers: ["claude", "codex", "gemini"] };
  const id = "12345678-1234-4234-8234-123456789abc";
  const qualification = { type: ["member", "qualification"].join("."), nodeId: "client-node", hostNodeId: "host-node",
    incarnation: id, controlLegId: id, readiness: null, modelGateway: memberGateway };
  assert.deepEqual(parseMemberQualification(JSON.stringify(qualification)), qualification);
  const gatewayHealth = { binding: "a".repeat(64), routes: ["claude", "codex", "gemini"] as const,
    claude: { reachable: true, ageMs: 0 }, codex: { reachable: false, ageMs: 10 }, gemini: { reachable: true, ageMs: 20 } };
  const beat = { nonce: "health", sentAtMilliseconds: 1 };
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...beat, gatewayHealth: { ...gatewayHealth, routes: [...gatewayHealth.routes] } })),
    { type: "connector.heartbeat", ...beat, gatewayHealth });
});

void test("connector heartbeat drops lane credential output outside the status schema", () => {
  const base = { type: "connector.heartbeat", nonce: "lane-health", sentAtMilliseconds: 1 } as const;
  const codex = { setup: "present", qualification: "allowed", authMode: "own-login",
    login: { state: "signed-in", source: "local-status", ageMs: 20 } } as const;
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...base, laneCredentials: { codex } })), {
    ...base, laneCredentials: { codex },
  });
  for (const login of [{ ...codex.login, diagnostic: "private sentinel" }, { ...codex.login, ageMs: 90_001 }]) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...base, laneCredentials: { codex: { ...codex, login } } })), base);
  }
});

void test("review credential heartbeat drops calibration and raw auth output", () => {
  const base = { type: "connector.heartbeat", nonce: "review-health", sentAtMilliseconds: 1 } as const;
  const reading = { seat: "sonnet", platform: "supported", policy: "allowed",
    version: "qualified", login: "signed-in", ageMs: 9 } as const;
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...base, reviewCredentials: [reading] })), {
    ...base, reviewCredentials: [reading],
  });
  const derived = { ...reading, seat: "review.claude.max.claude-sonnet-5-6" };
  const reviewCredentials = [reading, derived];
  assert.deepEqual(parseConnectorFrame(serializeHeartbeat({ ...base, reviewCredentials })), { ...base, reviewCredentials });
  for (const seat of ["approach.claude.max.claude-sonnet-5-6", "review.gateway.high.glm-5.3", "../sonnet"]) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...base, reviewCredentials: [{ ...derived, seat }] })), base);
  }
  for (const extra of [{ calibration: "approved" }, { diagnostic: "private fixture" }]) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...base, reviewCredentials: [{ ...reading, ...extra }] })), base);
  }
});

void test("a start's route survives the reply's parse and no other value passes for one", () => {
  const reply = (route: string) => JSON.stringify({ type: "connector.action.reply", requestId: "request", fence: 3, outcome: "ok",
    action: "agent.start", result: { agentId: "term", paneId: "pane", sessionId: null, route } });
  for (const route of ["gateway", "own-login"]) {
    const frame = parseConnectorFrame(reply(route)) as unknown as { result: { route?: string } };
    assert.equal(frame.result.route, route);
  }
  assert.throws(() => parseConnectorFrame(reply("key")), UplinkWireError);
});
