import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { runLaunch } from "./package-task-report.mts";

const shell = process.env.CAIRN_TEST_POWERSHELL ?? (process.platform === "win32" ? "powershell.exe" : "/opt/homebrew/bin/pwsh");

void test("headless runner action rejects an unexpected child executable", {
  skip: process.platform !== "win32" && !existsSync(shell),
}, async () => {
  const source = readFileSync(new URL("./hide-windows-ci-runner.mts", import.meta.url), "utf8");
  const body = source.split("String.raw`")[1]?.split("`}")[0];
  assert.ok(body);
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$expectedCommand = [IO.Path]::Combine([Environment]::SystemDirectory, 'conhost.exe')
function Test-Path { return $true }
function Get-ScheduledTask { return @{ Actions = @(1) } }
function Export-ScheduledTask {
  return "<Task><Principals><Principal><LogonType>InteractiveToken</LogonType></Principal></Principals><Actions><Exec><Command>$expectedCommand</Command><Arguments>--headless &quot;C:\Wrong Child\other.exe&quot; -File C:\runner\run-forever.ps1</Arguments><WorkingDirectory>C:\runner</WorkingDirectory></Exec></Actions></Task>"
}
` + body;
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  const result = await runLaunch({ command: shell, args, shell: false }, () => () => undefined, () => undefined);
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /Unexpected console host arguments/u);
});
