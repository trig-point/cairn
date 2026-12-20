import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";

import { decodeBase64 } from "../src/features/terminal/base64.ts";

function bytesArbitrary(): fc.Arbitrary<Uint8Array> {
  return fc
    .array(fc.integer({ min: 0, max: 255 }), { maxLength: 64 })
    .map((values) => Uint8Array.from(values));
}

void test("property: base64 decoding matches Node Buffer for arbitrary bytes", () => {
  fc.assert(
    fc.property(bytesArbitrary(), (bytes) => {
      const encodedBytes = Buffer.from(bytes).toString("base64");
      assert.deepEqual(decodeBase64(encodedBytes), bytes);
    }),
    { numRuns: 100 },
  );
});
