import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harnessVersionIn } from "@cairn/contract/fleet";
import * as scripts from "../dist/windows-powershell.js";
import { withServiceCommandPolicy } from "../src/command-policy.ts";
import { readWindowsBootIdentity, runScript, runToolProcess, windowsUserData } from "../src/windows-powershell.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";

void test("the exact Windows script reads with EOF and is refused under a restricted policy", {
  skip: process.platform !== "win32", timeout: ceiling,
}, async context => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn version runner "));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, "codex.ps1");
  writeFileSync(path, "param($Version)\nif ($Version -ne '--version' -or [Console]::Read() -ne -1) { exit 1 }\n'codex-cli 1.2.3'");
  const options = { cwd, path: process.env.PATH ?? "", signal: context.signal, budgetMs: ceiling };
  assert.equal(typeof scripts.readWindowsCliVersion, "function");
  assert.deepEqual(await scripts.readWindowsCliVersion(path, { ...options, executionPolicy: "RemoteSigned" }, process.env, harnessVersionIn),
    { status: "read", value: { version: "1.2.3" } });
  assert.deepEqual(await scripts.readWindowsCliVersion(path, { ...options, executionPolicy: "Restricted" }, process.env, harnessVersionIn),
    { status: "unknown", reason: "command-failed" });
});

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
