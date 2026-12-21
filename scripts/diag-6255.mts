#!/usr/bin/env node
// DIAGNOSTIC ONLY (CAI-6255): removed before the fix is final.
// usage: node diag-6255.mts defender | owner | bench <label> | files <packageDir> <test file>... | probe <packageDir> <test file> [name pattern]
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function powershell(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", env, windowsHide: true });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

// The test process guard points LOCALAPPDATA and PSModuleAnalysisCachePath at a fresh folder; this times PowerShell there.
async function moduleCache(): Promise<void> {
  console.log(`DIAG modules available: ${powershell("(Get-Module -ListAvailable).Count")}; PSModulePath: ${powershell("$env:PSModulePath")}`);
  const fresh = mkdtempSync(join(tmpdir(), "diag-6255-lad-"));
  const isolated = { ...process.env, LOCALAPPDATA: fresh, PSModuleAnalysisCachePath: join(fresh, "ModuleAnalysisCache") };
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-acl-"));
  for (const [label, env] of [["isolated", isolated], ["real", process.env]] as const) {
    for (const round of [1, 2, 3]) await timed(`${label} powershell exit 0 #${String(round)}`, () => powershell("exit 0", env));
    for (const round of [1, 2, 3]) await timed(`${label} powershell Get-Acl #${String(round)}`, () => powershell(`$null = Get-Acl -LiteralPath '${scratch}'`, env));
  }
  const { readdirSync, statSync } = await import("node:fs");
  const cache = join(fresh, "ModuleAnalysisCache");
  console.log(`DIAG isolated cache file: ${(() => { try { return `${String(statSync(cache).size)} bytes`; } catch { return "absent"; } })()}; folder: ${readdirSync(fresh).join(", ")}`);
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

function processTree(rootPid: number): string {
  return powershell(`$all = Get-CimInstance Win32_Process; $ids = @(${rootPid}); $more = $true; while ($more) { $next = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); if ($next.Count -eq 0) { $more = $false } else { $ids += $next } }; $all | Where-Object { $ids -contains $_.ProcessId } | ForEach-Object { '{0} {1} parent={2} {3}' -f $_.ProcessId, $_.Name, $_.ParentProcessId, ([string]$_.CommandLine).Substring(0, [Math]::Min(300, ([string]$_.CommandLine).Length)) }`);
}

// Each Cairn script starts with "# cairn-operation: <name>", so a stuck script.ps1 names the operation a case waits on.
function treeWithOperations(rootPid: number): string {
  const tree = processTree(rootPid);
  const operations = [...tree.matchAll(/-File (\S+script\.ps1)/gu)].map(([, path]) => {
    try { return `  ${path}: ${readFileSync(path!, "utf8").split(/\r?\n/u).slice(0, 3).join(" | ").slice(0, 300)}`; }
    catch (error) { return `  ${path}: unreadable ${String(error).slice(0, 80)}`; }
  });
  return [tree, ...operations].join("\n");
}

function testArguments(file: string, pattern: string | undefined): string[] {
  return ["--import", "../../scripts/test-process-guard.mts", "--experimental-test-module-mocks", "--test", "--test-reporter=spec", "--test-concurrency=1", "--test-timeout=60000",
    ...(pattern ? ["--test-name-pattern", pattern] : []), file];
}

// Elevated run: a hanging case times out at 60 s so later cases still report; the tree shows what it waits on.
async function probeElevated(packageDirectory: string, file: string, pattern: string | undefined): Promise<void> {
  const cwd = resolve(root, packageDirectory);
  const started = performance.now();
  const child = spawn(process.execPath, testArguments(file, pattern), { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  child.stdout.on("data", (chunk: Buffer) => process.stdout.write(chunk));
  child.stderr.on("data", (chunk: Buffer) => process.stdout.write(chunk));
  const watchdogs = [5, 20, 45].map((seconds) => setTimeout(() => { console.log(`DIAG tree at ${String(seconds)}s ${file}:\n${treeWithOperations(child.pid ?? 0)}`); }, seconds * 1_000));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  for (const watchdog of watchdogs) clearTimeout(watchdog);
  console.log(`DIAG elevated ${packageDirectory}/${file} pattern=${String(pattern)} exit=${String(code)} ms=${(performance.now() - started).toFixed(0)}`);
}

// Same run under a Safer basic-user token (Administrators deny-only), the family A control.
async function probeLowToken(packageDirectory: string, file: string, pattern: string | undefined): Promise<void> {
  const cwd = resolve(root, packageDirectory);
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-low-"));
  const out = join(scratch, "out.txt");
  const marker = join(scratch, "done.txt");
  const quoted = (value: string) => `"${value}"`;
  const script = [
    "@echo off", `cd /d ${quoted(cwd)}`,
    `%SystemRoot%\\System32\\whoami.exe /groups | %SystemRoot%\\System32\\findstr.exe /i /c:"S-1-5-32-544" /c:"Mandatory Label" > ${quoted(out)}`,
    `${quoted(process.execPath)} ${quoted(join(root, "scripts", "diag-6255.mts"))} owner >> ${quoted(out)} 2>&1`,
    `${quoted(process.execPath)} ${testArguments(file, pattern).map((part) => part.includes(" ") ? quoted(part) : part).join(" ")} >> ${quoted(out)} 2>&1`,
    `echo DIAG low exit=%ERRORLEVEL% >> ${quoted(out)}`, `echo done > ${quoted(marker)}`,
  ].join("\r\n");
  const cmd = join(scratch, "run.cmd");
  writeFileSync(cmd, script);
  const started = performance.now();
  const launched = spawnSync("runas.exe", ["/trustlevel:0x20000", `cmd /c ${quoted(cmd)}`], { encoding: "utf8", windowsHide: true });
  console.log(`DIAG runas status=${String(launched.status)} ${(launched.stdout ?? "").trim()} ${(launched.stderr ?? "").trim()}`);
  const { existsSync, readFileSync } = await import("node:fs");
  while (!existsSync(marker) && performance.now() - started < 200_000) await new Promise((done) => setTimeout(done, 2_000));
  console.log(`DIAG low-token ${packageDirectory}/${file} pattern=${String(pattern)} finished=${String(existsSync(marker))} ms=${(performance.now() - started).toFixed(0)}\n${existsSync(out) ? readFileSync(out, "utf8") : "no output file"}`);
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

async function timed(label: string, work: () => Promise<unknown> | unknown): Promise<void> {
  const started = performance.now();
  try {
    await work();
    console.log(`DIAG time ${label}: ${(performance.now() - started).toFixed(0)} ms`);
  } catch (error) {
    console.log(`DIAG time ${label}: failed after ${(performance.now() - started).toFixed(0)} ms: ${String(error).slice(0, 200)}`);
  }
}

// Splits the per-case cost of the privacy fixtures into the PowerShell start, each ACL call and the helpers.
async function timing(): Promise<void> {
  const { privateTempDirectory } = await import("../test-support/private-directory.mts");
  const { inspectNativeFile, withNativeFileHelper } = await import("../packages/host-service/src/native-file.ts");
  const { secureWindowsDirectories } = await import("../packages/host-service/src/windows-private-publication.ts");
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-time-"));
  await timed("powershell exit 0", () => powershell("exit 0"));
  await timed("powershell Get-Acl", () => powershell(`$null = Get-Acl -LiteralPath '${scratch}'`));
  await timed("powershell GetCurrent", () => powershell("$null = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value"));
  await timed("powershell NTAccount translate", () => powershell("$null = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544').Translate([Security.Principal.NTAccount])"));
  const measure = [
    `'get-acl=' + (Measure-Command { $null = Get-Acl -LiteralPath '${scratch}' }).TotalMilliseconds`,
    `'set-acl=' + (Measure-Command { $a = Get-Acl -LiteralPath '${scratch}'; Set-Acl -LiteralPath '${scratch}' -AclObject $a }).TotalMilliseconds`,
    "'translate=' + (Measure-Command { $null = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544').Translate([Security.Principal.NTAccount]) }).TotalMilliseconds",
  ].join("; ");
  console.log(`DIAG measure: ${powershell(measure)}`);
  await timed("powershell Get-WinEvent boot event", () => powershell("$null = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; ID=12} -MaxEvents 1"));
  await timed("readWindowsBootIdentity in a fresh process", () => spawnSync(process.execPath, ["--input-type=module", "-e", `import { readWindowsBootIdentity } from ${JSON.stringify(pathToFileURL(join(root, "packages/host-service/src/windows-powershell.ts")).href)}; console.log(readWindowsBootIdentity());`], { encoding: "utf8", windowsHide: true }));
  for (const round of [1, 2, 3]) await timed(`privateTempDirectory ${round}`, () => privateTempDirectory(join(tmpdir(), "diag-6255-ptd-")));
  for (const round of [1, 2]) await timed(`secureWindowsDirectories new ${round}`, () => secureWindowsDirectories([join(scratch, `secured-${round}`)]));
  for (const round of [1, 2]) await timed(`native helper start and one inspect ${round}`, () => withNativeFileHelper(() => inspectNativeFile(scratch, "directory")));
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


// Round eight: which part of the guard's environment makes a fresh PowerShell slow.
async function matrix(): Promise<void> {
  const { readdirSync, statSync, mkdirSync, symlinkSync } = await import("node:fs");
  const inherited = process.env["LOCALAPPDATA"];
  const realLocal = inherited === undefined || inherited === "" ? join((await import("node:os")).homedir(), "AppData", "Local") : inherited;
  console.log(`DIAG8 LOCALAPPDATA inherited: ${inherited ?? "(unset)"}; using ${realLocal}`);
  const realPowerShell = join(realLocal, "Microsoft", "Windows", "PowerShell");
  const realDefault = join(realPowerShell, "ModuleAnalysisCache");
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-acl-"));
  const walk = (folder: string): string => {
    const out: string[] = [];
    const visit = (current: string, prefix: string): void => {
      let names: string[];
      try { names = readdirSync(current); } catch { out.push(`${prefix}(unreadable)`); return; }
      for (const name of names) {
        const full = join(current, name);
        let info: ReturnType<typeof statSync>;
        try { info = statSync(full); } catch (error) { out.push(`${prefix}${name}=(stat failed: ${String(error).slice(0, 80)})`); continue; }
        if (info.isDirectory()) visit(full, `${prefix}${name}\\`); else out.push(`${prefix}${name}=${String(info.size)}`);
      }
    };
    visit(folder, "");
    return out.length === 0 ? "(empty)" : out.join(", ");
  };
  console.log(`DIAG8 real PowerShell folder ${realPowerShell}: ${walk(realPowerShell)}`);
  const guardEnvText = spawnSync(process.execPath, ["--import", pathToFileURL(join(root, "scripts", "test-process-guard.mts")).href, "-e", "process.stdout.write(JSON.stringify(process.env))"], { encoding: "utf8", windowsHide: true }).stdout;
  const guardEnv = JSON.parse(guardEnvText) as NodeJS.ProcessEnv;
  const changed = [...new Set([...Object.keys(guardEnv), ...Object.keys(process.env)])].filter((key) => guardEnv[key] !== process.env[key]);
  for (const key of changed) console.log(`DIAG8 guard changes ${key}: ${String(process.env[key]).slice(0, 200)} -> ${String(guardEnv[key]).slice(0, 200)}`);
  const without = (env: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv => { const copy = { ...env }; delete copy[key]; return copy; };
  const fresh = (): string => mkdtempSync(join(tmpdir(), "diag-6255-lad-"));
  type Cell = { label: string; env: NodeJS.ProcessEnv; list?: string };
  const cells: Array<() => Cell> = [
    () => ({ label: "1 real LAD, cache var unset", env: without(process.env, "PSModuleAnalysisCachePath") }),
    () => ({ label: "2 real LAD, cache var = real default", env: { ...process.env, PSModuleAnalysisCachePath: realDefault } }),
    () => { const folder = fresh(); return { label: "3 real LAD, cache var = fresh path", env: { ...process.env, PSModuleAnalysisCachePath: join(folder, "ModuleAnalysisCache") }, list: folder }; },
    () => { const folder = fresh(); return { label: "4 fresh LAD, cache var unset", env: { ...without(process.env, "PSModuleAnalysisCachePath"), LOCALAPPDATA: folder }, list: folder }; },
    () => { const folder = fresh(); return { label: "5 fresh LAD, cache var = real default", env: { ...process.env, LOCALAPPDATA: folder, PSModuleAnalysisCachePath: realDefault }, list: folder }; },
    () => { const folder = fresh(); return { label: "6 fresh LAD, cache var = fresh path", env: { ...process.env, LOCALAPPDATA: folder, PSModuleAnalysisCachePath: join(folder, "ModuleAnalysisCache") }, list: folder }; },
    () => {
      const folder = fresh();
      mkdirSync(join(folder, "Microsoft", "Windows"), { recursive: true });
      symlinkSync(realPowerShell, join(folder, "Microsoft", "Windows", "PowerShell"), "junction");
      return { label: "7 fresh LAD + junction to real PowerShell folder, cache var unset", env: { ...without(process.env, "PSModuleAnalysisCachePath"), LOCALAPPDATA: folder }, list: folder };
    },
    () => ({ label: "8 guard env as is", env: guardEnv, list: guardEnv["LOCALAPPDATA"] }),
    () => ({ label: "9 guard env, LAD = real, cache var = real default", env: { ...guardEnv, LOCALAPPDATA: realLocal, PSModuleAnalysisCachePath: realDefault } }),
  ];
  for (const make of cells) {
    let cell: Cell;
    try { cell = make(); } catch (error) { console.log(`DIAG8 cell setup failed: ${String(error).slice(0, 200)}`); continue; }
    const starts: Array<[string, string]> = [["exit #1", "exit"], ["Get-Acl #1", `$null = Get-Acl -LiteralPath '${scratch}'`], ["exit #2", "exit"], ["Get-Acl #2", `$null = Get-Acl -LiteralPath '${scratch}'`]];
    for (const [name, command] of starts) {
      await timed(`cell ${cell.label}: ${name}`, () => powershell(command, cell.env));
      if (cell.list !== undefined) console.log(`DIAG8 files after ${name} in ${cell.label}: ${walk(cell.list)}`);
    }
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
} else if (mode === "matrix") {
  await matrix();
} else if (mode === "guard-acl") {
  // Run with --import test-process-guard.mts: times a fresh PowerShell Get-Acl in the guard's own environment.
  console.log(`DIAG guard env LOCALAPPDATA=${String(process.env.LOCALAPPDATA)} PSModuleAnalysisCachePath=${String(process.env.PSModuleAnalysisCachePath)}`);
  const scratch = mkdtempSync(join(tmpdir(), "diag-6255-guard-acl-"));
  for (const round of [1, 2, 3]) await timed(`guard Get-Acl #${String(round)}`, () => powershell(`$null = Get-Acl -LiteralPath '${scratch}'`));
} else if (mode === "module-cache") {
  await moduleCache();
} else if (mode === "timing") {
  await timing();
} else if (mode === "owner") {
  await ownerProbe().catch((error: unknown) => { console.log(`DIAG owner probe failed: ${String(error)}`); });
} else if (mode === "probe1") {
  const [packageDirectory, file, pattern] = rest;
  await probeElevated(packageDirectory!, file!, pattern);
} else if (mode === "probe") {
  const [packageDirectory, file, pattern] = rest;
  await probeElevated(packageDirectory!, file!, pattern);
  await probeLowToken(packageDirectory!, file!, pattern);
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
