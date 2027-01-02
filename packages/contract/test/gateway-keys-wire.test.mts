import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  MODEL_GATEWAY_CONTAINER_NAMES,
  MODEL_GATEWAY_IMAGES,
  UplinkWireError,
  gatewayKeyName,
  isAcceptedGatewayImage,
  findGatewayPin,
  type EarlierGatewayPin,
  managedGatewayKeyOwner,
  parseConnectorFrame,
  parseGatewayCleanupStatus,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "../src/fleet.ts";

import { CLIPROXYAPI_HOST_PORT, DEFAULT_GATEWAY_CLIENT_PORTS } from "../src/install-config.ts";
import { DEFAULT_MODEL_BALANCER_IDS, MODEL_BALANCER_IDS } from "../src/config.ts";

void test("gateway defaults and image tables contain exactly the declared entries", () => {
  assert.deepEqual(MODEL_BALANCER_IDS, ["claude", "codex", "gemini"]);
  assert.deepEqual(DEFAULT_MODEL_BALANCER_IDS, ["claude", "codex"]);
  assert.deepEqual(MODEL_GATEWAY_CONTAINER_NAMES, { claude: "teamclaude", codex: "codex-lb", gemini: "cliproxyapi" });
  const githubRegistry = ["ghcr", "io"].join(".");
  assert.deepEqual(MODEL_GATEWAY_IMAGES, {
    claude: {
      reference: `${githubRegistry}/karpeleslab/teamclaude:1.1.37`,
      repoDigest: `${githubRegistry}/karpeleslab/teamclaude@sha256:af72ebffea5b452614e43a5e09d4c882f3a4669eac7b46e71a4e9bd9a184adf1`,
      earlier: [{ reference: `${githubRegistry}/karpeleslab/teamclaude:1.1.32`, repoDigest: `${githubRegistry}/karpeleslab/teamclaude@sha256:9d25c4a069d5f8828796023949c5782e823dc04b1ebda368067fabab3fc2702b`, keys: true }],
    },
    codex: {
      reference: `${githubRegistry}/soju06/codex-lb:1.25.0-beta.9`,
      repoDigest: `${githubRegistry}/soju06/codex-lb@sha256:093344377e618acab906a36a4ed23d23e4b2f0fd2882e38df545b170d4278832`,
      earlier: [],
    },
    gemini: {
      reference: "eceasy/cli-proxy-api:v8.2.0",
      repoDigest: "eceasy/cli-proxy-api@sha256:00fd104c159bf7b83825dce2256a39121eecc407088df3819a332b92a86562db",
      earlier: [{ reference: "eceasy/cli-proxy-api:v8.1.23", repoDigest: "eceasy/cli-proxy-api@sha256:e62a131cd2921c90d8fee43d75a7100ae3256446fe1ab38b54e0591159fe0cff", keys: true }],
    },
  });
  assert.equal(CLIPROXYAPI_HOST_PORT, 8317);
  assert.deepEqual(DEFAULT_GATEWAY_CLIENT_PORTS, { claude: 13456, codex: 12455, gemini: 18317 });
});

void test("a balancer's image is accepted by its owner's named ID, or by the pin's name together with the pin's digest", () => {
  const repository = [["ghcr", "io"].join("."), "soju06", "codex-lb"].join("/");
  const digest = "@sha256:093344377e618acab906a36a4ed23d23e4b2f0fd2882e38df545b170d4278832";
  const otherDigest = `@sha256:${"0".repeat(64)}`;
  const [tag, pin] = [`${repository}:1.25.0-beta.9`, `${repository}${digest}`];
  const [running, other] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
  const local = "codex-lb:main-5b4b395";
  for (const [label, accepted, reference, imageId, repoDigests, named] of [
    ["the named ID under a local tag", true, local, running, [], running],
    ["the pin's tag", true, tag, running, [pin], undefined],
    ["the pin's repo@digest", true, pin, running, [pin], undefined],
    ["the pin's tag@digest", true, `${tag}${digest}`, running, [`other${otherDigest}`, pin], undefined],
    ["the pin while another image is named", true, tag, running, [pin], other],
    ["a local tag with nothing named", false, local, running, [], undefined],
    ["a local tag while another image is named", false, local, running, [], other],
    ["an ID Docker did not report, with nothing named", false, local, undefined, [], undefined],
    ["the first digits of the named ID", false, local, running.slice(0, 19), [], running],
    ["the pin's tag without its digest", false, tag, running, [], undefined],
    ["the pin's tag on another digest", false, tag, running, [`${repository}${otherDigest}`], undefined],
    ["the pin's digest under another repository", false, tag, running, [`other/codex-lb${digest}`], undefined],
    ["a local tag on the pin's image", false, local, running, [pin], undefined],
    ["the pin's repository with another digest", false, `${repository}${otherDigest}`, running, [pin], undefined],
    ["another tag with the pin's digest", false, `${repository}:1.24.0${digest}`, running, [pin], undefined],
    ["no reported name", false, undefined, running, [pin], undefined],
  ] as const) {
    assert.equal(isAcceptedGatewayImage("codex", { reference, imageId, repoDigests }, named), accepted, label);
  }
  assert.equal(isAcceptedGatewayImage("claude", { reference: tag, imageId: running, repoDigests: [pin] }), false, "another balancer's pin");
});

