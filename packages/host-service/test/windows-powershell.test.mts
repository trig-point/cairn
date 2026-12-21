import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harnessVersionIn } from "@cairn/contract/fleet";
import * as scripts from "../dist/windows-powershell.js";
import { runScript } from "../src/windows-powershell.ts";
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
