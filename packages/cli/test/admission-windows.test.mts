import assert from "node:assert/strict";
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import type { NativeFileReading, ServiceDefinition, ServiceInspection, ServiceManager, ServiceRendering, ServiceSpec, ServiceTarget, TaskJobReading } from "@cairn/host-service";
import { readAdmissionSnapshot, readProtectedText, type ProtectedFilePlatform } from "../src/admission-files.ts";
import { inspectOwnedSidecar, ownedSidecarCommands, runAdmissionCommand } from "../src/admission-service.ts";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { legacyTaskText } from "./support/windows-task-definitions.mts";

const TASK = { kind: "windows-task" as const, taskName: "cairn.sidecar" };
// The config path resolves under this test host's path rules, so the homes are paths it reads as absolute.
const HOME = "/srv/cairn-host";
const CONFIG_HOME = "/srv/cairn-host/.config";
const ENTRY = "C:\\cairn-host\\cairn\\packages\\sidecar\\dist\\bin.js";
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const SPEC: ServiceSpec = {
  target: TASK, program: NODE, arguments: [ENTRY], workingDirectory: HOME, agentCommands: [], run: { kind: "always" },
  environment: { HOME, XDG_CONFIG_HOME: CONFIG_HOME, XDG_STATE_HOME: `${HOME}/.local/state` }, logPath: "C:\\cairn-host\\logs\\sidecar.log",
};

function launcher(lines: { environment?: Readonly<Record<string, string>>; program?: string; entry?: string } = {}): string {
  const quoted = (value: string): string => `'${value.replace(/'/gu, "''")}'`;
  const environment = lines.environment ?? SPEC.environment;
  return [
    "$ErrorActionPreference = 'Continue'",
    `$env:PATH = ${quoted("C:\\Program Files\\nodejs;")} + $env:PATH`,
    ...Object.entries(environment).map(([name, value]) => `$env:${name} = ${quoted(value)}`),
    `$program = ${quoted(lines.program ?? NODE)}`,
    `$programArguments = @(${quoted(lines.entry ?? ENTRY)})`,
    "while ($true) {",
    "  & $program @programArguments *> $null",
    "}",
    "",
  ].join("\r\n");
}

function definitions(text: string): readonly ServiceDefinition[] {
  const launcherPath = `C:\\cairn-host\\.local\\state\\cairn\\launchers\\${TASK.taskName}.ps1`;
  return [{ path: `windows-task:\\${TASK.taskName}`, text: legacyTaskText(launcherPath) }, { path: launcherPath, text }];
}

/** Stands in for the host-service renderer: the same spec always renders the same bytes. */
const renderFor = (spec: ServiceSpec): readonly ServiceDefinition[] => definitions(launcher({ environment: spec.environment, program: spec.program, entry: spec.arguments[0]! }));

