import assert from "node:assert/strict";
import test from "node:test";
import { ownerProof, verifyOwnerProof, type OwnerTranscript } from "../src/windows-atomic-proof.ts";

const sequence = (start: number): Buffer => Buffer.from(Array.from({ length: 32 }, (_, index) => start + index));
const SECRET = sequence(0);
const TRANSCRIPT: OwnerTranscript = {
  protocol: "cairn-atomic-1", runId: "067910a4-0437-43d9-bcce-d3e0ecca4302",
  owner: { pid: 4660, birth: 0x0102030405060708n }, guardian: { pid: 22136, birth: 0x1112131415161718n },
  nativeOrigin: 999_999, serverChallenge: sequence(32), clientChallenge: sequence(64),
};
// openssl dgst -sha256 -hmac over transcripts assembled by hand: length-prefixed fields in the documented order.
const CLIENT_PROOF = "8aad3eba54b9f99c85423354d597635785d8eeb4e7a119e9018d72187dd99464";
const SERVER_PROOF = "c0e00858f4e095ec7b54889c90214a3f2c0aace6d8aa8b653da7301ceca6754c";

void test("both proofs match known answers computed outside this code", () => {
  assert.equal(ownerProof("client", SECRET, TRANSCRIPT).toString("hex"), CLIENT_PROOF);
  assert.equal(ownerProof("server", SECRET, TRANSCRIPT).toString("hex"), SERVER_PROOF);
});

void test("the client's proof is not the server's, and neither verifies as the other", () => {
  const client = ownerProof("client", SECRET, TRANSCRIPT);
  const server = ownerProof("server", SECRET, TRANSCRIPT);
  assert.notDeepEqual(client, server);
  assert.equal(verifyOwnerProof("client", SECRET, TRANSCRIPT, client), true);
  assert.equal(verifyOwnerProof("server", SECRET, TRANSCRIPT, server), true);
  assert.equal(verifyOwnerProof("server", SECRET, TRANSCRIPT, client), false);
  assert.equal(verifyOwnerProof("client", SECRET, TRANSCRIPT, server), false);
});