void test("an earlier pin stays known after it loses key work", (context) => {
  const repository = MODEL_GATEWAY_IMAGES.claude.reference.split(":")[0]!;
  const pin = { reference: `${repository}:1.0.0`, repoDigest: `${repository}@sha256:${"e".repeat(64)}` };
  const list = MODEL_GATEWAY_IMAGES.claude.earlier as EarlierGatewayPin[];
  const shipped = [...list];
  context.after(() => { list.splice(0, list.length, ...shipped); });
  const reported = { reference: pin.reference, imageId: `sha256:${"a".repeat(64)}`, repoDigests: [pin.repoDigest] };
  for (const keys of [true, false]) {
    list.splice(0, list.length, { ...pin, keys });
    assert.equal(isAcceptedGatewayImage("claude", reported), keys, `keys ${String(keys)}`);
    for (const form of [pin.reference, pin.repoDigest]) assert.equal(findGatewayPin("claude", form)?.reference, pin.reference, form);
    assert.equal(findGatewayPin("codex", pin.reference), undefined, "another balancer's pin");
  }
});

const KEY = "fixture-key:0001:placeholder";
const fingerprint = (key: string): string => createHash("sha256").update(key).digest("hex");
const PRINT = fingerprint(KEY);
const OTHER = fingerprint("fixture-key:0002:placeholder");
const hello = {
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "8504e5cf",
  daemonProtocolVersion: 20,
  capabilities: ["gateway.key.store"],
} as const;

function request(action: string, payload: unknown): string {
  return JSON.stringify({ type: "connector.action.request", requestId: "r-1", nodeId: "alpha", budgetMs: 50_000, fence: 0, daemonGeneration: 0, action, payload });
}

function reply(action: string, result: unknown): string {
  return JSON.stringify({ type: "connector.action.reply", requestId: "r-1", action, outcome: "ok", result });
}

void test("cleanup proof keeps explicit balancers, store absence and live rejection across the wire", () => {
  const payload = { admitted: ["gateway"], generation: 41 };
  const parsed = parseSidecarFrame(request("gateway.keys.reconcile", payload));
  assert.ok(parsed.type === "connector.action.request");
  assert.deepEqual(parsed.payload, payload);
  const result = {
    expected: ["claude", "codex"],
    claude: { available: true, keys: [], cleanup: [{ nodeId: "departed", fingerprint: PRINT, storeAbsent: true, liveRejected: true }] },
    codex: { available: false, failure: "container-unreachable", cleanup: [{ nodeId: "departed", fingerprint: PRINT, reason: "unavailable" }] },
  };
  const proof = parseConnectorFrame(reply("gateway.keys.reconcile", result));
  assert.ok(proof.type === "connector.action.reply" && proof.outcome === "ok");
  assert.deepEqual(proof.result, result);
});

void test("a saved status that called an unread key false loads it as not checked", () => {
  const removal = { nodeId: "departed", fingerprint: PRINT, reason: "unavailable" };
  const saved = { version: 1, pid: 42, incarnation: "fixture", gatewayNodeId: "gateway", generation: 41, admitted: ["gateway"],
    result: { expected: ["codex"], codex: { available: false, cleanup: [{ ...removal, storeAbsent: false, liveRejected: false }] } } };
  assert.deepEqual(parseGatewayCleanupStatus(JSON.stringify(saved)).result.codex?.cleanup, [removal]);
});

void test("Gemini cleanup evidence survives the wire and persisted status parsers", () => {
  const result = {
    expected: ["claude", "codex", "gemini"],
    claude: { available: true, keys: [], cleanup: [] },
    codex: { available: true, keys: [], cleanup: [] },
    gemini: { available: true, keys: [], cleanup: [{ nodeId: "departed", fingerprint: PRINT, storeAbsent: true, liveRejected: true }], foreign: [OTHER] },
  };
  const frame = reply("gateway.keys.reconcile", result);
  assert.equal(serializeFrame(parseConnectorFrame(frame)), frame);
  const status = { version: 1, pid: 42, incarnation: "fixture", gatewayNodeId: "gateway", generation: 41, admitted: ["gateway"], result };
  assert.deepEqual(parseGatewayCleanupStatus(JSON.stringify(status)), status);
});

