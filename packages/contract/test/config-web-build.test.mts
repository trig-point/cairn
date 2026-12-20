import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import * as config from "../src/config.ts";

void test("the contract resolves an optional absolute web build directory", () => {
  assert.equal(config.resolveWebBuildDirectory(undefined), undefined);
  const directory = join(tmpdir(), "cairn-web");
  assert.equal(config.resolveWebBuildDirectory(directory), directory);
});
