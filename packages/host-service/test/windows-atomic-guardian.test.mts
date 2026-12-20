import { HOST_SERVICE_TEST_HANG_CEILING_MS as ceiling } from "./support/hang-ceiling.mts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { atomicSupervisorFiles } from "../src/windows-atomic-supervisor.ts";
import { quote } from "../src/windows-powershell.ts";

const scenarios = ["sharing", "malformed", "io", "denied", "dead", "expired"] as const;
type Reading = { mode: string; reads: number; error: number; failure: string | null; gone: boolean };
async function probeReceipts(): Promise<Reading[]> {
  const root = await mkdtemp(join(tmpdir(), "guardian-receipt-"));
  try {
    const source = atomicSupervisorFiles().get("guardian.cs")!;
    const injected = source.replace('System.IO.File.ReadAllText(System.IO.Path.Combine(root, "armed"))', "ReceiptReadFault.Read(System.IO.Path.Combine(root, \"armed\"))")
      .replace("return checked((long)GetTickCount64());", "return checked((long)GetTickCount64()) + ReceiptReadFault.Advance;");
    assert.notEqual(injected, source);
    assert.ok(injected.includes("ReceiptReadFault.Read(") && injected.includes("+ ReceiptReadFault.Advance"));
    await writeFile(join(root, "guardian.cs"), injected +
      await readFile(new URL("./fixtures/guardian-receipt-fault.cs", import.meta.url), "utf8"));
    const script = `$ErrorActionPreference='Stop'
Add-Type -Path ${quote(join(root, "guardian.cs"))} -OutputAssembly ${quote(join(root, "guardian.exe"))} -OutputType ConsoleApplication
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes(${quote(join(root, "guardian.exe"))}))
$answers=@()
foreach($mode in @(${scenarios.map(quote).join(",")})) {
  $directory=[IO.Directory]::CreateDirectory((Join-Path ${quote(root)} $mode)).FullName
  [ReceiptReadFault]::Mode=$mode; [ReceiptReadFault]::Reads=0; [ReceiptReadFault]::Error=0; [ReceiptReadFault]::Advance=0; [ReceiptReadFault]::Guardian=$null
  $started=[CairnAtomicGuardian]::Now; [ReceiptReadFault]::Until=$started+${ceiling}; $guard=$null; $failure=$null; $gone=$false
  try { $guard=[CairnAtomicGuardian]::new($directory,${quote(join(root, "guardian.exe"))},$started,[ReceiptReadFault]::Until,10000) }
  catch { $failure=$_.Exception.GetBaseException().Message }
  finally {
    if($null -ne [ReceiptReadFault]::Guardian) { $process=[ReceiptReadFault]::Guardian; $gone=$process.HasExited; if(-not $gone){$process.Kill()}; $process.WaitForExit(); $process.Dispose() }
    if($null -ne $guard){$guard.Dispose()}
  }
  $answers+=@{mode=$mode;reads=[ReceiptReadFault]::Reads;error=[ReceiptReadFault]::Error;failure=$failure;gone=$gone}
}
ConvertTo-Json -InputObject $answers -Compress`;
    const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", timeout: ceiling, windowsHide: true });
    return JSON.parse(result.stdout) as Reading[];
  } finally { await rm(root, { recursive: true, force: true }); }
}
let readings: Promise<Reading[]> | undefined;
for (const scenario of scenarios) await test(`guardian receipt: ${scenario}`, { timeout: ceiling,
  skip: process.platform === "win32" ? false : "Requires Windows kernel32 and the PowerShell C# compiler" }, async (context) => {
  readings ??= probeReceipts();
  const reading = (await readings).find((entry) => entry.mode === scenario);
  assert.ok(reading);
  context.diagnostic(JSON.stringify(reading));
  if (scenario === "sharing") { assert.equal(reading.gone, false); assert.equal(reading.failure, null); assert.equal(reading.reads, 2); }
  else {
    assert.equal(reading.gone, true);
    const expected = scenario === "malformed" ? "guardian acknowledgement mismatch" : scenario === "io" ? "other read failure" : scenario === "denied" ? "access denied" : "guardian not armed:";
    assert.ok(reading.failure?.startsWith(expected), JSON.stringify(reading));
    assert.equal(reading.reads, 1);
  }
  if (scenario === "sharing" || scenario === "dead" || scenario === "expired") assert.equal(reading.error, -2147024864);
});
