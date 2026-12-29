import assert from "node:assert/strict";
import test from "node:test";

import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { RELEASE_BUILD_NOT_REPORTED, RELEASE_BUILD_UNKNOWN, RELEASE_BUILD_UNREADABLE } from "@cairn/contract/fleet";

import { versionStamp } from "../src/app/pages/versionStamp.ts";

const sha = "5c040ab496adddb149a7594cf52b5693eb7fd40f";

void test("a bare version gains a v and a 40-character build shortens to 8, keeping the full SHA", () => {
  assert.deepEqual(versionStamp({ status: "ok", version: "0.1.0", build: sha, ready: true }), {
    label: `${PRODUCT_NAME} v0.1.0 (5c040ab4)`,
    build: sha,
  });
});

void test("an already v-prefixed SemVer version keeps a single v", () => {
  assert.equal(versionStamp({ version: "v0.26.0", build: sha })?.label, `${PRODUCT_NAME} v0.26.0 (5c040ab4)`);
});

void test("a missing, empty, non-string or unknown-sentinel build drops the parentheses", () => {
  for (const build of [undefined, "", "   ", 42, null, RELEASE_BUILD_UNKNOWN, RELEASE_BUILD_NOT_REPORTED, RELEASE_BUILD_UNREADABLE]) {
    assert.deepEqual(versionStamp({ version: "0.1.0", build }), { label: `${PRODUCT_NAME} v0.1.0`, build: undefined });
  }
});

void test("a body with no usable version yields no stamp", () => {
  for (const body of [null, undefined, "ok", 7, [], {}, { version: "" }, { version: "  " }, { version: 1 }, { build: sha }]) {
    assert.equal(versionStamp(body), null);
  }
});
