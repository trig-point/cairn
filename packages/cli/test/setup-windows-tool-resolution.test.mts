import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { mock, test } from "node:test";
import { createWindowsAgentCliResolver } from "@cairn/host-service";
import type { SetupTool } from "../src/setup-tool-spec.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";

const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const probe = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8", windowsHide: true });
if (probe.error !== undefined) throw probe.error;
assert.equal(probe.status, 0, probe.stderr);
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const execute = promisify(execFile);
const quote = (value: string | null) => value === null ? "$null" : `'${value.replaceAll("'", "''")}'`;
let setupRun: (argumentsList: readonly string[]) => Promise<string> = () => { throw new Error("No setup lookup active"); };
mock.module("../src/setup-tool-process.ts", { namedExports: {
  runToolProcess: (_context: unknown, _program: string, argumentsList: readonly string[]) => setupRun(argumentsList),
} });
const { createSetupToolRuntime } = await import("../src/setup-tool-runtime.ts");

type Paths = { inherited: string | null; machine: string | null; user: string | null };
function lookup(kind: "host" | "setup", paths: Paths, tools: Partial<Record<SetupTool, string[]>>, localAppData?: string) {
  const readings: string[][] = [];
  let executionFailure: unknown;
  const run = async (argumentsList: readonly string[]) => {
    try {
      let source = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
      for (const scope of ["Machine", "User"] as const) {
        const read = `[Environment]::GetEnvironmentVariable('Path','${scope}')`;
        source = source.replaceAll(read, quote(scope === "Machine" ? paths.machine : paths.user));
      }
      const script = `$env:Path = ${quote(paths.inherited)}
$env:CAIRN_PATH_TOOLS = 'C:\\tools'
$env:CAIRN_PATH_SYSTEM = 'C:\\Windows'
$env:LOCALAPPDATA = ${quote(localAppData ?? null)}
$inventory = ConvertFrom-Json ${quote(JSON.stringify(tools))}
function Get-Command {
  [CmdletBinding()]
  param([Parameter(Position=0)][string]$Name, [string]$CommandType)
  [Console]::Out.WriteLine('cairn-test-path:' + (ConvertTo-Json -InputObject $env:Path -Compress))
  foreach ($directory in $env:Path.Split(';')) {
    foreach ($toolDirectory in $inventory.$Name) {
      if ([string]::Equals($directory, $toolDirectory, [StringComparison]::OrdinalIgnoreCase)) {
        return [pscustomobject]@{ Source = $directory + '\\' + $Name + '.exe' }
      }
    }
  }
  if ($ErrorActionPreference -eq 'Stop' -and $PSBoundParameters['ErrorAction'] -eq 'Stop') {
    throw [System.Management.Automation.CommandNotFoundException]::new('Not found')
  }
}
${source}`;
      const result = await execute(powerShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
      const reading = result.stdout.split(/\r?\n/u).find(line => line.startsWith("cairn-test-path:"));
      assert.ok(reading, "the generated script must reach Get-Command");
      const resolvedPath = JSON.parse(reading.slice("cairn-test-path:".length)) as string;
      readings.push(resolvedPath === "" ? [] : resolvedPath.split(";"));
      return { exitCode: 0, ...result };
    } catch (error) { executionFailure = error; throw error; }
  };
  const host = createWindowsAgentCliResolver((_program, argumentsList) => run(argumentsList));
  setupRun = async argumentsList => (await run(argumentsList)).stdout;
  const setup = createSetupToolRuntime({ platform: "win32", architecture: "x64", environment: { SystemRoot: "C:\\Windows" }, signal: new AbortController().signal });
  return {
    resolve: async (command: SetupTool, onHerdrExposure?: (exposed: boolean) => void): Promise<string | undefined> => {
      const before = readings.length;
      let result: string | undefined;
      if (kind === "setup") result = await setup.resolve(command, onHerdrExposure);
      else {
        const found = await host(command);
        if (found.found) result = win32.join(found.directory, `${command}.exe`);
      }
      assert.ifError(executionFailure);
      assert.equal(readings.length, before + 1, "each lookup must execute Get-Command");
      return result;
    },
    searched: () => readings.at(-1),
  };
}

await test("setup reports managed Herdr exposure from the same Windows PATH lookup", { ...options, skip: process.platform !== "win32" }, async (context) => {
  const localAppData = await mkdtemp(join(tmpdir(), "cairn-herdr-path-"));
  context.after(() => rm(localAppData, { recursive: true, force: true }));
  const managed = win32.join(localAppData, "Cairn", "tools", "herdr-0.9.5");
  const older = win32.join(localAppData, "older");
  await mkdir(win32.join(managed, "conpty"), { recursive: true });
  await mkdir(win32.join(older, "conpty"), { recursive: true });
  await writeFile(win32.join(managed, "herdr.exe"), "");
  const paths = { inherited: `${older};${managed}`, machine: "", user: "" };
  const runtime = lookup("setup", paths, { herdr: [older, managed] }, localAppData);
  const exposure: boolean[] = [];
  const recordExposure = (exposed: boolean): void => { exposure.push(exposed); };
  assert.equal(await runtime.resolve("herdr", recordExposure), win32.join(older, "herdr.exe"));
  assert.deepEqual(exposure, [false]);
  paths.user = managed;
  assert.equal(await runtime.resolve("herdr", recordExposure), win32.join(managed, "herdr.exe"));
  assert.deepEqual(exposure, [false, true]);
});

for (const kind of ["host", "setup"] as const) {
  await test(`${kind} Windows resolver preserves inherited choices and expands unique registry entries`, options, async () => {
    const runtime = lookup(kind, {
      inherited: ' ; "C:\\selected" ;C:\\inherited-only;C:\\Windows\\System32;C:\\;C:;;',
      machine: 'c:\\windows\\system32\\;C:\\machine;C:\\SELECTED\\;%CAIRN_PATH_SYSTEM%\\System32',
      user: '"%CAIRN_PATH_TOOLS%";C:\\MACHINE\\;""; ;C:/tools/;"C:\\tools";',
    }, { codex: ["C:\\selected", "C:\\machine", "C:\\tools"], claude: ["C:\\inherited-only"], cloudflared: ["C:\\tools"] });
    for (const [command, path] of [["codex", "C:\\selected\\codex.exe"], ["claude", "C:\\inherited-only\\claude.exe"], ["cloudflared", "C:\\tools\\cloudflared.exe"]] as const) {
      assert.equal(await runtime.resolve(command), path);
      assert.deepEqual(runtime.searched(), ["C:\\selected", "C:\\inherited-only", "C:\\Windows\\System32", "C:\\", "C:", "C:\\machine", "C:\\tools"]);
    }
  });

  await test(`${kind} Windows resolver sees installation and removal without restarting setup`, options, async () => {
    const paths = { inherited: "C:\\session", machine: "", user: "" };
    const runtime = lookup(kind, paths, { codex: ["C:\\tools"] });
    assert.equal(await runtime.resolve("codex"), undefined);
    paths.user = "%CAIRN_PATH_TOOLS%";
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal(await runtime.resolve("codex"), "C:\\tools\\codex.exe");
    paths.user = "";
    assert.equal(await runtime.resolve("codex"), undefined);
    assert.deepEqual(runtime.searched(), ["C:\\session"]);
  });
}
