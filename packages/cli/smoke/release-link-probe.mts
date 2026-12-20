#!/usr/bin/env node
// Requirement 12 probes for the Windows host release link (CAI-5787, CAI-5960), run by the operator, never by CI or a lane.
// Run it as the account every cairn.* task uses, from Windows PowerShell 5.1, after `pnpm build`:
//   node packages/cli/smoke/release-link-probe.mts --out <receipt.json>
// The operator chooses how to run it under that account (for example a one-shot task they register and remove themselves).
// This script never registers, starts or removes a scheduled task, never touches releases\current, and deletes only the
// scratch folder it creates under %LOCALAPPDATA%\Cairn\tools\releases, whose name never matches a release folder.
// Receipts, one line each: identity, node-real-path, junction-flip, junction-remove, rename-onto-junction, unpacked-acl, launcher-command-line.
// The run exits non-zero when any probe fails; rename-onto-junction is informational (EPERM is expected).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { WINDOWS_ADD_TYPE_PRELUDE, quote, releaseLinkLines, runWindowsServiceTool, type WindowsTaskName } from "@cairn/host-service";
import { flipReleaseLink, readReleaseLink } from "../src/release-link.ts";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const TAR = "C:\\Windows\\System32\\tar.exe";
const MAIN = "main.mjs";
const WAIT = "wait.mjs";

type Receipt = { probe: string; pass: boolean; detail: Record<string, unknown> };
const receipts: Receipt[] = [];
function record(probe: string, pass: boolean, detail: Record<string, unknown>): void {
  receipts.push({ probe, pass, detail });
  process.stdout.write(`RECEIPT ${probe} ${pass ? "pass" : "FAIL"} ${JSON.stringify(detail)}\n`);
}

const samePath = (left: string, right: string) => win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase();
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function run(program: string, argumentList: readonly string[]): Promise<Readonly<{ code: number | null; stdout: string; stderr: string }>> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, argumentList, { windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function powershell(scratch: string, lines: readonly string[]) {
  const path = join(scratch, `probe-${randomBytes(4).toString("hex")}.ps1`);
  writeFileSync(path, `\uFEFF${["[Console]::OutputEncoding = [Text.Encoding]::UTF8", "$ErrorActionPreference = 'Stop'", ...lines].join("\r\n")}`);
  return runWindowsServiceTool(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path]);
}

function resultOf(stdout: string): Record<string, unknown> {
  return JSON.parse(/^RESULT (.+)$/mu.exec(stdout)?.[1] ?? "{}") as Record<string, unknown>;
}

function fakeRelease(scratch: string): string {
  const release = join(scratch, `cairn-${randomBytes(20).toString("hex")}`);
  mkdirSync(join(release, "packages", "probe"), { recursive: true });
  writeFileSync(join(release, MAIN), "console.log(JSON.stringify({ argv: process.argv[1], url: import.meta.url }));\n");
  // Exits when the PowerShell that started it is gone, and after two minutes regardless, so it never holds the scratch folder.
  writeFileSync(join(release, WAIT), [
    "const parent = process.ppid;",
    "setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 500);",
    "setTimeout(() => process.exit(0), 120_000);",
  ].join("\n") + "\n");
  writeFileSync(join(release, "packages", "probe", "kept.txt"), release);
  return release;
}

/** The release still holds every file it was made with, so nothing through the link deleted or moved it. */
function intact(release: string): boolean {
  try { return readFileSync(join(release, "packages", "probe", "kept.txt"), "utf8") === release && lstatSync(join(release, MAIN)).isFile(); }
  catch { return false; }
}

async function identity(scratch: string): Promise<void> {
  const result = await powershell(scratch, [
    "$current = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$parent = (Get-CimInstance Win32_Process -Filter \"ProcessId=$((Get-CimInstance Win32_Process -Filter \"ProcessId=$PID\").ParentProcessId)\").Name",
    "[Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -Compress @{ user = $current.Name; sid = $current.User.Value; powershell = $PSVersionTable.PSVersion.ToString(); parent = $parent; localAppData = $env:LOCALAPPDATA }))",
  ]);
  const detail = resultOf(result.stdout);
  record("identity", result.exitCode === 0 && String(detail.powershell).startsWith("5.1"), { ...detail, node: process.version, exitCode: result.exitCode });
}

