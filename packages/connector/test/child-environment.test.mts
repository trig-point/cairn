import assert from "node:assert/strict";
import test from "node:test";
import { childEnvironment } from "../src/child-environment.ts";

void test("a child's variables drop every Windows spelling of a set or unset name", () => {
  const base = { Gemini_Api_Key: "own", https_proxy: "proxy", Path: "kept" };
  assert.deepEqual(childEnvironment(base, { GEMINI_API_KEY: "placeholder" }, ["HTTPS_PROXY"], "win32"),
    { Path: "kept", GEMINI_API_KEY: "placeholder" });
  // macOS and Linux names differ by case.
  assert.deepEqual(childEnvironment(base, { GEMINI_API_KEY: "placeholder" }, ["HTTPS_PROXY"], "linux"),
    { ...base, GEMINI_API_KEY: "placeholder" });
});
