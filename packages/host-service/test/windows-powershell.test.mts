import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runScript } from "../src/windows-powershell.ts";

void test("a script runs from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  const empty = await mkdtemp(join(tmpdir(), "cairn-empty-path-"));
  const path = process.env.Path ?? process.env.PATH;
  context.after(async () => {
    process.env.Path = path;
    await rm(empty, { recursive: true, force: true });
  });
  process.env.Path = empty;
  const outcome = await runScript(undefined, "empty-path-probe", "Emit @{ status = 'read' }", undefined, [], undefined, true);
  assert.deepEqual("failure" in outcome ? outcome.failure : outcome.answer, { status: "read" });
});
