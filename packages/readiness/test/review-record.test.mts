import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import fc from "fast-check";
import {
  ingest, mintPacket, parseCleanReviewAttestation, parseReadinessPacket,
  STATEMENT_FIELD_ORDER, type CleanReviewAttestation,
} from "../src/index.ts";

interface ReviewFixture {
  readonly cleanReview: CleanReviewAttestation;
  readonly readinessPacket: { readonly wireBytesBase64: string };
}

const fixtures = new URL("./fixtures/", import.meta.url);
const payloadBytes = readFileSync(new URL("review-envelope-v10.json", fixtures));
const fixture = JSON.parse(readFileSync(new URL("clean-review.json", fixtures), "utf8")) as ReviewFixture;
const { cleanReview, readinessPacket } = fixture;
const context = {
  subject: { repo: "trig-point/cairn", capability: "ship-runner.resolve-findings" },
  harnessDigest: `sha256:${"7".repeat(64)}`,
  now: cleanReview.timestamp,
  payloadBytes,
};
const envelopeHash = "c7583799be528aa87dbdf67c2fcda65f8c9e5a774a14c2c7f1aa9c2fbbda913a";
const packetDigest = "sha256:2ea8c14848e8f9cd8ac9b93b3b28628d261fbdd3949df15c49e7a410d4860b8b";

void test("upstream packet and clean review record bind the exact review head", () => {
  const envelope = JSON.parse(payloadBytes.toString()) as { headSha: string };
  assert.equal(envelope.headSha, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(createHash("sha256").update(payloadBytes).digest("hex"), envelopeHash);
  assert.deepEqual(parseCleanReviewAttestation(cleanReview), {
    ok: true, cleanReview: { envelopeHash, actor: "runner-test", timestamp: "2026-08-28T18:00:00.000Z" },
  });

  const decoded = parseReadinessPacket(readinessPacket);
  assert.ok(decoded.ok);
  const original = ingest(decoded.packet.wireBytes, { ...context, expectedPacketDigest: packetDigest });
  assert.ok(original.accepted);
  assert.equal(original.packet.packetDigest, packetDigest);
  assert.equal(original.packet.statement.payloadDigest, `sha256:${envelopeHash}`);
  assert.equal(original.packet.statement.identities.panelRunId, "cli-panel-567");

  const otherHead = Buffer.from(payloadBytes.toString().replace(envelope.headSha, "a".repeat(40)));
  const changed = ingest(decoded.packet.wireBytes, { ...context, payloadBytes: otherHead });
  assert.equal(changed.accepted ? "accepted" : changed.nonEvidence.failureClass, "payload-digest-mismatch");
});

void test("supported packet and record round trips preserve review evidence", () => {
  const originalBytes = Buffer.from(readinessPacket.wireBytesBase64, "base64");
  const expectedStatement: unknown = JSON.parse(originalBytes.toString());
  const original = ingest(originalBytes, context);
  assert.ok(original.accepted);
  assert.ok(Object.isFrozen(STATEMENT_FIELD_ORDER));
  assert.deepEqual(original.packet.statement, expectedStatement);
  assert.deepEqual(mintPacket(original.packet.statement).wireBytes, Uint8Array.from(originalBytes));
  fc.assert(fc.property(fc.string({ minLength: 1 }), fc.integer({ min: 0, max: 8 }), (name, spaces) => {
    const wireBytes = Buffer.from(`${" ".repeat(spaces)}${originalBytes.toString()}`);
    const input = JSON.stringify({
      cleanReview: { ...cleanReview, actor: ` reviewer ${name} ` },
      readinessPacket: { wireBytesBase64: wireBytes.toString("base64") },
    });
    const decoded = JSON.parse(input) as ReviewFixture;
    assert.deepEqual(parseCleanReviewAttestation(decoded.cleanReview), {
      ok: true, cleanReview: { ...cleanReview, actor: `reviewer ${name}`.trim() },
    });
    const packet = parseReadinessPacket(decoded.readinessPacket);
    assert.ok(packet.ok);
    assert.equal(Buffer.from(packet.packet.wireBytes).toString("base64"), decoded.readinessPacket.wireBytesBase64);
    const result = ingest(packet.packet.wireBytes, context);
    assert.ok(result.accepted);
    assert.deepEqual(result.packet.statement, expectedStatement);
    assert.deepEqual(result.packet.subject, context.subject);
    assert.equal(result.packet.packetDigest, `sha256:${createHash("sha256").update(wireBytes).digest("hex")}`);
  }));
});

void test("review evidence decoding rejects malformed wire fields", () => {
  const missingRecord = parseCleanReviewAttestation({});
  assert.equal(missingRecord.ok ? "accepted" : missingRecord.rejection.kind, "malformed-attestation-field");
  const badBase64 = parseReadinessPacket({ wireBytesBase64: " " + readinessPacket.wireBytesBase64 });
  assert.equal(badBase64.ok ? "accepted" : badBase64.rejection.kind, "invalid-base64");
  const duplicateField = Buffer.from(readinessPacket.wireBytesBase64, "base64").toString()
    .replace("{", '{"evidenceClass":"panel_verdict",');
  const badPacket = ingest(Buffer.from(duplicateField), context);
  assert.equal(badPacket.accepted ? "accepted" : badPacket.nonEvidence.failureClass, "duplicate-json-key");
  const invalidUtf8 = Uint8Array.of(0xff);
  const unreadable = ingest(invalidUtf8, context);
  assert.equal(unreadable.accepted ? "accepted" : unreadable.nonEvidence.failureClass, "unreadable-bytes");
  const wrongDigest = ingest(invalidUtf8, { ...context, expectedPacketDigest: packetDigest });
  assert.equal(wrongDigest.accepted ? "accepted" : wrongDigest.nonEvidence.failureClass, "packet-digest-mismatch");
});
