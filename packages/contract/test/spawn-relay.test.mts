import { agentSpawnManagedSchema, agentSpawnPlacementSchema } from "../src/generated/validators.ts";
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { SPAWN_PERSON_GATE_REASONS, managedRoutesSchema, parseConnectorAgentSpawn, parseSpawnRelayRequest, parseSpawnRelayReply, MAX_SPAWN_RELAY_BYTES } from "../src/fleet/spawn-relay.ts";
import { parseConnectorFrame, parseSidecarFrame, serializeFrame, type SidecarToConnectorFrame } from "../src/fleet/uplink-wire.ts";
const request = { relay: 1, nodeId: "target", name: "lane", kind: "claude", workingDirectory: "/work", oneShot: false, firstPrompt: "brief" } as const;

void test("lane attempts frames preserve the cursor and reject unexpected fields", () => {
  const read = { type: "connector.lane-attempts.read", requestId: "read", after: 15 } as const;
  const legacy = { rowid: 16, machine: "remote", name: "finished", kind: "claude", phase: "done", sessionId: "saved-session",
    managed: false, parentName: "crew-orch" };
  const qualified = { ...legacy, rowid: 17, parentNode: "parent-machine" };
  const reply = { type: "connector.lane-attempts.reply", requestId: "read",
    result: { kind: "rows", rows: [legacy, qualified], next: 30 } } satisfies SidecarToConnectorFrame;
  assert.deepEqual(parseConnectorFrame(serializeFrame(read)), read);
  assert.deepEqual(parseSidecarFrame(serializeFrame(reply)), reply);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...read, after: -1 })), /Invalid lane attempts request/u);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...read, nodeId: "other" })), /Invalid lane attempts request/u);
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...reply, result: { kind: "rows", rows: "[]" } })), /Invalid lane attempts reply/u);
  for (const row of [{ ...qualified, parentNode: " " }, { ...qualified, parentName: undefined }]) {
    assert.throws(() => parseSidecarFrame(JSON.stringify({ ...reply, result: { kind: "rows", rows: [row] } })), /Invalid lane attempts reply/u);
  }
});

