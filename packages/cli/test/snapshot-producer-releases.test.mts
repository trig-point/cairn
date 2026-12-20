import assert from "node:assert/strict";
import test from "node:test";
import { SNAPSHOT_PRODUCER_MODULES } from "@cairn/contract/install-config";
import { SHIPPED_SNAPSHOT_PRODUCER_DIGESTS } from "../src/snapshot-producer-releases.ts";

void test("the historical producer digests list every module without duplicate or malformed digests", () => {
  assert.deepEqual(Object.keys(SHIPPED_SNAPSHOT_PRODUCER_DIGESTS).sort(), [...SNAPSHOT_PRODUCER_MODULES].sort());
  for (const name of SNAPSHOT_PRODUCER_MODULES) {
    const digests = SHIPPED_SNAPSHOT_PRODUCER_DIGESTS[name];
    assert.ok(digests.length > 0, `${name} has no historical digest`);
    assert.ok(digests.every(digest => /^[0-9a-f]{64}$/u.test(digest)), name);
    assert.equal(new Set(digests).size, digests.length, `${name} lists a digest twice`);
  }
});