async function nodeRealPath(scratch: string, release: string): Promise<void> {
  const link = join(scratch, "current");
  symlinkSync(release, link, "junction");
  try {
    const result = await run(process.execPath, [join(link, MAIN)]);
    const reading = JSON.parse(result.stdout.trim() || "{}") as { argv?: string; url?: string };
    const main = reading.url === undefined ? "" : fileURLToPath(reading.url);
    record("node-real-path", result.code === 0 && samePath(main, realpathSync.native(join(release, MAIN))), { ...reading, expected: join(release, MAIN), stderr: result.stderr.trim() });
  } finally { unlinkSync(link); }
}

async function junctionFlip(scratch: string, first: string, second: string): Promise<void> {
  const link = join(scratch, "current");
  try {
    const created = await flipReleaseLink(scratch, first);
    const switched = await flipReleaseLink(scratch, second);
    const reading = readReleaseLink(scratch);
    const pass = created.previous === undefined && switched.previous !== undefined && samePath(switched.previous, first)
      && reading.kind === "link" && samePath(reading.target, second) && created.warnings.length === 0 && switched.warnings.length === 0 && intact(first) && intact(second);
    record("junction-flip", pass, { reading, warnings: [...created.warnings, ...switched.warnings], firstIntact: intact(first), secondIntact: intact(second) });
  } catch (error) { record("junction-flip", false, { error: message(error) }); }
  try {
    unlinkSync(link);
    record("junction-remove", lstatSync(link, { throwIfNoEntry: false }) === undefined && intact(first) && intact(second), { firstIntact: intact(first), secondIntact: intact(second) });
  } catch (error) { record("junction-remove", false, { error: message(error) }); }
}

/** Records what a rename onto an existing junction does under this account; EPERM is expected. */
function renameOntoJunction(scratch: string, first: string, second: string): void {
  const link = join(scratch, "current"), next = join(scratch, "current.next");
  symlinkSync(first, link, "junction");
  symlinkSync(second, next, "junction");
  let outcome: string;
  try { renameSync(next, link); outcome = "renamed"; }
  catch (error) { outcome = (error as NodeJS.ErrnoException).code ?? message(error); }
  for (const path of [link, next]) if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) unlinkSync(path);
  record("rename-onto-junction", true, { outcome, firstIntact: intact(first), secondIntact: intact(second) });
}

/** The owner and access check agent-config's verifyConnectorPath runs on a release, over a tree unpacked the way the runner does. */
async function unpackedAcl(scratch: string, release: string): Promise<void> {
  const archive = join(scratch, "probe.tar");
  const unpacked = join(scratch, "unpacked");
  mkdirSync(unpacked);
  const packed = await run(TAR, ["-cf", archive, "-C", scratch, win32.basename(release)]);
  const extracted = packed.code === 0 ? await run(TAR, ["-xf", archive, "-C", unpacked]) : packed;
  if (extracted.code !== 0) { record("unpacked-acl", false, { tar: extracted.stderr.trim() }); return; }
  const root = join(unpacked, win32.basename(release));
  const paths = [root, join(root, MAIN), join(root, "packages"), join(root, "packages", "probe"), join(root, "packages", "probe", "kept.txt")];
  const result = await powershell(scratch, [
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')",
    "$failures = @()",
    `foreach ($path in @(${paths.map(quote).join(", ")})) {`,
    "  $acl = Get-Acl -LiteralPath $path",
    "  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { $failures += ('owner ' + $path) }",
    "  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {",
    "    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and ([int]$rule.FileSystemRights -band 0x500D0156)) { $failures += ('access ' + $rule.IdentityReference.Value + ' ' + $path) }",
    "  }",
    "}",
    "[Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -Compress @{ failures = @($failures) }))",
  ]);
  const detail = resultOf(result.stdout);
  record("unpacked-acl", result.exitCode === 0 && Array.isArray(detail.failures) && detail.failures.length === 0, { ...detail, exitCode: result.exitCode, stderr: result.stderr.trim() });
}