void test("the Gemini gateway route carries its revision through managed offers and confirmations", () => {
  const { nodeId, ...lane } = request;
  const startId = "11111111-1111-4111-8111-111111111111";
  const route = { label: "Gemini gateway", revision: "a".repeat(64) };
  const offer = { nodeId, startId, kind: "gemini", route };
  const reply = { relay: 1, outcome: "placement", status: "confirm", offer };
  const placement = { version: "1", mode: "explicit", nodeId, startId, confirmation: offer };
  const confirmation = { ...lane, kind: "gemini", profile: null, placement };
  assert.deepEqual(managedRoutesSchema.parse({ gemini: route }), { gemini: route });
  assert.deepEqual(parseSpawnRelayReply(JSON.stringify(reply)), reply);
  assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(confirmation)), confirmation);
  for (const invalidRoute of [{ ...route, revision: "expired" }, { ...route, label: "Own login" }, { ...route, native: "gemini" }]) {
    const invalid = { ...offer, route: invalidRoute };
    assert.throws(() => parseSpawnRelayReply(JSON.stringify({ ...reply, offer: invalid })));
    assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...confirmation, placement: { ...placement, confirmation: invalid } })));
  }
});
void test("spawn relay rejects missing, empty, malformed, oversized and privileged fields", () => {
  for (const invalid of [null, {}, { ...request, firstPrompt: " " }, { ...request, kind: "muse" }, { ...request, kind: "muse", profile: {} }, { ...request, kind: "gemini" }, { ...request, kind: "gemini", profile: {} }, { ...request, parentNodeId: "spoof" }, { ...request, resumeSessionId: "past" }, { ...request, ownerId: "spoof" }]) assert.throws(() => parseSpawnRelayRequest(JSON.stringify(invalid)));
  for (const firstPrompt of [undefined, "a".repeat(64 * 1024), "😀".repeat(16 * 1024)]) assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...request, firstPrompt })));
  assert.throws(() => parseSpawnRelayRequest("{"));
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...request, firstPrompt: "a".repeat(MAX_SPAWN_RELAY_BYTES) })), /spawn-relay-too-large/);
});
void test("a start keeps its pane on both hops, and an unusable pane is dropped without refusing it", () => {
  const { relay, ...payload } = request;
  for (const [parse, message] of [[parseSpawnRelayRequest, { ...payload, relay }],
    [parseConnectorAgentSpawn, { ...payload, type: "connector.agent.spawn", requestId: "request" }]] as const) {
    assert.equal(parse(JSON.stringify({ ...message, senderPane: "w1:p1" })).senderPane, "w1:p1");
    for (const senderPane of ["", 7, null, "p".repeat(1025)]) {
      assert.equal(parse(JSON.stringify({ ...message, senderPane })).senderPane, undefined);
    }
  }
});
void test("ordinary relay requests and frames enforce the lane ticket key", () => {
  const { relay, ...payload } = request;
  const frame = { ...payload, type: "connector.agent.spawn", requestId: "request" };
  for (const [parse, message] of [[parseSpawnRelayRequest, { ...payload, relay }], [parseConnectorAgentSpawn, frame]] as const) {
    const parsed = parse(JSON.stringify({ ...message, ticket: "CAI-6024" }));
    assert.ok(parsed.startOnly !== true);
    assert.equal(parsed.ticket, "CAI-6024");
    for (const ticket of ["cai-6024", "CAI-" + "1".repeat(29)]) {
      assert.throws(() => parse(JSON.stringify({ ...message, ticket })), /spawn-relay-invalid-fields/u);
    }
  }
});
const identifier = fc.string({ minLength: 1, maxLength: 80 }), connectorSpawnType = "connector.agent.spawn";
void test("startup reason codes survive both codecs and reject private or malformed values", () => {
  const facts = { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", occurrenceId: "new", paneId: "pane" };
  for (const reasonCode of ["claude-auto-default", "folder-trust", "custom-api-key", "hooks-review", "claude-onboarding", "claude-theme-selection", "claude-login", "claude-welcome", "agent-command-not-found", "shell-prompt", "codex-sign-in", "startup-unrecognized", "pane-read-unavailable"]) {
    const reply = { ...facts, reasonCode };
    assert.deepEqual(parseSpawnRelayReply(JSON.stringify(reply)), reply);
    const frame = { type: "connector.agent.spawn.reply", requestId: "request", result: reply };
    assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame);
  }
  assert.ok(SPAWN_PERSON_GATE_REASONS.some(reason => reason === ("claude-auto-default" as string)));
  for (const reasonCode of ["PRIVATE-PANE-TEXT", "", null, {}, 1]) {
    const reply = { ...facts, reasonCode };
    assert.throws(() => parseSpawnRelayReply(JSON.stringify(reply)), /spawn-relay-invalid-fields/u);
    assert.throws(() => parseSidecarFrame(JSON.stringify({ type: "connector.agent.spawn.reply", requestId: "request", result: reply })));
  }
});
const validPayload = fc.record({
  nodeId: identifier, name: identifier, workingDirectory: identifier,
  kind: fc.constantFrom("claude" as const, "codex" as const, "muse" as const, "gemini" as const),
  firstPrompt: fc.string({ minLength: 1, maxLength: 200 }).filter(value => value.trim().length > 0),
  model: identifier, effort: fc.constantFrom("low" as const, "medium" as const, "high" as const, "xhigh" as const, "max" as const, "ultra" as const),
  permissionMode: fc.constantFrom("default" as const, "bypass" as const), parentName: identifier, oneShot: fc.boolean(),
}, { requiredKeys: ["nodeId", "name", "kind", "workingDirectory", "firstPrompt", "oneShot"] })
  .map(({ kind, ...value }) => (
    kind === "muse"
      ? { ...value, kind, profile: null }
      : kind === "gemini"
        ? { ...value, kind, profile: null }
        : { ...value, kind }
  ));
