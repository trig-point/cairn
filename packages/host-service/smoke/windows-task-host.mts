#!/usr/bin/env node
// Native Windows smoke of the packaged cairn-task-host.exe: the packed package's own loader supplies the bytes, then the
// binary runs against real launcher scripts. Run: pnpm --filter @cairn/host-service assets:host-smoke
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PE_MACHINE_X64, PE_SUBSYSTEM_WINDOWS_GUI, peHeader } from "../scripts/windows-pe-header.mts";
import { readPackagedHost, verifyHostPackage } from "../scripts/windows-task-host-package-smoke.mts";
import { withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";

if (process.platform !== "win32") throw new Error("The task host smoke needs native Windows");

const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const windowsLimit = 32_766;
const childFlags = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"";

/** A launcher script (with a byte order mark, as the manager writes them) that reports where it ran and exits with a chosen code. */
function launcher(directory: string, name: string, exitCode: number): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  writeFileSync(path, `\uFEFF${[
    "Add-Type -Namespace Probe -Name Console -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern System.IntPtr GetConsoleWindow();'",
    "$report = 'is64=' + [Environment]::Is64BitProcess + ' powershell=' + (Get-Process -Id $PID).Path + ' consoleWindow=' + [Probe.Console]::GetConsoleWindow()",
    "Set-Content -LiteralPath ($PSCommandPath + '.marker') -Value $report -Encoding UTF8",
    `exit ${String(exitCode)}`, "",
  ].join("\r\n")}`);
  return path;
}
const marker = (script: string): string | undefined => existsSync(`${script}.marker`) ? readFileSync(`${script}.marker`, "utf8").replace(/^\uFEFF/u, "").trim() : undefined;
const passed = (name: string): void => console.log(`ok ${name}`);

function runCases(scratch: string, host: string): void {
  const runHost = (arguments_: string[], environment: NodeJS.ProcessEnv = {}) =>
    spawnSync(host, arguments_, { windowsHide: true, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...environment } });
  const header = peHeader(readFileSync(host));
  assert.deepEqual(header, { machine: PE_MACHINE_X64, subsystem: PE_SUBSYSTEM_WINDOWS_GUI });
  passed("the packaged binary is an x64 GUI-subsystem image");

  const zero = launcher(scratch, "zero.ps1", 0);
  const seven = launcher(scratch, "seven.ps1", 7);
  assert.equal(runHost([zero]).status, 0);
  assert.equal(runHost([seven]).status, 7);
  passed("the launcher's exit code 0 and 7 come back unchanged");

  const report = marker(seven);
  assert.ok(report !== undefined, "the launcher did not run");
  assert.match(report, /is64=True/u);
  assert.ok(report.toLowerCase().includes(powershell.toLowerCase()), `PowerShell ran from the system directory: ${report}`);
  assert.match(report, /consoleWindow=0$/u);
  passed("the launcher runs in 64-bit system PowerShell with no console window");

  // A fake powershell.exe first on PATH would run if the host resolved PowerShell through PATH.
  const poison = join(scratch, "poison");
  mkdirSync(poison);
  copyFileSync(join(systemRoot, "System32", "whoami.exe"), join(poison, "powershell.exe"));
  rmSync(`${seven}.marker`);
  const poisoned = `${poison};${process.env.PATH ?? ""}`;
  assert.equal(runHost([seven], { PATH: poisoned, Path: poisoned }).status, 7);
  assert.ok(marker(seven) !== undefined, "the real PowerShell did not run under a poisoned PATH");
  passed("a fake powershell.exe earlier on PATH is ignored");

  const odd = launcher(join(scratch, "odd path \u00e9 \u00fc \u4e2d"), "launcher one.ps1", 9);
  assert.equal(runHost([odd]).status, 9);
  assert.ok(marker(odd) !== undefined);
  passed("a launcher path with spaces and non-ASCII characters runs and returns its code");

  const refused: [string, string[]][] = [
    ["no argument", []], ["two arguments", [zero, zero]], ["an empty argument", [""]], ["a relative path", ["zero.ps1"]],
    ["a rooted path without a drive", ["\\x.ps1"]], ["a drive-relative path", ["C:x.ps1"]], ["a quoted path", [`"${zero}"`]],
    ["an embedded quote", ["C:\\a\"b.ps1"]], ["a .cmd file", [join(scratch, "x.cmd")]], ["a .ps1.txt file", [join(scratch, "x.ps1.txt")]],
    ["a control character", [join(scratch, "x\ny.ps1")]], ["a device path", ["\\\\.\\pipe\\x.ps1"]], ["an extended path", ["\\\\?\\C:\\x.ps1"]],
  ];
  rmSync(`${zero}.marker`, { force: true });
  for (const [name, arguments_] of refused) assert.equal(runHost(arguments_).status, 64, `exit 64 for ${name}`);
  assert.equal(marker(zero), undefined, "a refused argument still started the launcher");
  passed("every malformed argument returns 64 without starting PowerShell");

  const missing = join(scratch, "missing.ps1");
  const direct = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", missing], { windowsHide: true, timeout: 60_000 });
  assert.notEqual(direct.status, 0);
  assert.equal(runHost([missing]).status, direct.status);
  passed("a rooted .ps1 that does not exist returns PowerShell's own code");

  // The host starts, but the PowerShell command line it builds is over the Windows limit, so Process.Start throws.
  const hostLine = host.length + 1 + (host.includes(" ") ? 2 : 0);
  const length = windowsLimit - hostLine - 5;
  const childLine = powershell.length + 3 + childFlags.length + length + 1;
  assert.ok(childLine > windowsLimit, "the host path is too long to build the start-failure case");
  const tooLong = `C:\\${"a".repeat(length - 7)}.ps1`;
  const failed = runHost([tooLong]);
  assert.equal(failed.error, undefined, "the host itself could not be started");
  assert.equal(failed.status, 1);
  passed("a start failure returns 1");
}

// The packaging step runs last so every helper above is initialised before it starts.
await withAtomicPackage(async (fixture) => {
  const bytes = await verifyHostPackage(fixture);
  const packaged: unknown = JSON.parse((await readPackagedHost(fixture)).stdout);
  assert.ok(typeof packaged === "object" && packaged !== null && "bytes" in packaged && typeof packaged.bytes === "string");
  assert.deepEqual(Buffer.from(packaged.bytes, "base64"), bytes);
  const scratch = mkdtempSync(join(tmpdir(), "cairn-task-host-smoke-"));
  // A short host path keeps the host's own command line shorter than the one it builds, which the start-failure case needs.
  const host = join(scratch, "h.exe");
  writeFileSync(host, bytes);
  try {
    runCases(scratch, host);
    console.log("Windows task host package: packaged binary passed the native smoke");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