void test("cleanup proof refuses empty expected balancers, missing observations and malformed confirmations", () => {
  for (const result of [
    { expected: [] }, { expected: ["claude", "claude"] }, { expected: ["muse"] }, { expected: ["codex"] },
    { expected: ["gemini"] },
    { expected: ["gemini"], gemini: { available: true, keys: [] } },
    { expected: ["codex"], codex: { available: true, keys: [], cleanup: [{ nodeId: "departed", fingerprint: PRINT, storeAbsent: true }] } },
    { expected: ["codex"], codex: { available: true, keys: [], cleanup: [{ nodeId: "departed", fingerprint: PRINT, storeAbsent: false, liveRejected: true }] } },
  ]) assert.throws(() => parseConnectorFrame(reply("gateway.keys.reconcile", result)), UplinkWireError);
  for (const generation of [-1, 0.5, "41"]) assert.throws(() => parseSidecarFrame(request("gateway.keys.reconcile", { admitted: ["gateway"], generation })), UplinkWireError);
});

void test("the three gateway key requests and their replies round-trip", () => {
  const requests: readonly ConnectorActionRequestFrame[] = [
    JSON.parse(request("gateway.key.issue", { nodeId: "alpha", inUseFingerprint: PRINT, only: "gemini" })) as ConnectorActionRequestFrame,
    JSON.parse(request("gateway.key.issue", { nodeId: "alpha" })) as ConnectorActionRequestFrame,
    JSON.parse(request("gateway.key.issue", { nodeId: "alpha", inUseFingerprint: PRINT })) as ConnectorActionRequestFrame,
    JSON.parse(request("gateway.key.store", { key: KEY })) as ConnectorActionRequestFrame,
    JSON.parse(request("gateway.keys.reconcile", {
      admitted: ["gateway", "alpha"],
    })) as ConnectorActionRequestFrame,
  ];
  for (const frame of requests) assert.deepEqual(parseSidecarFrame(serializeFrame(frame)), frame);
  assert.throws(() => parseSidecarFrame(request("gateway.key.issue", { nodeId: "alpha", only: "codex" })), UplinkWireError);
  const replies: readonly ConnectorActionReplyFrame[] = [
    JSON.parse(reply("gateway.key.issue", { key: KEY })) as ConnectorActionReplyFrame,
    JSON.parse(reply("gateway.key.store", { stored: true, fingerprint: PRINT })) as ConnectorActionReplyFrame,
    JSON.parse(reply("gateway.keys.reconcile", {
      claude: { available: false },
      codex: { available: true, keys: [{ nodeId: "gateway", fingerprint: PRINT, accepted: true }, { nodeId: "alpha", fingerprint: OTHER, accepted: false }] },
    })) as ConnectorActionReplyFrame,
  ];
  for (const frame of replies) assert.deepEqual(parseConnectorFrame(serializeFrame(frame)), frame);
});

void test("a malformed key is refused by the parser without the value in the error", () => {
  for (const bad of ["short", `${KEY} with space`, "x".repeat(2_000)]) {
    assert.throws(() => parseSidecarFrame(request("gateway.key.store", { key: bad })), (error: unknown) =>
      error instanceof UplinkWireError && !error.message.includes(bad));
    assert.throws(() => parseConnectorFrame(reply("gateway.key.issue", { key: bad })), (error: unknown) =>
      error instanceof UplinkWireError && !error.message.includes(bad));
  }
});

void test("a reconcile names each admitted node once; an empty list parses so the connector can refuse it", () => {
  const empty = parseSidecarFrame(request("gateway.keys.reconcile", { admitted: [] }));
  assert.ok(empty.type === "connector.action.request" && empty.action === "gateway.keys.reconcile");
  assert.deepEqual(empty.payload, { admitted: [] });
  for (const admitted of [["alpha", "alpha"], ["../etc"], [7], [{ nodeId: "alpha" }], "alpha"]) {
    assert.throws(() => parseSidecarFrame(request("gateway.keys.reconcile", { admitted })), UplinkWireError, JSON.stringify(admitted));
  }
});