void test("local and uplink codecs preserve whole requests including optional fields", () => {
  fc.assert(fc.property(validPayload, payload => {
    const local = { relay: 1, ...payload };
    assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(local)), local);
    const frame = { type: connectorSpawnType, requestId: "request", ...payload } as const;
    assert.deepEqual(parseConnectorFrame(serializeFrame(frame)), frame);
  }));
});
void test("local and uplink codecs preserve every reply variant and optional facts", () => {
  fc.assert(fc.property(fc.record({ nodeId: identifier, agentId: identifier, occurrenceId: identifier, paneId: identifier, code: identifier, message: identifier }), facts => {
    const { code, message, ...startedFacts } = facts;
    const replies = [
      { relay: 1, outcome: "refused", code }, { relay: 1, outcome: "refused", code, message },
      { relay: 1, outcome: "delivery-unconfirmed" },
      { relay: 1, outcome: "delivery-unconfirmed", nodeId: facts.nodeId },
      { relay: 1, outcome: "delivery-unconfirmed", paneId: facts.paneId },
      { relay: 1, outcome: "delivery-unconfirmed", nodeId: facts.nodeId, paneId: facts.paneId },
    ] as const;
    for (const reply of replies) {
      assert.deepEqual(parseSpawnRelayReply(JSON.stringify(reply)), reply);
      const answer = { type: "connector.agent.spawn.reply", requestId: "request", result: reply } as const;
      assert.deepEqual(parseSidecarFrame(serializeFrame(answer)), answer);
    }
    for (const outcome of ["started", "started-not-delivered", "delivery-unconfirmed"] as const) {
      const reply = { relay: 1 as const, outcome, ...startedFacts };
      assert.deepEqual(parseSpawnRelayReply(JSON.stringify(reply)), reply);
      const answer = { type: "connector.agent.spawn.reply", requestId: "request", result: reply } as const;
      assert.deepEqual(parseSidecarFrame(serializeFrame(answer)), answer);
    }
    assert.throws(() => parseSidecarFrame(JSON.stringify({
      type: "connector.agent.spawn.reply",
      requestId: "request", result: { relay: 1, outcome: "started" } })));
  }));
});
void test("every forbidden caller identity field is rejected locally and on the uplink", () => {
  const forbiddenKeys = ["parentAgentId", "sessionId", "occurrenceId", "takeover", "ownerId", "parentNodeId", "setupCheck"];
  fc.assert(fc.property(validPayload, fc.uuid(), (payload, identityValue) => {
    const local = { relay: 1, ...payload };
    const frame = { type: connectorSpawnType, requestId: "request", ...payload } as const;
    for (const key of forbiddenKeys) {
      const value = key === "takeover" || key === "setupCheck" ? true : identityValue;
      assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...local, [key]: value })), key);
      assert.throws(() => parseConnectorFrame(JSON.stringify({ ...frame, [key]: value })), key);
    }
  }));
});

void test("the relay carries Claude, Codex and Gemini resumes with expected profile rules", () => {
  const { relay, ...payload } = { ...request, resumeSessionId: "11111111-1111-4111-8111-111111111111" };
  for (const [parse, envelope] of [[parseSpawnRelayRequest, { relay }], [parseConnectorFrame, { type: connectorSpawnType, requestId: "resume" }]] as const) {
    for (const kind of ["claude", "codex", "muse", "gemini"] as const) {
      const candidate = { ...payload, ...envelope, kind };
      assert.throws(() => parse(JSON.stringify({ ...candidate, profile: kind === "muse" ? null : {} })));
      if (kind === "gemini") {
        assert.throws(() => parse(JSON.stringify(candidate)));
        assert.deepEqual(parse(JSON.stringify({ ...candidate, profile: null })), { ...candidate, profile: null });
      } else if (kind !== "muse") {
        assert.deepEqual(parse(JSON.stringify(candidate)), candidate);
      }
    }
  }
});

