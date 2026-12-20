import assert from "node:assert/strict";
import test from "node:test";
import { helloBypass } from "./support/bypass-hello-probe.mts";

void test("the hello says whether this machine allows bypass, and an unset config does not", () => {
  assert.equal(helloBypass(true), "allowed");
  assert.equal(helloBypass(false), "not-allowed");
  assert.equal(helloBypass(undefined), "not-allowed");
});
