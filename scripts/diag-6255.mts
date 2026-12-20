#!/usr/bin/env node
// DIAGNOSTIC ONLY (CAI-6255): removed before the fix is final.
// usage: node diag-6255.mts defender | bench <label> | files <packageDir> <test file>...
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function powershell(command: string): string {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

function defender(): void {
  console.log("DIAG defender status:");
  console.log(powershell("Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,OnAccessProtectionEnabled,IoavProtectionEnabled,BehaviorMonitorEnabled,AMRunningMode | Format-List | Out-String"));
  console.log("DIAG defender preference:");
  console.log(powershell("$p = Get-MpPreference; 'DisableRealtimeMonitoring=' + $p.DisableRealtimeMonitoring; 'ExclusionPath=' + ($p.ExclusionPath -join ';'); 'ExclusionProcess=' + ($p.ExclusionProcess -join ';'); 'ExclusionExtension=' + ($p.ExclusionExtension -join ';')"));
  console.log(`DIAG cpus: ${powershell("(Get-CimInstance Win32_Processor | Measure-Object NumberOfLogicalProcessors -Sum).Sum")}`);
  console.log(`DIAG account: ${powershell("[Security.Principal.WindowsIdentity]::GetCurrent().Name")}`);
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function timeSpawns(file: string, args: string[], count = 8): string {
  const durations: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const started = performance.now();
    spawnSync(file, args, { windowsHide: true });
    durations.push(performance.now() - started);
  }
  return `median ${median(durations).toFixed(0)} ms, max ${Math.max(...durations).toFixed(0)} ms`;
}

function bench(label: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-"));
  const target = join(scratch, "probe.txt");
  writeFileSync(target, "probe");
  console.log(`DIAG bench ${label} node -e 0: ${timeSpawns(process.execPath, ["-e", "0"])}`);
  console.log(`DIAG bench ${label} powershell exit: ${timeSpawns("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"])}`);
  console.log(`DIAG bench ${label} icacls: ${timeSpawns("icacls.exe", [target])}`);
}

async function runAlone(packageDirectory: string, file: string): Promise<void> {
  const cwd = resolve(root, packageDirectory);
  const started = performance.now();
  const child = spawn(process.execPath, ["--import", "../../scripts/test-process-guard.mts", "--experimental-test-module-mocks", "--test", "--test-reporter=spec", "--test-concurrency=1", "--test-timeout=150000", file], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout.on("data", (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk: Buffer) => process.stdout.write(chunk));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  console.log(`DIAG alone ${packageDirectory}/${file} exit=${String(code)} ms=${(performance.now() - started).toFixed(0)}`);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "defender") {
  defender();
  bench("idle");
} else if (mode === "bench-after") {
  const seconds = Number(rest[0]) * 1000;
  await new Promise((done) => setTimeout(done, seconds));
  bench(rest[1] ?? "unnamed");
  await new Promise((done) => setTimeout(done, seconds));
  bench(`${rest[1] ?? "unnamed"}-later`);
} else if (mode === "bench") {
  bench(rest[0] ?? "unnamed");
} else if (mode === "files") {
  const [packageDirectory, ...files] = rest;
  for (const file of files) await runAlone(packageDirectory!, file);
} else {
  throw new Error(`unknown diag mode ${String(mode)}`);
}