void test("both relay codecs preserve the parent machine only with a named resume parent", () => {
  const { relay, ...payload } = request;
  const resumeSessionId = "11111111-1111-4111-8111-111111111111";
  for (const [parse, envelope] of [[parseSpawnRelayRequest, { relay }], [parseConnectorFrame, { type: connectorSpawnType, requestId: "resume" }]] as const) {
    const named = { ...envelope, ...payload, parentName: "crew-orch", resumeSessionId };
    const qualified = { ...named, parentNode: "third-machine" };
    assert.deepEqual(parse(JSON.stringify(qualified)), qualified);
    assert.deepEqual(parse(JSON.stringify(named)), named);
    assert.throws(() => parse(JSON.stringify({ ...qualified, parentName: undefined })), /spawn-relay-invalid-fields/u);
    assert.throws(() => parse(JSON.stringify({ ...qualified, resumeSessionId: undefined })), /spawn-relay-invalid-fields/u);
    for (const parentNode of ["", " ", null, 42]) {
      assert.throws(() => parse(JSON.stringify({ ...qualified, parentNode })), /spawn-relay-invalid-fields/u);
    }
  }
});

void test("managed spawn round trips and rejects incompatible versions and mixed fields", () => {
  fc.assert(fc.property(fc.uuid(), fc.uuid(), identifier, fc.boolean(), fc.boolean(), fc.constantFrom("claude", "codex", "muse", "gemini"), (startId, revision, nodeId, explicit, resume, kind) => {
    const nativeKind = kind === "muse" || kind === "gemini" ? kind : undefined;
    const offer = { nodeId, startId, kind, route: { label: kind === "muse" ? "Muse gateway" : "Own login", revision: revision.replaceAll("-", "").repeat(2), ...(kind === "gemini" ? { native: kind } : {}) } };
    const placement = { version: "1", startId, confirmation: offer, ...(explicit ? { mode: "explicit", nodeId } : { mode: "automatic" }) };
    const browser = { type: "agent.spawn.managed", requestId: "browser", name: "lane", kind,
      workingDirectory: ".", parentAgentId: null, placement };
    const payload = { name: "lane", kind, workingDirectory: ".", oneShot: false, firstPrompt: "brief", placement,
      ...(nativeKind === "muse" ? { profile: null }
        : nativeKind === "gemini" ? { profile: null, ...(explicit && resume ? { resumeSessionId: startId, resumeOfferProof: offer.route.revision } : {}) }
        : explicit && resume ? { resumeSessionId: startId, resumeOfferProof: offer.route.revision } : {}) };
    const relay = { relay: 1, ...payload };
    const uplink = { type: connectorSpawnType, requestId: "relay", ...payload } as const;
    const reply = { type: "agent.spawn.placement", requestId: "browser", status: "confirm", offer };
    assert.deepEqual(agentSpawnManagedSchema.parse(browser), browser);
    assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(relay)), relay);
    assert.deepEqual(parseConnectorFrame(JSON.stringify(uplink)), uplink);
    assert.deepEqual(agentSpawnPlacementSchema.parse(reply), reply);
    if (nativeKind !== undefined) assert.throws(() => parseConnectorFrame(JSON.stringify({ ...uplink, placement: {
      ...placement, confirmation: { ...offer, route: { label: "model gateway", revision: offer.route.revision } },
    } })));
    assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...relay, nodeId })));
    const unprovedResume = { resumeSessionId: startId, resumeOfferProof: undefined, placement: explicit ? placement : { ...placement, confirmation: undefined } };
    assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...relay, ...unprovedResume })));
    assert.throws(() => parseConnectorFrame(JSON.stringify({ ...uplink, ...unprovedResume })));
    for (const version of ["0", "2", 1, null, undefined]) {
      const incompatible = { ...placement, version };
      assert.throws(() => agentSpawnManagedSchema.parse({ ...browser, placement: incompatible }));
      assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...relay, placement: incompatible })));
      assert.throws(() => parseConnectorFrame(JSON.stringify({ ...uplink, placement: incompatible })));
    }
  }));
});

