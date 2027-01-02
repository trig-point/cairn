import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HOST_STATE, VERIFICATION_PACKETS_SUFFIX } from "@cairn/contract/host-state-list";
import {
  digestRef, mintVerificationPacket, REAL_RUN_COMMAND_NOT_PROVEN, REAL_RUN_EXCEPTION_REASON,
  type VerificationPayload,
} from "@cairn/readiness";
import { VerificationPacketsStore } from "../src/verification-packets-store.ts";

const REPLACE_ROWID = `INSERT OR REPLACE INTO verification_packets
  (rowid, packet_digest, step_kind, step_key, repository, pull_number, head_sha, base_tip,
   provenance_tier, payload_digest, statement_wire_bytes, canonical_payload_bytes, minted_at, recorded_at)
  SELECT rowid, 'different', step_kind, step_key, repository, pull_number, head_sha, base_tip,
   provenance_tier, payload_digest, statement_wire_bytes, canonical_payload_bytes, minted_at, recorded_at
  FROM verification_packets`;
const first = "2026-01-01T00:00:00.000Z";
const identities = { producerKind: "host", producerId: "readiness", invocationId: "run-1" };
const payload = {
  payloadType: "cairn.readiness.verification-payload/v1", stepKind: "test_step", stepKey: "default",
  claim: "Tests passed", outcome: "pass", inconclusiveReasons: [],
  subject: { repository: "example/repo", pullNumber: 12, headSha: "head", baseTip: "base" },
  ruleVersion: 1, harnessDigest: digestRef(Buffer.from("harness")),
  scope: { tools: [], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: [] },
  replay: { kind: "host-lookup", target: "test-run", id: "run-1" }, evidenceDigests: [],
} as const satisfies VerificationPayload;

function fixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-verification-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = join(directory, "fleet");
  return { state, path: state + VERIFICATION_PACKETS_SUFFIX };
}

void test("returns the original packet on retry and preserves it across reopen", context => {
  const { state, path } = fixture(context);
  let clock = first;
  const store = new VerificationPacketsStore(state, () => clock);
  try {
    assert.deepEqual(HOST_STATE.find(entry => entry.name === "verification-packets"),
      { name: "verification-packets", root: "fleet", path: ".verification-packets.sqlite", kind: "sqlite", after: "kept" });
    const before = store.append(payload, identities, clock);
    assert.ok(before.accepted);
    clock = "2026-01-02T00:00:00.000Z";
    assert.deepEqual(store.append(payload, identities, clock), before);
    assert.deepEqual(store.readForSubject(payload.subject), [before]);
    const database = new DatabaseSync(path);
    try {
      assert.equal(database.prepare("SELECT provenance_tier FROM verification_packets").get()?.provenance_tier, "host-observed");
      assert.throws(() => database.exec("UPDATE verification_packets SET provenance_tier = 'forge-attested'"), /append-only/u);
      assert.throws(() => database.exec("DELETE FROM verification_packets"), /append-only/u);
      database.exec("PRAGMA recursive_triggers = OFF");
      assert.throws(() => database.exec("INSERT OR REPLACE INTO verification_packets SELECT * FROM verification_packets"), /append-only/u);
      assert.throws(() => database.exec(REPLACE_ROWID), /append-only/u);
    } finally { database.close(); }
  } finally { store.close(); }
  const reopened = new VerificationPacketsStore(state, () => clock);
  try { assert.equal(reopened.readForSubject(payload.subject)[0]?.accepted, true); }
  finally { reopened.close(); }
});

void test("fails closed on missing guards, corrupt files and missing packets", context => {
  const { state, path } = fixture(context);
  const store = new VerificationPacketsStore(state, () => first);
  const database = new DatabaseSync(path);
  try {
    const [missing] = store.readForSubject(payload.subject, [payload.harnessDigest]);
    assert.equal(missing?.accepted === false && missing.nonEvidence.state, "missing");
    database.exec("DROP TRIGGER verification_packets_no_insert");
    const [broken] = store.readForSubject(payload.subject);
    assert.equal(broken?.accepted === false && broken.nonEvidence.failureClass, "storage-unreadable");
    assert.throws(() => new VerificationPacketsStore(state), /append-only triggers changed/u);
  } finally { database.close(); store.close(); }
  writeFileSync(path, "not a SQLite database");
  assert.throws(() => new VerificationPacketsStore(state), /not a database/u);
});

