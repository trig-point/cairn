import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readWindowsBootIdentity, runScript, windowsUserData } from "../src/windows-powershell.ts";

async function emptyPath(context: TestContext): Promise<void> {
  const empty = await mkdtemp(join(tmpdir(), "cairn-empty-path-"));
  const path = process.env.Path ?? process.env.PATH;
  context.after(async () => {
    process.env.Path = path;
    await rm(empty, { recursive: true, force: true });
  });
  process.env.Path = empty;
}

void test("a script runs from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await emptyPath(context);
  const outcome = await runScript(undefined, "empty-path-probe", "Emit @{ status = 'read' }", undefined, [], undefined, true);
  assert.deepEqual("failure" in outcome ? outcome.failure : outcome.answer, { status: "read" });
});

void test("the boot identity is read from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await emptyPath(context);
  assert.match(readWindowsBootIdentity(), /^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
});

void test("the credential store protects and unprotects through the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await emptyPath(context);
  const protectedValue = await windowsUserData("protect", "gateway key");
  assert.notEqual(protectedValue, "gateway key");
  assert.equal(await windowsUserData("unprotect", protectedValue), "gateway key");
});