void test("oneShot is required on the relay and uplink codecs and round-trips as either boolean", () => {
  const managed = { name: "lane", kind: "claude", workingDirectory: ".", firstPrompt: "brief", placement: { version: "1", startId: "00000000-0000-4000-8000-000000000001", mode: "automatic" } } as const;
  const unmanaged = { nodeId: "target", name: "lane", kind: "claude", workingDirectory: "/work", firstPrompt: "brief" } as const;
  for (const payload of [unmanaged, managed]) {
    for (const oneShot of [true, false]) {
      const local = { relay: 1, ...payload, oneShot };
      assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(local)), local);
      const frame = { type: connectorSpawnType, requestId: "request", ...payload, oneShot } as const;
      assert.deepEqual(parseConnectorFrame(serializeFrame(frame)), frame);
    }
    for (const oneShot of [undefined, "true", 1, null]) {
      assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ relay: 1, ...payload, oneShot })), /spawn-relay-invalid-fields/u);
      assert.throws(() => parseConnectorFrame(JSON.stringify({ type: connectorSpawnType, requestId: "request", ...payload, oneShot })));
    }
  }
});
void test("an unconfirmed brief's reason survives both codecs", () => {
  for (const reasonCode of ["brief-in-composer", "start-not-observed"]) {
    const reply = { relay: 1, outcome: "delivery-unconfirmed", nodeId: "target", agentId: "agent", occurrenceId: "new", paneId: "pane", reasonCode };
    assert.deepEqual(parseSpawnRelayReply(JSON.stringify(reply)), reply);
    const frame = { type: "connector.agent.spawn.reply", requestId: "request", result: reply };
    assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame);
  }
  const undelivered = { relay: 1, outcome: "started-not-delivered", nodeId: "target", agentId: "agent", occurrenceId: "new", paneId: "pane", reasonCode: "brief-in-composer" };
  assert.throws(() => parseSpawnRelayReply(JSON.stringify(undelivered)), /spawn-relay-invalid-fields/u);
});

void test("start-only relay frames allow no prompt or other launch options", () => {
  const { firstPrompt, ...ordinary } = request;
  const start = { ...ordinary, startOnly: true, requestId: "caller" };
  const { relay, ...fields } = start;
  void relay;
  const frame = { ...fields, type: "connector.agent.spawn" };
  assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(start)), start);
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
  for (const invalid of [{ firstPrompt }, { model: "custom" }, { oneShot: true }, { kind: "muse" }, { requestId: undefined }]) {
    assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...start, ...invalid })), /spawn-relay-invalid-fields/u);
    assert.throws(() => parseConnectorFrame(JSON.stringify({ ...frame, ...invalid })));
  }
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify(ordinary)), /spawn-relay-invalid-fields/u);
});

void test("start-only replies preserve failure location, dispatch and cleanup separately", () => {
  const result = { relay: 1, outcome: "start-only", ok: false, stage: "startup",
    code: "folder-trust", dispatch: "request=launch", paneId: "pane", occurrenceId: "current", closed: false };
  const reply = { type: "connector.agent.spawn.reply", requestId: "caller", result };
  assert.deepEqual(parseSpawnRelayReply(JSON.stringify(result)), result);
  assert.deepEqual(parseSidecarFrame(JSON.stringify(reply)), reply);
});

void test("only the start-only relay arm carries a canary deadline", () => {
  const { firstPrompt, ...ordinary } = request;
  void firstPrompt;
  const start = { ...ordinary, startOnly: true, requestId: "caller", deadlineAt: 42 };
  const { relay, ...fields } = start;
  void relay;
  const frame = { ...fields, type: "connector.agent.spawn" };
  assert.deepEqual(parseSpawnRelayRequest(JSON.stringify(start)), start);
  assert.deepEqual(parseConnectorFrame(JSON.stringify(frame)), frame);
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...request, deadlineAt: 42 })));
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...start, deadlineAt: -1 })));
});

void test("a relayed start cannot name a paid key, on either of its paths", () => {
  parseSpawnRelayRequest(JSON.stringify(request));
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...request, paidKey: "work" })));
  // Serializing drops the undefined machine: a managed start names none.
  const managed = { ...request, nodeId: undefined, placement: { version: "1", mode: "automatic", startId: "11111111-1111-4111-8111-111111111111" } };
  parseSpawnRelayRequest(JSON.stringify(managed));
  assert.throws(() => parseSpawnRelayRequest(JSON.stringify({ ...managed, paidKey: "work" })));
});
