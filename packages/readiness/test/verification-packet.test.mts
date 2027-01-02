import assert from "node:assert/strict";
import { test } from "node:test";
import {
  digestRef, mintPacket, mintVerificationPacket, REAL_RUN_COMMAND_NOT_PROVEN, REAL_RUN_EXCEPTION_REASON,
  verifyVerificationPacket, type VerificationPayload,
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

const realRunSubject = { repository: "example/repo", pullNumber: 12, headSha: "head", baseTip: "base" } as const;
const realRunBase = {
  payloadType: "cairn.readiness.verification-payload/v1", stepKind: "real_run", stepKey: "rule-way-back",
  claim: "Real run observed", outcome: "pass", inconclusiveReasons: [], subject: realRunSubject,
  ruleVersion: 1, harnessDigest: digestRef(Buffer.from("harness")),
  scope: { tools: [], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: [] },
  replay: { kind: "host-lookup", target: "github-actions", id: "run-99" }, evidenceDigests: [],
} as const;

void test("round-trips real_run proofs for github, command and exception within 30 days and lifts NAME=value only on command fields", () => {
  assert.equal(REAL_RUN_COMMAND_NOT_PROVEN, "the host saw only this machine's message");
  assert.equal(REAL_RUN_EXCEPTION_REASON, "real-run-exception");
  const githubProof: VerificationPayload = {
    ...realRunBase, hostFacts: { kind: "real_run", source: {
      kind: "github", workflowRepository: "trig-point/cairn-install-ops", workflowFile: ".github/workflows/way-back.yml",
      runId: 53212764192, attempt: 1, job: "way-back", step: "Run rehearsal", testedCommit: "head", changesWorkflow: false,
    } },
  };
  const commandProof: VerificationPayload = {
    ...realRunBase, stepKey: "rule-cli",
    scope: { ...realRunBase.scope, notProven: [REAL_RUN_COMMAND_NOT_PROVEN] },
    replay: { kind: "command", argv: ["node", "MODE=real", "--flag"], cwd: ".", envKeys: ["PATH"] },
    hostFacts: { kind: "real_run", source: {
      kind: "command", machine: "m1", argv: ["node", "MODE=real"], expectedText: "RESULT=ok",
      exitCode: 0, outputTail: "NODE_ENV=test RESULT=ok", system: "darwin", homeSet: true, ghSignedIn: false,
    } },
  };
  const missingOutputCommand: VerificationPayload = {
    ...commandProof, hostFacts: { kind: "real_run", source: {
      kind: "command", machine: "m1", argv: ["node", "check.mjs"], expectedText: "ok", exitCode: 0,
      outputMissingReason: "empty", system: "darwin", homeSet: false, ghSignedIn: true,
    } },
  };
  const exceptionProof: VerificationPayload = {
    ...realRunBase, stepKey: "rule-exception", outcome: "inconclusive", inconclusiveReasons: [REAL_RUN_EXCEPTION_REASON],
    hostFacts: { kind: "real_run", source: { kind: "exception", who: "mike", role: "operator", reason: "docs only" } },
  };
  for (const proof of [githubProof, commandProof, missingOutputCommand, exceptionProof]) {
    const packet = mintVerificationPacket(proof, input);
    const atLimit = verifyVerificationPacket(packet.wireBytes, packet.payloadBytes, { subject: realRunSubject, now: "2026-01-31T00:00:00.000Z" });
    assert.ok(atLimit.accepted);
    assert.deepEqual(atLimit.payload, proof);
    const expired = verifyVerificationPacket(packet.wireBytes, packet.payloadBytes, { subject: realRunSubject, now: "2026-01-31T00:00:00.001Z" });
    assert.equal(expired.accepted === false && expired.nonEvidence.state, "stale");
  }
  assert.throws(() => mintVerificationPacket(githubProof, { ...input, observedAt: "2026-01-01T00:00:00.001Z" }), /incoherent-timestamps/u);
});

void test("refuses invalid real_run subjects, exception passes, missing command notice, and secrets or leaked assignments", () => {
  const commandSource = {
    kind: "command", machine: "m1", argv: ["node", "check.mjs"], expectedText: "ok",
    exitCode: 0, outputTail: "ok", system: "darwin", homeSet: true, ghSignedIn: false,
  } as const;
  const commandProof: VerificationPayload = {
    ...realRunBase,
    scope: { ...realRunBase.scope, notProven: [REAL_RUN_COMMAND_NOT_PROVEN] },
    replay: { kind: "command", argv: ["node", "check.mjs"], cwd: ".", envKeys: ["PATH"] },
    hostFacts: { kind: "real_run", source: commandSource },
  };
  const githubSource = {
    kind: "github", workflowRepository: "org/repo", workflowFile: ".github/workflows/run.yml",
    runId: 10, attempt: 1, testedCommit: "head", changesWorkflow: false,
  } as const;
  const githubProof: VerificationPayload = { ...realRunBase, hostFacts: { kind: "real_run", source: githubSource } };
  const exceptionSource = { kind: "exception", who: "mike", role: "operator", reason: "emergency" } as const;
  const fakeKey = ["ghp", "A".repeat(36)].join("_");
  for (const invalid of [
    { ...githubProof, subject: { ...realRunSubject, targetBranch: "main" } },
    { ...githubProof, subject: { ...realRunSubject, repository: "Example/Repo" } },
    { ...githubProof, subject: { repository: "example/repo", headSha: "head", baseTip: "base" } },
    { ...realRunBase },
    { ...githubProof, hostFacts: { kind: "real_run", source: { ...githubSource, runId: 0 } } },
    { ...githubProof, hostFacts: { kind: "real_run", source: { ...githubSource, attempt: 0 } } },
    { ...githubProof, hostFacts: { kind: "real_run", source: { ...githubSource, workflowFile: "/abs/run.yml" } } },
    { ...realRunBase, outcome: "pass", inconclusiveReasons: [REAL_RUN_EXCEPTION_REASON], hostFacts: { kind: "real_run", source: exceptionSource } },
    { ...realRunBase, outcome: "fail", inconclusiveReasons: [REAL_RUN_EXCEPTION_REASON], hostFacts: { kind: "real_run", source: exceptionSource } },
    { ...realRunBase, outcome: "inconclusive", inconclusiveReasons: ["evidence-missing"], hostFacts: { kind: "real_run", source: exceptionSource } },
    { ...commandProof, scope: { ...realRunBase.scope, notProven: [] } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, argv: [] } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, expectedText: "" } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { kind: "command", machine: "m1", argv: ["node"], exitCode: 0, outputTail: "ok", system: "darwin", homeSet: true, ghSignedIn: false } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, outputMissingReason: "empty" } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { kind: "command", machine: "m1", argv: ["node"], expectedText: "ok", exitCode: 0, system: "darwin", homeSet: true, ghSignedIn: false } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, outputTail: fakeKey } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, expectedText: fakeKey } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, argv: ["node", fakeKey] } } },
    { ...commandProof, replay: { kind: "command", argv: ["node", fakeKey], cwd: ".", envKeys: [] } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, machine: "HOST=m1" } } },
    { ...commandProof, hostFacts: { kind: "real_run", source: { ...commandSource, system: "OS=mac" } } },
    { ...commandProof, claim: "RUN=1" },
    { ...realRunBase, outcome: "inconclusive", inconclusiveReasons: [REAL_RUN_EXCEPTION_REASON], hostFacts: { kind: "real_run", source: { ...exceptionSource, reason: "WHY=1" } } },
  ]) assert.throws(() => mintVerificationPacket(invalid as VerificationPayload, input), TypeError);
});
