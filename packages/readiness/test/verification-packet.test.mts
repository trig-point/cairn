import assert from "node:assert/strict";
import { test } from "node:test";
import {
  digestRef, mintPacket, mintVerificationPacket, verifyVerificationPacket,
  type VerificationPayload,
} from "../src/index.ts";

const january = "2026-01-01T00:00:00.000Z";
const input = { identities: { producerKind: "host", producerId: "readiness", invocationId: "run-1" }, mintedAt: january, observedAt: january };
const payload = {
  payloadType: "cairn.readiness.verification-payload/v1", stepKind: "review_round", stepKey: "default",
  claim: "Review passed", outcome: "pass", inconclusiveReasons: [],
  subject: { repository: "example/repo", pullNumber: 12, headSha: "head", baseTip: "base", targetBranch: "main" },
  ruleVersion: 1, harnessDigest: digestRef(Buffer.from("harness")),
  scope: { tools: [{ name: "git", version: "2" }], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: [] },
  replay: { kind: "command", argv: ["git", "status"], cwd: ".", envKeys: ["PATH"] }, evidenceDigests: [],
} as const satisfies VerificationPayload;
const expected = { subject: payload.subject, now: "2026-01-12T00:00:00.000Z", identities: input.identities };

void test("orders keys at every depth and round-trips a review after eleven days", () => {
  const packet = mintVerificationPacket(payload, input);
  const reordered = { ...payload, scope: { ...payload.scope, tools: [{ version: "2", name: "git" }] } };
  assert.deepEqual(packet.payloadBytes, mintVerificationPacket(reordered, input).payloadBytes);
  assert.match(Buffer.from(packet.payloadBytes).toString(), /"tools":\[\{"name":"git","version":"2"\}\]/u);
  const result = verifyVerificationPacket(packet.wireBytes, packet.payloadBytes, expected);
  assert.ok(result.accepted);
  assert.equal(result.packetDigest, packet.packetDigest);
  assert.deepEqual(result.payload, payload);
});

void test("refuses invalid input and noncanonical wire payloads", () => {
  const minted = mintVerificationPacket(payload, input);
  for (const invalid of [
    { ...payload, unknown: true }, { ...payload, ruleVersion: -0 }, { ...payload, ruleVersion: NaN },
    { ...payload, ruleVersion: Infinity }, { ...payload, ruleVersion: undefined },
    { ...payload, scope: { ...payload.scope, roundsRun: -0 } },
    { ...payload, claim: "é".repeat(33_000) }, { ...payload, evidenceDigests: Array(257).fill({ label: "item", digest: payload.harnessDigest }) },
    { ...payload, replay: { ...payload.replay, cwd: "src/../repo" } },
    { ...payload, replay: { ...payload.replay, cwd: "C:repo" } },
    { ...payload, hostFacts: { kind: "risk_check", risk: "answered", panel: "full" } },
    { ...payload, hostFacts: { kind: "review_round", reviewed: "head", mergeBase: "base", result: "passed", countVersion: 1,
      files: [{ path: "/tmp/review.ts", readers: [] }], runs: [] } },
    { ...payload, hostFacts: { kind: "review_round", reviewed: "head", mergeBase: "base", result: "passed", countVersion: 1,
      files: [], runs: [{ machine: "SECRET=value", runId: "run-1" }] } },
    ...["TEST_MODE=enabled", "--env=TEST_MODE=enabled", "--set=FOO=bar", "--env:TEST_MODE=enabled"].map(flag => ({ ...payload, replay: { ...payload.replay, argv: [flag] } })),
    ...["/tmp/test", "C:repo", "src/../repo", "src/\0repo"].map(path => ({ ...payload, scope: { ...payload.scope, excludedPaths: [path] } })),
  ]) assert.throws(() => mintVerificationPacket(invalid as VerificationPayload, input), TypeError);
  const argv = ["pnpm", "--reporter=dot", "--filter=@cairn/sidecar", "--test-reporter=spec"];
  assert.doesNotThrow(() => mintVerificationPacket({ ...payload, replay: { ...payload.replay, argv } }, input));
  assert.doesNotThrow(() => mintVerificationPacket({ ...payload, scope: { ...payload.scope, excludedPaths: ["src/**"] } }, input));
  const duplicate = Buffer.from(Buffer.from(minted.payloadBytes).toString().replace('"ruleVersion":1', '"ruleVersion":1,"ruleVersion":1'));
  const { wireBytes } = mintPacket({ ...minted.statement, payloadDigest: digestRef(duplicate) });
  assert.equal(verifyVerificationPacket(wireBytes, duplicate, expected).accepted, false);
});

void test("binds the envelope, subject and identities and requires an operator identity", () => {
  const packet = mintVerificationPacket(payload, input);
  for (const overrides of [{ evidenceClass: "test_step" }, { harnessDigest: digestRef(Buffer.from("different harness")) }] as const) {
    const { wireBytes } = mintPacket({ ...packet.statement, ...overrides });
    assert.equal(verifyVerificationPacket(wireBytes, packet.payloadBytes, { ...expected, now: january }).accepted, false);
  }
  for (const overrides of [{ subject: { ...payload.subject, headSha: "different" } }, { identities: { ...input.identities, producerId: "other" } }]) {
    assert.equal(verifyVerificationPacket(packet.wireBytes, packet.payloadBytes, { ...expected, ...overrides }).accepted, false);
  }
  const ack = { ...payload, stepKind: "operator_acknowledgement", acknowledgedEvidenceDigest: packet.packetDigest } as const;
  assert.throws(() => mintVerificationPacket(ack, input), /requires a non-empty operatorId/u);
  const signed = mintVerificationPacket(ack, { ...input, identities: { ...input.identities, operatorId: "operator" } });
  assert.equal(verifyVerificationPacket(signed.wireBytes, signed.payloadBytes, { subject: ack.subject, now: expected.now }).accepted, true);
});
