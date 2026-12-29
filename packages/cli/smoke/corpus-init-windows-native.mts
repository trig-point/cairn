#!/usr/bin/env node
import assert from "node:assert/strict";
import { readWindowsFileDescriptor, withPowerShellScript } from "@cairn/host-service";
import { execFile, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { runWindowsCorpusMove, windowsCorpusMoveScript } from "../src/windows-corpus-files.ts";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SMOKE_HANG_CEILING_MILLISECONDS } from "./install-host-helpers.mts";

const args = process.argv.slice(2);
const argument = (name: string) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const originalRepository = fileURLToPath(new URL("../../../", import.meta.url));
const repository = originalRepository;
let scratch = "";
let scratchParent = "";
let failures = 0;
let bundledHead = "";
const primitiveRows = new Set(["destination-empty", "destination-nonempty", "destination-file", "race-empty", "race-nonempty", "race-file", "bigint-move", "cross-volume"]);
function command(program: string, argumentsList: string[], cwd = repository): string {
  const result = spawnWithoutInput(program, argumentsList, { cwd, env: { ...process.env, CI: "true", TURBO_CONCURRENCY: "2", GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${program} ${argumentsList[0]} exit=${String(result.status)} ${result.stderr}`);
  return result.stdout.trim();
}

function spawnWithoutInput(program: string, argumentsList: string[], options: SpawnSyncOptionsWithStringEncoding) {
  const result = spawnSync(program, argumentsList, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: SMOKE_HANG_CEILING_MILLISECONDS, windowsHide: true });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new Error(`${program} ${argumentsList[0]} timeout signal=${String(result.signal)}`);
  return result;
}

function readablePowerShellError(stderr: string): string {
  if (!stderr.trimStart().startsWith("#< CLIXML")) return stderr.trim();
  const errors = [...stderr.matchAll(/<S S="Error">([^<]*)<\/S>/gu)].map((match) => match[1]!).join("");
  return errors.replace(/_x([0-9a-f]{4})_/giu, (_match, digits: string) => String.fromCharCode(parseInt(digits, 16)))
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&")
    .replace(/\s+/gu, " ").trim() || "no PowerShell error text";
}

function powershell(script: string, input: unknown, cwd = scratch || originalRepository): Promise<string> {
  return new Promise((settle, reject) => {
    const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\n[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n$data=ConvertFrom-Json ([Console]::In.ReadToEnd())\n" + script, "utf16le").toString("base64")], { cwd, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => error === null ? settle(stdout) : reject(new Error(`PowerShell failed: ${readablePowerShellError(stderr)}`)));
    child.stdin?.end(JSON.stringify(input));
  });
}

interface ScratchParentReading { path: string; principals: string[]; foreign: string[]; }

async function requireScratchParent(): Promise<string> {
  const parent = process.env.LOCALAPPDATA;
  if (parent === undefined || parent === "") {
    console.log("SCRATCH_PARENT <missing LOCALAPPDATA> principals=LOCALAPPDATA_UNSET");
    throw new Error("SCRATCH_PARENT_FOREIGN_GRANT <missing LOCALAPPDATA> LOCALAPPDATA_UNSET");
  }
  if (!win32.isAbsolute(parent)) {
    console.log(`SCRATCH_PARENT ${parent} principals=LOCALAPPDATA_NOT_ABSOLUTE`);
    throw new Error(`SCRATCH_PARENT_FOREIGN_GRANT ${parent} LOCALAPPDATA_NOT_ABSOLUTE`);
  }
  const parsed = JSON.parse(await powershell(`$acl=Get-Acl -LiteralPath $data.path
$current=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed=@('S-1-5-18','S-1-5-32-544',$current)
$entries=@(foreach($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
  $flags=[int]$ace.InheritanceFlags
  if(($flags -band 3) -ne 0 -and [int]$ace.FileSystemRights -ne 0){[ordered]@{sid=$ace.IdentityReference.Value;rights=[int]$ace.FileSystemRights;type=$ace.AccessControlType.ToString();inheritance=$flags;inherited=$ace.IsInherited}}
})
$principals=@($entries|ForEach-Object{$_.sid}|Select-Object -Unique)
$foreign=@($principals|Where-Object{$allowed -notcontains $_})
[Console]::WriteLine((ConvertTo-Json @{path=$data.'path';principals=$principals;foreign=$foreign} -Depth 5 -Compress))`, { path: parent }, originalRepository)) as ScratchParentReading;
  assert.ok(parsed.path === parent && Array.isArray(parsed.principals) && Array.isArray(parsed.foreign), `scratch parent response invalid: ${parent}`);
  const principals = parsed.principals.length === 0 ? "<none>" : parsed.principals.join(",");
  console.log(`SCRATCH_PARENT ${parsed.path} principals=${principals}`);
  if (parsed.foreign.length > 0) throw new Error(`SCRATCH_PARENT_FOREIGN_GRANT ${parsed.path} ${parsed.foreign.join(",")}`);
  return parent;
}

async function row(name: string, action: () => Promise<void>): Promise<boolean> {
  console.log(`CODE ${name} head=${bundledHead} path=${primitiveRows.has(name) ? join(originalRepository, "packages/cli/src/windows-corpus-files.ts") : join(repository, "packages/cli/dist")} builtRepository=${repository}`);
  try { await action(); console.log(`PASS ${name}`); return true; }
  catch (error) { failures += 1; console.log(`FAIL ${name} ${error instanceof Error ? error.message : String(error)}`); return false; }
}

function childEnvironment(environment: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  for (const name of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "ProgramData", "ALLUSERSPROFILE", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"]) {
    const key = Object.keys(environment).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (key !== undefined && environment[key] !== undefined) result[name] = environment[key];
  }
  return result;
}

function build(): Promise<void> {
  const pnpm = join(dirname(process.execPath), "pnpm.cmd");
  for (const argumentsList of [["install", "--offline", "--frozen-lockfile"], ["--filter", "@cairn/mcp...", "build"], ["--filter", "@cairn/cli...", "build"]]) {
    const output = spawnWithoutInput(pnpm, argumentsList, { cwd: repository, shell: true, env: { ...process.env, CI: "true", TURBO_CONCURRENCY: "2" }, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    console.log(`BUILD ${argumentsList.join(" ")} exit=${String(output.status)}\n${output.stdout}${output.stderr}`);
    assert.equal(output.status, 0, "native probe build failed");
  }
  return Promise.resolve();
}

function childEvidence(text: string): string {
  return [...text.matchAll(/CORPUS_[A-Z_]+(?::\d+)?|HOME_[A-Z_]+|private ACL owner or DACL refused|private directory has a foreign owner|ENV_(?:BEFORE|AFTER) [^\r\n]+/gu)].map((match) => match[0]).join("; ") || "no recognized child evidence";
}

function childErrorDiagnostic(stderr: string): string {
  const header = stderr.split(/\r?\n/u).map((line) => line.trim()).filter((line) => /^(?:Error|TypeError)(?: \[ERR_[A-Z0-9_]+\])?(?::|$)/u.test(line)).at(-1);
  return `CHILD_ERROR ${header ?? "no Node error header"}`.slice(0, 300);
}

async function parseConfigFile(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { throw new Error(`config JSON unreadable: ${path}`); }
}

const windowsArgument = (value: string): string => '"' + value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, '$1$1') + '"';
async function launch(argumentsList: string[], environment: NodeJS.ProcessEnv, input = ""): Promise<{ code: number; stdout: string; stderr: string }> {
  const script = `$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=$data.program; $start.Arguments=$data.arguments; $start.WorkingDirectory=$data.cwd
$start.UseShellExecute=$false; $start.CreateNoWindow=$true; $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true; $start.RedirectStandardInput=$true
$start.StandardOutputEncoding=[Text.UTF8Encoding]::new($false); $start.StandardErrorEncoding=[Text.UTF8Encoding]::new($false)
$start.EnvironmentVariables.Clear()
foreach($property in $data.environment.PSObject.Properties){ $start.EnvironmentVariables[$property.Name]=[string]$property.Value }
$child=[Diagnostics.Process]::Start($start)
$out=$child.StandardOutput.ReadToEndAsync(); $err=$child.StandardError.ReadToEndAsync()
$child.StandardInput.Write([string]$data.input); $child.StandardInput.Close(); $child.WaitForExit()
[Console]::Out.WriteLine((ConvertTo-Json @{code=$child.ExitCode;stdout=$out.Result;stderr=$err.Result} -Compress))`;
  const answer = await powershell(script, { program: process.execPath, arguments: argumentsList.map(windowsArgument).join(" "), environment, input, cwd: scratch });
  let result: { code: number; stdout: string; stderr: string };
  try { result = JSON.parse(answer) as typeof result; } catch { throw new Error("child response JSON invalid"); }
  const evidence = childEvidence(result.stdout + result.stderr);
  console.log(`CHILD code=${result.code} ${evidence}`);
  if (result.code !== 0 && evidence === "no recognized child evidence") console.log(childErrorDiagnostic(result.stderr));
  return result;
}

async function qualify(): Promise<void> {
  const load = (path: string): Promise<unknown> => import(pathToFileURL(join(repository, path)).href);
  const files = await load("packages/cli/dist/corpus-files.js") as typeof import("../src/corpus-files.ts");
  const windows = await load("packages/cli/dist/windows-corpus-files.js") as typeof import("../src/windows-corpus-files.ts");
  const publication = await load("packages/cli/dist/windows-private-publication.js") as typeof import("../src/windows-private-publication.ts");
  const preflight = await load("packages/cli/dist/corpus-preflight.js") as typeof import("../src/corpus-preflight.ts");
  const acl = await load("packages/cli/dist/backup/key-acl.js") as typeof import("../src/backup/key-acl.ts");
  const { preflightCorpusHome } = await load("packages/contract/dist/corpus-home-policy.js") as typeof import("@cairn/contract/corpus-home-policy");
  await preflightCorpusHome(process.env);
  const { resolveHostInstallPaths } = await load("packages/contract/dist/install-config.js") as typeof import("@cairn/contract/install-config");
  const { resolveConfigFilePath } = await load("packages/contract/dist/config.js") as typeof import("@cairn/contract/config");
  const writer = publication.createWindowsConfigWriteOperations();
  const identity = async (path: string) => { const reading = await lstat(path, { bigint: true }); return `${reading.dev}:${reading.ino}`; };
  const absent = async (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });
  bundledHead = command("git", ["rev-parse", "HEAD"]);
  console.log(`RUNTIME ${JSON.stringify({ commit: command("git", ["rev-parse", "HEAD"]), node: process.version, powershell: await powershell("[Console]::Out.WriteLine($PSVersionTable.PSVersion.ToString())", {}), filesystem: await powershell("[Console]::Out.WriteLine(([IO.DriveInfo]::new([IO.Path]::GetPathRoot($data.path))).DriveFormat)", { path: scratch }), scratch, repository })}`);
  for (const kind of ["empty", "nonempty", "file"]) {
    await row(`destination-${kind}`, async () => {
      const source = join(scratch, `source-${kind}`); const target = join(scratch, `target-${kind}`); await mkdir(source);
      if (kind === "file") await writeFile(target, "foreign"); else { await mkdir(target); if (kind === "nonempty") await writeFile(join(target, "sentinel"), "foreign"); }
      const original = await identity(source); const stranger = await identity(target);
      await assert.rejects(files.exclusiveCorpusMove(source, target), /CORPUS_PATH_EXISTS/u);
      const actual = await withPowerShellScript(windowsCorpusMoveScript(), (argumentList) => runWindowsCorpusMove(argumentList, JSON.stringify({ source, destination: target }), scratch));
      assert.equal(actual.exitCode, 0, actual.stderr);
      const witness = JSON.parse(actual.stdout.trim().replace(/^cairn-corpus-move:/u, "")) as { success: boolean; error: number };
      assert.equal(witness.success, false);
      assert.ok(witness.error === 80 || witness.error === 183, actual.stdout);
      console.log(`WIN32 ${kind} ${actual.stdout}`);
      await assert.rejects(windows.moveWindowsCorpus(source, target), /CORPUS_PATH_EXISTS/u);
      assert.equal(await identity(source), original); assert.equal(await identity(target), stranger);
      if (kind === "file") assert.equal(await readFile(target, "utf8"), "foreign");
      if (kind === "nonempty") assert.equal(await readFile(join(target, "sentinel"), "utf8"), "foreign");
    });
    await row(`race-${kind}`, async () => {
      const source = join(scratch, `race-source-${kind}`); const target = join(scratch, `race-target-${kind}`); await mkdir(source);
      const original = await identity(source);
      await assert.rejects(files.exclusiveCorpusMove(source, target, "win32", undefined, { windowsRunner: async (argumentsList: readonly string[], input: string, cwd: string) => {
        if (kind === "file") await writeFile(target, "racer"); else { await mkdir(target); if (kind === "nonempty") await writeFile(join(target, "sentinel"), "racer"); }
        const result = await runWindowsCorpusMove(argumentsList, input, cwd); console.log(`WIN32 race-${kind} ${result.stdout}`); return result;
      } }), /CORPUS_PATH_EXISTS/u);
      assert.equal(await identity(source), original);
      if (kind === "file") assert.equal(await readFile(target, "utf8"), "racer");
      if (kind === "nonempty") assert.equal(await readFile(join(target, "sentinel"), "utf8"), "racer");
    });
  }
  await row("bigint-move", async () => {
    const source = join(scratch, "identity-source"); const target = join(scratch, "identity-target"); await mkdir(source);
    const before = await identity(source); await files.exclusiveCorpusMove(source, target);
    assert.equal(await identity(target), before); console.log(`IDENTITY ${before}`);
  });
  await row("cross-volume", async () => {
    const parent = argument("--cross-device-parent");
    if (parent === undefined) throw new Error("CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE: UNQUALIFIED, no independently mounted scratch parent supplied");
    assert.ok(isAbsolute(parent)); const source = join(scratch, "cross-source"); await mkdir(source);
    const other = await mkdtemp(join(parent, "cairn-2338-cross-")); const target = join(other, "target"); console.log(`OWNED ${other}`);
    assert.notEqual((await lstat(source, { bigint: true })).dev, (await lstat(other, { bigint: true })).dev);
    const before = await identity(source);
    await assert.rejects(files.exclusiveCorpusMove(source, target), /CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE/u);
    await assert.rejects(windows.moveWindowsCorpus(source, target), /CORPUS_MOVE_CROSS_DEVICE_OR_UNSAFE/u);
    assert.equal(await identity(source), before); await absent(target);
  });
  const home = join(scratch, "home café"); await mkdir(home);
  const baseEnvironment = childEnvironment(process.env, home);
  const observer = join(scratch, "observe.mjs");
  function observeEnvironment(): void {
    console.error("ENV_BEFORE " + JSON.stringify({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }));
    process.on("exit", () => console.error("ENV_AFTER " + JSON.stringify({ HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE })));
  }
  await writeFile(observer, `(${observeEnvironment.toString()})();\n`);
  const bin = join(repository, "packages/cli/dist/bin.js"); const mcp = join(repository, "packages/mcp/dist/server.mjs");
  await row("HOME-only", async () => {
    const environment = { ...baseEnvironment }; delete environment.USERPROFILE;
    const helper = join(scratch, "home-only.mjs");
    await writeFile(helper, `import {preflightCorpusHome} from ${JSON.stringify(pathToFileURL(join(repository, "packages/contract/dist/corpus-home-policy.js")).href)}; await preflightCorpusHome(process.env);`);
    const actual = await launch(["--import", pathToFileURL(observer).href, helper], environment); assert.equal(actual.code, 0);
    const before = JSON.parse(actual.stderr.split("\n").find((line) => line.startsWith("ENV_BEFORE "))!.slice(11)) as Record<string, unknown>;
    assert.equal(before.HOME, home); assert.ok(!Object.hasOwn(before, "USERPROFILE"));
    assert.ok(actual.stderr.includes(`"USERPROFILE":${JSON.stringify(home)}`));
  });
  for (const [name, argumentsList] of [["install", [bin, "install", "--role", "host", "--node-id", "native-2338"]], ["corpus", [bin, "corpus", "init"]], ["backup", [bin, "backup", "init", "--role", "canonical", "--repository", "invalid-local-only", "--ssh-key", join(home, "missing")]], ["mcp", [mcp]]] as const) {
    await row(`missing-${name}`, async () => {
      const environment = { ...baseEnvironment }; delete environment.HOME; delete environment.USERPROFILE;
      const actual = await launch(["--import", pathToFileURL(observer).href, ...argumentsList], environment);
      assert.notEqual(actual.code, 0); assert.ok(/HOME_UNAVAILABLE/u.test(actual.stdout + actual.stderr), "missing-home refusal absent");
      assert.ok(/ENV_BEFORE \{\}/u.test(actual.stderr), "missing-home environment evidence absent");
    });
  }
  await row("mcp-home-resolution", async () => {
    const environment = { ...baseEnvironment }; delete environment.USERPROFILE;
    const actual = await launch(["--import", pathToFileURL(observer).href, mcp], environment, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"native-2338","version":"1"}}}\n');
    assert.equal(actual.code, 0); assert.ok(/cairn-aidb/u.test(actual.stdout), "MCP identity absent");
    assert.ok(actual.stderr.includes(`ENV_AFTER ${JSON.stringify({ HOME: home, USERPROFILE: home })}`));
  });
  const installedPath = resolveConfigFilePath(process.env);
  const installedConfig = await parseConfigFile(installedPath) as { daemon: { nodeId: string }; paths?: Record<string, unknown>; corpus?: Record<string, unknown>; connector?: Record<string, unknown> & { corpusMcpHost?: Record<string, unknown> } };
  const nodeId = installedConfig.daemon.nodeId;
  const installed = resolveHostInstallPaths(process.env, nodeId);
  await row("installed-descriptors", async () => {
    for (const path of [dirname(installedPath), installedPath, installed.publisherConfigPath]) {
      console.log(`ACL installed ${path} ${await powershell("$acl=Get-Acl -LiteralPath $data.path\n$raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)\n[Console]::Out.WriteLine((ConvertTo-Json @{owner=$raw.Owner.Value;protected=$acl.AreAccessRulesProtected;controlFlags=[string]$raw.ControlFlags;controlFlagsValue=[int]$raw.ControlFlags;sddl=$acl.Sddl;rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object { @{sid=$_.IdentityReference.Value;type=[string]$_.AccessControlType;rights=[string]$_.FileSystemRights;inherited=$_.IsInherited} })} -Depth 5 -Compress))", { path })}`);
    }
  });
  await row("installed-config-private", async () => { await files.requirePrivateFile(installedPath, "CORPUS_CONFIG_UNSAFE"); console.log(`ACL installed-config ${JSON.stringify(await readWindowsFileDescriptor(installedPath))}`); });
  await row("foreign-grant-refused", async () => {
    const path = join(scratch, "foreign-acl"); await writer.writeNewFile(path, "scratch");
    await powershell("$acl=Get-Acl -LiteralPath $data.path\n$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'Read','Allow'))\nSet-Acl -LiteralPath $data.path -AclObject $acl", { path });
    await assert.rejects(files.requirePrivateFile(path, "CORPUS_CONFIG_UNSAFE"), /CORPUS_CONFIG_UNSAFE/u);
  });
  await row("exe-discovery", async () => { for (const tool of ["git", "ssh", "ssh-keygen"]) { const program = await preflight.discoverCorpusProgram(baseEnvironment, tool); assert.match(program, /\.exe$/iu); console.log(`TOOL ${tool} ${program}`); } });
  const privateDirectory = join(scratch, "private-publication");
  await row("private-directory-publication", async () => {
    await writer.createPrivateDirectory(privateDirectory);
    await writer.createPrivateDirectory(privateDirectory);
    console.log(`ACL directory ${await powershell("$acl=Get-Acl -LiteralPath $data.path\nif(!$acl.AreAccessRulesProtected){throw 'DACL not protected'}\n[Console]::Out.WriteLine($acl.Sddl)", { path: privateDirectory })}`);
  });
  await row("strict-written-acls", async () => {
    const path = join(privateDirectory, "private-file");
    await writer.writeNewFile(path, "scratch");
    const result = await readWindowsFileDescriptor(path);
    assert.ok(result.kind === "read"); assert.equal(result.descriptor.owner, result.descriptor.user);
    assert.equal(result.descriptor.entries.length, 1); assert.equal(result.descriptor.entries[0]!.flags, 0);
    console.log(`ACL written ${path} ${JSON.stringify(result)}`);
    await powershell("if(!(Get-Acl -LiteralPath $data.path).AreAccessRulesProtected){throw 'DACL not protected'}", { path });
  });
}

let exitCode = 1;
try {
  if (args.includes("--help")) { console.log("Native executor only: [--cross-device-parent ABS]. Requires Node 22.23.4; creates only owned scratch trees and removes secret-bearing fixtures in finally."); exitCode = 0; }
  else {
    assert.equal(process.platform, "win32", "native executor requires Windows; this lane never runs it"); assert.equal(process.version, "v22.23.4");
    scratchParent = await requireScratchParent();
    scratch = await mkdtemp(join(scratchParent, "cairn-2338 café-")); console.log(`OWNED ${scratch}`);
    await build(); await qualify(); exitCode = failures === 0 ? 0 : 1;

  }
} catch (error) { failures += 1; console.log(`PREREQUISITE FAIL ${error instanceof Error ? error.message : String(error)}`); }
finally {
  for (const path of [scratch]) if (path !== "") {
    try { await rm(path, { recursive: true, force: true }); await assert.rejects(lstat(path), { code: "ENOENT" }); console.log(`CLEANUP removed ${path}`); }
    catch (error) { exitCode = 1; failures += 1; console.log(`CLEANUP FAIL ${path} ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (!args.includes("--help")) console.log(`VERDICT: ${exitCode === 0 ? "PASS" : "FAIL"} rows_failed=${failures}`);
  process.exitCode = exitCode;
}
