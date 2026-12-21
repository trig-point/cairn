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

async function ownerProbe(): Promise<void> {
  const { inspectNativeFile, withNativeFileHelper } = await import("../packages/host-service/src/native-file.ts");
  const { mkdir, writeFile, realpath } = await import("node:fs/promises");
  const { privateTempDirectory } = await import("../test-support/private-directory.mts");
  // Mirrors the CAI-3727 fixture: a private root, then a plain mkdir child and a plain file write.
  const root = await privateTempDirectory(join(tmpdir(), "diag-6255-owner-"));
  const folder = join(root, "corpus-sync");
  await mkdir(folder, { mode: 0o700 });
  const file = join(folder, "transition.json");
  await writeFile(file, "{}", { mode: 0o600 });
  await withNativeFileHelper(async () => {
    for (const [path, kind] of [[root, "directory"], [folder, "directory"], [file, "file"]] as const) {
      const reading = await inspectNativeFile(path, kind);
      console.log(`DIAG owner ${kind}: ${JSON.stringify(reading)} node-realpath=${await realpath(path)}`);
    }
  });
  const { realpathSync } = await import("node:fs");
  console.log(`DIAG short TEMP=${String(process.env.TEMP)} tmpdir=${tmpdir()} realpath=${realpathSync(tmpdir())} native=${realpathSync.native(tmpdir())} HOME=${String(process.env.HOME)} USERPROFILE=${String(process.env.USERPROFILE)}`);
  const { isPrivateNativeReading } = await import("../packages/host-service/src/native-file.ts");
  const spelled = await privateTempDirectory(join(tmpdir(), "diag-6255-short-"));
  await withNativeFileHelper(async () => {
    const reading = await inspectNativeFile(spelled, "directory");
    console.log(`DIAG short private-root path=${spelled} realPath=${reading.kind === "read" ? reading.realPath : reading.kind} owner=${reading.kind === "read" ? reading.owner : ""} isPrivate=${String(isPrivateNativeReading(reading, spelled))} isPrivateNative=${String(isPrivateNativeReading(reading, realpathSync.native(spelled)))}`);
  });
}

async function dumpUninstallLogs(): Promise<void> {
  const { readdir, readFile, stat } = await import("node:fs/promises");
  const names = (await readdir(tmpdir())).filter((name) => name.startsWith("cairn-uninstall-") && name.endsWith(".jsonl"));
  const dated = await Promise.all(names.map(async (name) => ({ name, at: (await stat(join(tmpdir(), name))).mtimeMs })));
  for (const { name } of dated.sort((left, right) => right.at - left.at).slice(0, 8)) {
    const lines = (await readFile(join(tmpdir(), name), "utf8")).split("\n").filter((line) => /revoke|refus|error|unconfirmed|unsafe|owner|private/iu.test(line));
    console.log(`DIAG uninstall-log ${name}:\n${lines.slice(0, 12).map((line) => line.slice(0, 400)).join("\n")}`);
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "defender") {
  defender();
  bench("idle");
  await ownerProbe().catch((error: unknown) => { console.log(`DIAG owner probe failed: ${String(error)}`); });
} else if (mode === "bench-after") {
  const seconds = Number(rest[0]) * 1000;
  await new Promise((done) => setTimeout(done, seconds));
  bench(rest[1] ?? "unnamed");
  await new Promise((done) => setTimeout(done, seconds));
  bench(`${rest[1] ?? "unnamed"}-later`);
} else if (mode === "uninstall-logs") {
  await dumpUninstallLogs();
} else if (mode === "bench") {
  bench(rest[0] ?? "unnamed");
} else if (mode === "files") {
  const [packageDirectory, ...files] = rest;
  for (const file of files) await runAlone(packageDirectory!, file);
} else {
  throw new Error(`unknown diag mode ${String(mode)}`);
}
