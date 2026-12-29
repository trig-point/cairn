import assert from "node:assert/strict";
import test from "node:test";
import { readProcessEnvironment, splitDarwinProcessEnvironment } from "../src/gemini-launch-env.ts";

void test("the process environment reader accepts a fractional timeout and rejects a sub-millisecond budget",
  { skip: process.platform !== "darwin" && process.platform !== "linux" }, async () => {
    const entries = await readProcessEnvironment(process.pid, 1_999.5);
    assert.ok(entries.some(entry => entry.startsWith("PATH=")));
    assert.equal((await readProcessEnvironment(process.pid, 0.5)).length, 0);
  });

void test("a macOS process PATH keeps directories with spaces", () => {
  assert.deepEqual(splitDarwinProcessEnvironment("codex resume session PATH=/tmp/has spaces/bin:/tmp/bin HOME=/tmp/fixture\n"),
    ["codex resume session", "PATH=/tmp/has spaces/bin:/tmp/bin", "HOME=/tmp/fixture"]);
});
