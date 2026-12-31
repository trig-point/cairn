import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { REVIEW_SERVICE_VERSION } from "../src/index.ts";

void test("the service version is semver and the release notes have its heading", () => {
  assert.match(REVIEW_SERVICE_VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
  const notes = readFileSync(new URL("../../../docs/review-service-release-notes.md", import.meta.url), "utf8");
  assert.ok(notes.includes(`## v${REVIEW_SERVICE_VERSION}`), "release notes heading");
});