void test("the hello reports the key file by fingerprint, and nothing else", () => {
  const reports = [{ state: "present", fingerprint: PRINT }, { state: "missing" }, { state: "unsafe" }] as const;
  for (const gatewayKey of reports) {
    const parsed = parseConnectorFrame(JSON.stringify({ ...hello, gatewayKey }));
    assert.ok(parsed.type === "connector.hello");
    assert.deepEqual(parsed.gatewayKey, gatewayKey);
  }
  const absent = parseConnectorFrame(JSON.stringify(hello));
  assert.ok(absent.type === "connector.hello" && absent.gatewayKey === undefined);
  // The keys running agents launched with are no longer part of the report: retention comes from the reports' history.
  const older = parseConnectorFrame(JSON.stringify({ ...hello, gatewayKey: { state: "present", fingerprint: PRINT, inUse: [OTHER] } }));
  assert.ok(older.type === "connector.hello");
  assert.deepEqual(older.gatewayKey, { state: "present", fingerprint: PRINT });
  for (const gatewayKey of [KEY, "present", { state: KEY }, { state: "present" }, { state: "present", fingerprint: KEY }, { state: "rejected" }]) {
    assert.throws(() => parseConnectorFrame(JSON.stringify({ ...hello, gatewayKey })), (error: unknown) =>
      error instanceof UplinkWireError && !error.message.includes(KEY));
  }
});

void test("a managed name certifies its own key's fingerprint, and no other name or key belongs to a machine", () => {
  assert.equal(gatewayKeyName("office-mac", PRINT), `cairn-office-mac-${PRINT.slice(0, 12)}`);
  assert.equal(managedGatewayKeyOwner(gatewayKeyName("office-mac", PRINT), PRINT), "office-mac");
  const hexTail = `cairn-mac-0123456789ab-${PRINT.slice(0, 12)}`;
  assert.equal(managedGatewayKeyOwner(hexTail, PRINT), "mac-0123456789ab", "the last 12 hex are the fingerprint");
  assert.equal(managedGatewayKeyOwner(gatewayKeyName("office-mac", PRINT), OTHER), undefined, "a name whose hex is not its key's is not Cairn's");
  for (const other of ["operator-laptop", "cairn-", "cairn-office-mac", "cairn-office-mac-g4", `cairn--placeholder-${PRINT.slice(0, 12)}`,
    `cairn-has space-${PRINT.slice(0, 12)}`, `Cairn-office-mac-${PRINT.slice(0, 12)}`, `cairn-office-mac-${PRINT.slice(0, 12).toUpperCase()}`,
    `cairn-office-mac-${PRINT.slice(0, 11)}`, `cairn-office-mac-${PRINT.slice(0, 13)}`]) {
    assert.equal(managedGatewayKeyOwner(other, PRINT), undefined, other);
  }
  assert.equal(managedGatewayKeyOwner(gatewayKeyName("office-mac", PRINT), "not-a-fingerprint"), undefined);
  assert.throws(() => gatewayKeyName("bad name", PRINT), RangeError);
  assert.throws(() => gatewayKeyName("office-mac", "abc"), RangeError);
});

void test("every pin Cairn shipped is the current one or listed as earlier", () => {
  const registry = ["ghcr", "io"].join(".");
  // Only ever add to this list: a machine can hold a container made from any line of it.
  const shipped = {
    claude: [
      [`${registry}/karpeleslab/teamclaude:1.1.32`, `${registry}/karpeleslab/teamclaude@sha256:9d25c4a069d5f8828796023949c5782e823dc04b1ebda368067fabab3fc2702b`],
      [`${registry}/karpeleslab/teamclaude:1.1.37`, `${registry}/karpeleslab/teamclaude@sha256:af72ebffea5b452614e43a5e09d4c882f3a4669eac7b46e71a4e9bd9a184adf1`],
    ],
    codex: [[`${registry}/soju06/codex-lb:1.25.0-beta.9`, `${registry}/soju06/codex-lb@sha256:093344377e618acab906a36a4ed23d23e4b2f0fd2882e38df545b170d4278832`]],
    gemini: [
      ["eceasy/cli-proxy-api:v8.1.23", "eceasy/cli-proxy-api@sha256:e62a131cd2921c90d8fee43d75a7100ae3256446fe1ab38b54e0591159fe0cff"],
      ["eceasy/cli-proxy-api:v8.2.0", "eceasy/cli-proxy-api@sha256:00fd104c159bf7b83825dce2256a39121eecc407088df3819a332b92a86562db"],
    ],
  };
  for (const kind of MODEL_BALANCER_IDS) {
    const { earlier, ...current } = MODEL_GATEWAY_IMAGES[kind];
    const listed = [current, ...earlier].map(({ reference, repoDigest }) => [reference, repoDigest]);
    assert.deepEqual(listed.sort(), [...shipped[kind]].sort(), kind);
  }
});