/** The rendered link resolution block, then a child started with its arguments, read back from Win32_Process. */
async function launcherCommandLine(scratch: string, release: string): Promise<void> {
  const link = join(scratch, "current");
  symlinkSync(release, link, "junction");
  try {
    const result = await powershell(scratch, [
      WINDOWS_ADD_TYPE_PRELUDE,
      `$programArguments = @(${quote(join(link, WAIT))})`,
      ...releaseLinkLines("cairn.release-link-probe" as WindowsTaskName, link, (text) => `  [Console]::Out.WriteLine(${text})`),
      `$child = Start-Process -FilePath ${quote(process.execPath)} -ArgumentList $childArguments -PassThru -WindowStyle Hidden`,
      "try { $line = (Get-CimInstance Win32_Process -Filter \"ProcessId=$($child.Id)\").CommandLine }",
      "finally { Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue }",
      "[Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -Compress @{ release = $release; commandLine = $line; child = $child.Id }))",
    ]);
    const detail = resultOf(result.stdout);
    if (typeof detail.child === "number") endChild(detail.child);
    const line = typeof detail.commandLine === "string" ? detail.commandLine : "";
    const pass = result.exitCode === 0 && typeof detail.release === "string" && samePath(detail.release, release)
      && line.toLowerCase().includes(join(release, WAIT).toLowerCase()) && !line.toLowerCase().includes(`${link.toLowerCase()}\\`);
    record("launcher-command-line", pass, { ...detail, exitCode: result.exitCode, stderr: result.stderr.trim() });
  } finally { unlinkSync(link); }
}

/** Unlinks every junction the probes may have left, then deletes the scratch folder, which holds only real files by then. */
function removeScratch(scratch: string): void {
  for (const name of ["current", "current.next", "current.aside"]) {
    const path = join(scratch, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) unlinkSync(path);
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}

function endChild(pid: number): void {
  try { process.kill(pid); } catch { /* already gone */ }
}

const PROBES = ["identity", "node-real-path", "junction-flip", "rename-onto-junction", "unpacked-acl", "launcher-command-line"] as const;

function releasesFolder(): string {
  if (process.platform !== "win32") throw new Error("The release link probe runs only on Windows.");
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData === undefined || !win32.isAbsolute(localAppData)) throw new Error("LOCALAPPDATA is not an absolute path.");
  const releases = join(localAppData, "Cairn", "tools", "releases");
  const entry = lstatSync(releases, { throwIfNoEntry: false });
  if (entry === undefined || entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`The releases folder is missing or not a real folder: ${releases}`);
  return releases;
}

/** Runs every probe in order; the receipt is written whatever throws, naming the probes that started and those that never ran. */
async function main(): Promise<number> {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (values.out === undefined) throw new Error("Pass --out <receipt.json>.");
  const started: string[] = [];
  const failures: string[] = [];
  let scratch: string | undefined;
  try {
    scratch = join(releasesFolder(), `.probe-${randomBytes(6).toString("hex")}`);
    mkdirSync(scratch);
    const folder = scratch;
    const first = fakeRelease(folder), second = fakeRelease(folder);
    const probes: Record<(typeof PROBES)[number], () => unknown> = {
      "identity": () => identity(folder), "node-real-path": () => nodeRealPath(folder, first), "junction-flip": () => junctionFlip(folder, first, second),
      "rename-onto-junction": () => renameOntoJunction(folder, first, second), "unpacked-acl": () => unpackedAcl(folder, first), "launcher-command-line": () => launcherCommandLine(folder, second),
    };
    for (const name of PROBES) { started.push(name); await probes[name](); }
  } catch (error) { failures.push(message(error)); }
  finally {
    if (scratch !== undefined) {
      try { removeScratch(scratch); } catch (error) { failures.push(`scratch removal: ${message(error)}`); }
    }
    const removed = scratch === undefined || lstatSync(scratch, { throwIfNoEntry: false }) === undefined;
    if (!removed) failures.push(`scratch folder left at ${scratch}`);
    writeFileSync(values.out, `${JSON.stringify({ at: new Date().toISOString(), scratch: scratch ?? null, started, notRun: PROBES.filter((name) => !started.includes(name)), failures, receipts }, null, 2)}\n`);
  }
  // junction-flip also records junction-remove, so a full run has one receipt more than it has probes.
  return failures.length === 0 && receipts.length === PROBES.length + 1 && receipts.every((receipt) => receipt.pass) ? 0 : 1;
}

process.exitCode = await main().catch((error: unknown) => { process.stderr.write(`release link probe: ${message(error)}\n`); return 2; });
