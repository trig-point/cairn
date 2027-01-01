import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HOST_STATE, VERIFICATION_PACKETS_SUFFIX } from "@cairn/contract/host-state-list";
import { digestRef, mintVerificationPacket, type VerificationPayload } from "@cairn/readiness";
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