void test("rechecks payload bytes and rejects an intact packet from another head", context => {
  const { state, path } = fixture(context);
  const store = new VerificationPacketsStore(state, () => first);
  const database = new DatabaseSync(path);
  try {
    const firstPacket = mintVerificationPacket(payload, { identities, mintedAt: first, observedAt: first });
    const other = mintVerificationPacket({ ...payload, subject: { ...payload.subject, headSha: "other-head" } },
      { identities, mintedAt: first, observedAt: first });
    const bytes = Buffer.from(firstPacket.payloadBytes);
    const claim = bytes.indexOf("Tests passed");
    assert.ok(claim >= 0);
    bytes[claim] = "B".charCodeAt(0);
    const insert = database.prepare("INSERT INTO verification_packets VALUES (?, ?, ?, ?, ?, ?, ?, 'host-observed', ?, ?, ?, ?, ?)");
    for (const [packet, storedBytes] of [[firstPacket, bytes], [other, other.payloadBytes]] as const) {
      insert.run(packet.packetDigest, payload.stepKind, payload.stepKey, payload.subject.repository, payload.subject.pullNumber,
        payload.subject.headSha, payload.subject.baseTip, packet.payloadDigest, packet.wireBytes, storedBytes, first, first);
    }
    const rejected = store.readForSubject(payload.subject, [firstPacket.packetDigest, other.packetDigest]);
    assert.deepEqual(rejected.map(row => row.accepted ? "accepted" : row.nonEvidence.failureClass), ["payload-digest-mismatch", "field-type"]);
  } finally { database.close(); store.close(); }
});

void test("requires the same validated identities on acknowledgement retry", context => {
  const store = new VerificationPacketsStore(fixture(context).state, () => first);
  try {
    const ack = { ...payload, stepKind: "operator_acknowledgement" } as const;
    const operator = { ...identities, operatorId: "operator-one" };
    const original = store.append(ack, operator, first);
    assert.ok(original.accepted);
    assert.throws(() => store.append(ack, identities, first), /requires a non-empty operatorId/u);
    assert.equal(store.append(ack, { ...operator, operatorId: "operator-two" }, first).accepted, false);
    assert.deepEqual(store.append(ack, operator, first), original);
  } finally { store.close(); }
});

void test("selects the refreshed packet and retains stale evidence by digest", context => {
  let clock = first;
  const store = new VerificationPacketsStore(fixture(context).state, () => clock);
  try {
    const original = store.append(payload, identities, first);
    assert.ok(original.accepted);
    clock = "2026-01-09T00:00:00.000Z";
    assert.equal(store.append(payload, identities, first).accepted, false);
    const fresh = store.append(payload, { ...identities, invocationId: "run-2" }, clock);
    assert.ok(fresh.accepted);
    assert.equal(fresh.payloadDigest, original.payloadDigest);
    assert.notEqual(fresh.packetDigest, original.packetDigest);
    assert.deepEqual(store.readForSubject(payload.subject), [fresh]);
    const [stale, current] = store.readForSubject(payload.subject, [original.packetDigest, fresh.packetDigest]);
    assert.equal(stale?.accepted === false && stale.nonEvidence.state, "stale");
    assert.deepEqual(current, fresh);
    const changed = store.append({ ...payload, outcome: "fail" }, identities, clock);
    assert.ok(changed.accepted);
    assert.deepEqual(store.readForSubject(payload.subject), [changed]);
    const later = "2026-01-09T00:00:01.000Z";
    clock = later;
    const failure = store.append({ ...payload, outcome: "fail" }, { ...identities, invocationId: "later-failure" }, later);
    assert.deepEqual(store.append(payload, identities, "2026-01-09T00:00:00.000Z", true), failure);
    assert.deepEqual(store.readForSubject(payload.subject), [failure]);
    const passedAgain = store.append(payload, { ...identities, invocationId: "run-3" }, clock);
    assert.ok(passedAgain.accepted);
    assert.notEqual(passedAgain.packetDigest, fresh.packetDigest);
    assert.deepEqual(store.readForSubject(payload.subject), [passedAgain]);
    const rerun = store.append(payload, { ...identities, invocationId: "run-4" }, clock);
    assert.ok(rerun.accepted && rerun.packetDigest !== passedAgain.packetDigest);
    assert.deepEqual(store.readForSubject(payload.subject), [rerun]);
    assert.deepEqual(store.readForSubject(payload.subject, [passedAgain.packetDigest]), [passedAgain]);
    clock = "2026-01-17T00:00:00.000Z";
    const renewed = store.append(payload, { ...identities, invocationId: "run-4" }, clock, true);
    assert.ok(renewed.accepted && renewed.packetDigest !== rerun.packetDigest);
    assert.deepEqual(store.append(payload, { ...identities, invocationId: "run-4" }, clock, true), renewed);
  } finally { store.close(); }
});

