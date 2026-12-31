import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HOST_STATE, VERIFICATION_PACKETS_SUFFIX } from "@cairn/contract/host-state-list";
import { digestRef, mintVerificationPacket, type VerificationPayload } from "@cairn/readiness";
import { VerificationPacketsStore } from "../src/verification-packets-store.ts";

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
    database.exec("DROP TRIGGER verification_packets_no_delete");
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
