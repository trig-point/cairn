import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { withServiceCommandPolicy } from "../src/command-policy.ts";
import { readWindowsBootIdentity, runScript, runToolProcess, windowsUserData } from "../src/windows-powershell.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";

void test("a script runs from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const outcome = await runScript(undefined, "empty-path-probe", "Emit @{ status = 'read' }", undefined, [], undefined, true);
  assert.deepEqual("failure" in outcome ? outcome.failure : outcome.answer, { status: "read" });
});

void test("the boot identity is read from the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  assert.match(readWindowsBootIdentity(), /^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u);
});

void test("the credential store protects and unprotects through the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const protectedValue = await windowsUserData("protect", "gateway key");
  assert.notEqual(protectedValue, "gateway key");
  assert.equal(await windowsUserData("unprotect", protectedValue), "gateway key");
});

void test("a service command policy is handed the System32 Windows PowerShell, never the bare name", { skip: process.platform !== "win32" }, async () => {
  const programs: string[] = [];
  const capture = (program: string) => {
    programs.push(program);
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  };
  await withServiceCommandPolicy({ capture, session: () => assert.fail("expected a captured command") }, () => runToolProcess("powershell.exe", ["-NoProfile"]));
  assert.deepEqual(programs, [join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]);
});