function realRunPayload(
  stepKey: string,
  repository: string,
  headSha: string,
  source: NonNullable<Extract<VerificationPayload["hostFacts"], { kind: "real_run" }>["source"]>,
  outcome: VerificationPayload["outcome"] = source.kind === "exception" ? "inconclusive" : "pass",
  pullNumber = 12,
): VerificationPayload {
  return {
    payloadType: "cairn.readiness.verification-payload/v1", stepKind: "real_run", stepKey,
    claim: `Real run for ${stepKey}`, outcome,
    inconclusiveReasons: source.kind === "exception" ? [REAL_RUN_EXCEPTION_REASON] : [],
    subject: { repository, pullNumber, headSha, baseTip: "base" },
    ruleVersion: 1, harnessDigest: payload.harnessDigest,
    scope: { tools: [], excludedChecks: [], excludedPaths: [], assumptions: [],
      notProven: source.kind === "command" ? [REAL_RUN_COMMAND_NOT_PROVEN] : [] },
    replay: source.kind === "command"
      ? { kind: "command", argv: source.argv, cwd: ".", envKeys: [] }
      : { kind: "host-lookup", target: "real-run", id: `${stepKey}-${headSha}` },
    evidenceDigests: [], hostFacts: { kind: "real_run", source },
  };
}