function taskManager(live: (target: ServiceTarget) => ServiceInspection, render: (spec: ServiceSpec) => ServiceRendering = (spec) => ({ status: "rendered", name: TASK.taskName, definitions: renderFor(spec) })): ServiceManager & { inspected: ServiceTarget[]; rendered: ServiceSpec[] } {
  const inspected: ServiceTarget[] = [];
  const rendered: ServiceSpec[] = [];
  return {
    inspected, rendered,
    render: (spec) => { rendered.push(spec); return Promise.resolve(render(spec)); },
    inspect: (target) => { inspected.push(target); return Promise.resolve(live(target)); },
    register: () => Promise.reject(new Error("unexpected register")),
    replace: () => Promise.reject(new Error("unexpected replace")),
    remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
}

const configPath = resolveConfigFilePath({ HOME, XDG_CONFIG_HOME: CONFIG_HOME });
const holding = (live: readonly ServiceDefinition[]) => taskManager((target) => ({ status: "present", name: target.kind === "windows-task" ? target.taskName : "", definitions: live, loaded: true, running: true }));
const SIDECAR_JOB: TaskJobReading = { job: "present", processes: [
  { pid: 4100, parentPid: 900, executablePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", commandLine: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${definitions("")[1]!.path}"` },
  { pid: 4242, parentPid: 4100, executablePath: NODE, commandLine: `"${NODE}" ${ENTRY}` },
] };
const inspectTask = (manager: ServiceManager, recorded: readonly ServiceDefinition[], spec: ServiceSpec | undefined = SPEC, path = configPath) =>
  inspectOwnedSidecar(manager, { target: TASK, definitions: recorded }, path, undefined, spec, () => Promise.resolve(SIDECAR_JOB));

void test("a Windows sidecar task whose recorded, rendered and live definitions agree yields the spec's command line and environment, and its job's sidecar pid", async () => {
  const recorded = renderFor(SPEC);
  const manager = holding(recorded);
  const owned = await inspectTask(manager, recorded);
  assert.deepEqual(manager.rendered, [SPEC]);
  assert.deepEqual(manager.inspected, [TASK]);
  assert.deepEqual(owned.programArguments, [NODE, ENTRY]);
  assert.deepEqual(owned.environment, { HOME, USERPROFILE: HOME, XDG_CONFIG_HOME: CONFIG_HOME, XDG_STATE_HOME: `${HOME}/.local/state` });
  assert.equal(owned.pid, 4242);
  assert.equal(owned.processFree, false);
  assert.equal(owned.loaded && owned.running, true);
});

void test("a recorded Below Normal sidecar remains owned until its live priority changes", async () => {
  const recorded = renderFor(SPEC);
  const normal = recorded.map(definition => ({ ...definition,
    text: definition.text.replace(/^Task\/Settings\/Priority=Nw==$/mu, "Task/Settings/Priority=NA=="),
  }));
  assert.notDeepEqual(normal, recorded);
  const manager = (live: readonly ServiceDefinition[]) => taskManager(() => ({
    status: "present", name: TASK.taskName, definitions: live, loaded: true, running: true,
  }), () => ({ status: "rendered", name: TASK.taskName, definitions: normal }));
  assert.equal((await inspectTask(manager(recorded), recorded)).pid, 4242);
  await assert.rejects(inspectTask(manager(normal), recorded), { message: "service definition changed or unreadable" });
});

void test("a launcher that is not exactly the rendered template refuses, however the extra lines are written", async () => {
  const clean = launcher();
  const expected = launcher().split("\r\n").filter((line) => line.startsWith("$env:") || line.startsWith("$program"));
  const variants: Readonly<Record<string, string>> = {
    "a second program assignment": clean.replace("while ($true) {", "$program='C:\\evil.exe'\r\nwhile ($true) {"),
    "the expected assignments inside a block comment": clean.replace(expected.join("\r\n"), ["<#", ...expected, "#>", "$program='C:\\evil.exe'", "$programArguments=@()"].join("\r\n")),
    "the expected assignments inside a here-string": clean.replace(expected.join("\r\n"), ["$unused = @'", ...expected, "'@", "$program='C:\\evil.exe'", "$programArguments=@()"].join("\r\n")),
  };
  for (const [variant, text] of Object.entries(variants)) {
    assert.notEqual(text, clean, variant);
    const recorded = definitions(text);
    await assert.rejects(inspectTask(holding(recorded), recorded), { message: "service definition unqualified" }, variant);
  }
});

async function protectedFile(body: (path: string, root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "admission-windows-")));
  const path = join(root, "private", "config.json");
  await mkdir(dirname(path), { mode: 0o700 });
  await writeFile(path, "{\"bytes\":1}\n", { mode: 0o600 });
  try { await body(path, root); } finally { await rm(root, { recursive: true, force: true }); }
}

type Reading = Extract<NativeFileReading, { kind: "read" }>;
type Adjustment = Partial<Reading> | "unreadable";
/** Volume serial and file index of the file now at `path`, written the way the native reader reports them. */
function nativeIdentity(path: string): Reading["identity"] {
  const entry = statSync(path, { bigint: true });
  return { volume: entry.dev.toString(16).toUpperCase().padStart(8, "0"), fileId: entry.ino.toString(16).toUpperCase().padStart(16, "0") };
}
function windowsHost(adjust: (path: string, kind: "file" | "directory", call: number) => Adjustment): ProtectedFilePlatform {
  const calls = { file: 0, directory: 0 };
  return {
    platform: "win32",
    inspect: (path, kind) => {
      const change = adjust(path, kind, ++calls[kind]);
      if (change === "unreadable") return Promise.resolve({ kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_FAILED:open-and-identify" });
      return Promise.resolve({ kind: "read", identity: nativeIdentity(path), owner: "S-1-5-21-1", user: "S-1-5-21-1", reparse: false, private: true, realPath: path, ...change });
    },
  };
}

void test("a Windows protected read refuses when the inspected file is not the one it holds open", () => protectedFile(async (path, root) => {
  const safe = join(dirname(path), "safe.json");
  writeFileSync(safe, "{\"bytes\":2}\n", { mode: 0o600 });
  // The unsafe file is open; for the inspection only, a private file stands at its pathname.
  const swapping = windowsHost((asked, kind) => {
    if (kind !== "file") return {};
    const held = join(root, "held.json");
    renameSync(asked, held);
    renameSync(safe, asked);
    const identity = nativeIdentity(asked);
    renameSync(asked, safe);
    renameSync(held, asked);
    return { identity };
  });
  await assert.rejects(readProtectedText(path, swapping), { message: "unsafe protected file" });
  const replacedAfterRead = windowsHost((_asked, kind, call) => kind === "file" && call === 2 ? { identity: { volume: "00000000", fileId: "0000000000000001" } } : {});
  await assert.rejects(readProtectedText(path, replacedAfterRead), { message: "protected file changed" });
}));

void test("a Windows protected read refuses a file or directory another account owns, shares, redirects or hides", () => protectedFile(async (path) => {
  const unsafe: readonly (readonly [string, "file" | "directory", Partial<Reading> | "unreadable"])[] = [
    ["unsafe protected file", "file", { owner: "S-1-5-32-544" }],
    ["unsafe protected file", "file", { private: false }],
    ["unsafe protected file", "file", { reparse: true }],
    ["unsafe protected file", "file", { realPath: "D:\\elsewhere\\config.json" }],
    ["unsafe protected file", "file", "unreadable"],
    ["unsafe protected directory", "directory", { owner: "S-1-5-21-2" }],
    ["unsafe protected directory", "directory", { private: false }],
    ["unsafe protected directory", "directory", "unreadable"],
  ];
  for (const [message, kind, change] of unsafe) {
    const host = windowsHost((_path, asked) => asked === kind ? change : {});
    await assert.rejects(readProtectedText(path, host), { message });
    assert.equal((await readAdmissionSnapshot(path, host)).protectedError?.refusal.toLowerCase(), message);
  }
}));

void test("a failed Windows restart restores enabled state and reports the resulting task state", async (context) => {
  const powerShell = process.platform === "win32" ? "powershell.exe"
    : (process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, "pwsh")).find(existsSync);
  if (powerShell === undefined) { context.skip("PowerShell is unavailable on this platform"); return; }
  for (const failure of ["stop", "stop-enable", "stop-read", "start", "enable", "read", "active", "wait", "none"]) {
    const script = `
Add-Type 'public static class CairnTaskJob {
  public static string Failure;
  public static System.IntPtr Open(string name) { return new System.IntPtr(1); }
  public static int TerminateAndWait(System.IntPtr job, int ceiling) { return Failure == "active" ? 1 : 0; }
  public static void Close(System.IntPtr job) {}
  public static void WaitUntilGone(string name, int ceiling) { if (Failure == "wait") throw new System.Exception("injected wait failure"); }
}
public static class CairnTaskJobProcesses {
  public static long[] List(System.IntPtr job) { return new long[0]; }
}'
[CairnTaskJob]::Failure = '${failure}'
$script:enabled = $true
$script:starts = 0
$script:stopped = $false
function Disable-ScheduledTask { $script:enabled = $false }
function Stop-ScheduledTask { if ('${failure}' -like 'stop*') { throw 'injected stop failure' }; $script:stopped = $true }
function Enable-ScheduledTask { if ('${failure}' -like '*enable') { throw 'injected enable failure' }; $script:enabled = $true }
function Start-ScheduledTask {
  if (-not $script:stopped) { throw 'start before stop' }
  if ('${failure}' -eq 'start') { throw 'injected start failure' }
  $script:starts += 1
}
function Get-ScheduledTask {
  if ('${failure}' -like '*read') { throw 'injected read failure' }
  [pscustomobject]@{ State = 'Ready'; Settings = [pscustomobject]@{ Enabled = $script:enabled } }
}
try { ${ownedSidecarCommands(TASK).restart} }
finally { [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ enabled = $script:enabled; starts = $script:starts })) }
`;
    const result = await runAdmissionCommand(powerShell, ["-NoProfile", "-NonInteractive", "-Command", script]);
    assert.equal(result.code, Number(failure !== "none"), result.stderr);
    const state = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1)!) as { enabled: unknown; starts: unknown };
    assert.equal(state.enabled, !failure.endsWith("enable"), "restart failure must restore enabled state");
    assert.equal(state.starts, ["none", "read"].includes(failure) ? 1 : 0);
    const diagnostic = result.stderr ?? "";
    if (failure.endsWith("read")) assert.match(diagnostic, /Task state unreadable: injected read failure/u);
    else assert.match(diagnostic, new RegExp(`Task state: Ready; enabled=${failure.endsWith("enable") ? "False" : "True"}`, "u"));
    if (["stop", "start", "enable", "wait"].includes(failure)) assert.match(diagnostic, new RegExp(`injected ${failure} failure`, "u"));
    if (failure === "active") assert.match(diagnostic, /Sidecar job still holds 1 processes/u);
    assert.match(diagnostic, /Graceful stop: no-listener/u, "every restart that reached the stop names what the graceful stop did");
    if (failure.startsWith("stop")) assert.match(diagnostic, /injected stop failure/u);
    if (failure.endsWith("enable")) assert.doesNotMatch(diagnostic, /enabled=True/u);
  }
});

void test("a service command that exits 0 without reading its input fails", async () => {
  await assert.rejects(runAdmissionCommand(process.execPath, ["-e", ""], "x".repeat(4 * 1024 * 1024)), /service command failed/u);
});

void test("a service command named powershell.exe runs the System32 Windows PowerShell even when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => {
  await withEmptyPath(context);
  const result = await runAdmissionCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write('ran')"]);
  assert.deepEqual([result.code, result.stdout], [0, "ran"]);
});