void test("reads the newest real_run per stepKey across heads and renamed repositories including failures", context => {
  const { state } = fixture(context);
  let clock = first;
  const store = new VerificationPacketsStore(state, () => clock);
  try {
    const githubPass = realRunPayload("way-back", "org/old", "head-1", {
      kind: "github", workflowRepository: "org/ops", workflowFile: ".github/workflows/way-back.yml",
      runId: 100, attempt: 1, job: "way-back", step: "Run", testedCommit: "head-1", changesWorkflow: false,
    });
    const commandPass = realRunPayload("cli-smoke", "org/old", "head-1", {
      kind: "command", machine: "m1", argv: ["node", "MODE=live"], expectedText: "OK=1",
      exitCode: 0, outputTail: "OK=1", system: "darwin", homeSet: true, ghSignedIn: false,
    });
    const exceptionRun = realRunPayload("release-gate", "org/old", "head-1", {
      kind: "exception", who: "mike", role: "operator", reason: "emergency",
    });
    assert.ok(store.append(githubPass, identities, clock).accepted);
    assert.ok(store.append(commandPass, identities, clock).accepted);
    assert.ok(store.append(exceptionRun, identities, clock).accepted);
    assert.ok(store.append(payload, identities, clock).accepted);
    assert.ok(store.append(realRunPayload("way-back", "org/old", "head-1", {
      kind: "exception", who: "mike", role: "operator", reason: "other pr",
    }, "inconclusive", 99), identities, clock).accepted);
    clock = "2026-01-02T00:00:00.000Z";
    const githubPassLater = realRunPayload("way-back", "org/new", "head-2", {
      kind: "github", workflowRepository: "org/ops", workflowFile: ".github/workflows/way-back.yml",
      runId: 101, attempt: 1, job: "way-back", step: "Run", testedCommit: "head-2", changesWorkflow: false,
    }, "pass");
    const githubFail = realRunPayload("way-back", "org/new", "head-3", {
      kind: "github", workflowRepository: "org/ops", workflowFile: ".github/workflows/way-back.yml",
      runId: 102, attempt: 1, job: "way-back", step: "Run", testedCommit: "head-3", changesWorkflow: false,
    }, "fail");
    assert.ok(store.append(githubPassLater, identities, clock).accepted);
    assert.ok(store.append(githubFail, identities, clock).accepted);
  } finally { store.close(); }
  const reopened = new VerificationPacketsStore(state, () => clock);
  try {
    const found = reopened.readRealRuns(12, ["Org/Old", "Org/New"]);
    assert.deepEqual(found.map(entry => entry.accepted ? [entry.payload.stepKey, entry.payload.outcome, entry.payload.subject.repository, entry.headSha] : entry.nonEvidence.state), [
      ["cli-smoke", "pass", "org/old", "head-1"],
      ["release-gate", "inconclusive", "org/old", "head-1"],
      ["way-back", "fail", "org/new", "head-3"],
    ]);
    clock = "2026-02-02T00:00:00.000Z";
    assert.deepEqual(reopened.readRealRuns(12, ["org/old", "org/new"]).map(entry => entry.accepted ? "accepted" : entry.nonEvidence.state),
      ["stale", "stale", "stale"]);
  } finally { reopened.close(); }
});

void test("rejects real_run rows whose subject columns disagree with their payload and fails closed when unreadable", context => {
  const { state, path } = fixture(context);
  const store = new VerificationPacketsStore(state, () => first);
  const database = new DatabaseSync(path);
  try {
    const insert = database.prepare("INSERT INTO verification_packets VALUES (?, ?, ?, ?, ?, ?, ?, 'host-observed', ?, ?, ?, ?, ?)");
    const cases: readonly [string, string, number, string, string][] = [
      ["bad-repo-case", "Org/Repo", 12, "head", "base"],
      ["bad-repo", "org/other", 12, "head", "base"],
      ["bad-head", "org/repo", 12, "different-head", "base"],
      ["bad-base", "org/repo", 12, "head", "different-base"],
    ];
    for (const [stepKey, repository, pullNumber, headSha, baseTip] of cases) {
      const signed = mintVerificationPacket(realRunPayload(stepKey, "org/repo", "head", {
        kind: "exception", who: "mike", role: "operator", reason: "tamper test",
      }), { identities, mintedAt: first, observedAt: first });
      insert.run(signed.packetDigest, "real_run", stepKey, repository, pullNumber, headSha, baseTip,
        signed.payloadDigest, signed.wireBytes, signed.payloadBytes, first, first);
    }
    const mismatchedPull = mintVerificationPacket(realRunPayload("bad-pull", "org/repo", "head", {
      kind: "exception", who: "mike", role: "operator", reason: "other pull",
    }, "inconclusive", 99), { identities, mintedAt: first, observedAt: first });
    insert.run(mismatchedPull.packetDigest, "real_run", "bad-pull", "org/repo", 12, "head", "base",
      mismatchedPull.payloadDigest, mismatchedPull.wireBytes, mismatchedPull.payloadBytes, first, first);
    const rejectedRows = store.readRealRuns(12, ["org/repo", "org/other"]);
    assert.deepEqual(rejectedRows.map(entry => entry.accepted ? "accepted" : entry.nonEvidence.failureClass),
      ["field-type", "field-type", "field-type", "field-type", "field-type"]);
    database.exec("DROP TRIGGER verification_packets_no_insert");
    for (const names of [["org/repo"], []] as const) {
      const [broken] = store.readRealRuns(12, names);
      assert.equal(broken?.accepted === false && broken.nonEvidence.failureClass, "storage-unreadable");
    }
  } finally { database.close(); store.close(); }
});
