import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import test from "node:test";
import { runScript, userEnvironmentValue, userPathEntriesInside, withPowerShellScript } from "../src/windows-powershell.ts";
import { jobWaitUntilGoneLines } from "../src/windows-job.ts";
import { runLauncherInvocation } from "../src/windows-run-job.ts";
import { parseWindowsTaskName } from "../src/windows-task-name.ts";
import type { ToolRun } from "../src/launchd.ts";

const powerShell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const hasPowerShell = spawnSync(powerShell, ["-NoProfile", "-Command", "1"], { windowsHide: true }).status === 0;
const REGISTRY = /\[Microsoft\.Win32\.Registry\]::CurrentUser\.OpenSubKey\('Environment', \$+(?:true|false)\)/u;
const ANNOUNCE = "[CairnUninstallEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)";
const ROOT = "D:\\Profile\\Local\\Cairn";
// Spelled with %LOCALAPPDATA%, in another case, with a trailing separator, a look-alike folder and an empty entry.
const USER_PATH = "%LOCALAPPDATA%\\Cairn\\bin;D:\\PROFILE\\LOCAL\\CAIRN\\TOOLS\\herdr\\;D:\\Profile\\Local\\Cairn2\\bin;;C:\\Other";

/** The user Path script with only the registry key and the change broadcast replaced. */
function withFakeRegistry(script: string): string {
  assert.ok(REGISTRY.test(script) && script.includes(ANNOUNCE), "the stubbed lines must be in the script");
  const prefix = `$env:LOCALAPPDATA = 'D:\\Profile\\Local'
function Add-Type {}
function New-FakeKey {
  $key = [pscustomobject]@{}
  $key | Add-Member ScriptMethod GetValue { param($name, $default, $options) '${USER_PATH}' }
  $key | Add-Member ScriptMethod GetValueKind { param($name) 'ExpandString' }
  $key | Add-Member ScriptMethod SetValue { param($name, $value, $kind) [Console]::Out.WriteLine('WRITE:' + $kind + '|' + $value) }
  $key | Add-Member ScriptMethod Dispose { }
  $key
}
`;
  return prefix + script.replace(REGISTRY, "New-FakeKey").replace(ANNOUNCE, "1");
}

/** Runs the real script in PowerShell after `shape` rewrites it; returns the writes it made. */
function realScript(writes: string[], shape: (script: string) => string = withFakeRegistry) {
  return async (_executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    const body = shape(readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    const result: ToolRun = await new Promise((settle) => execFile(powerShell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(body, "utf16le").toString("base64")],
      { encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => settle({ exitCode: error === null ? 0 : 1, stdout, stderr })));
    writes.push(...result.stdout.split(/\r?\n/u).filter((line) => line.startsWith("WRITE:")));
    return result;
  };
}

void test("CAI-3160: the user Path script finds Cairn's entries however they are spelled, and removes only them, keeping the value kind", { skip: hasPowerShell ? false : "PowerShell required" }, async () => {
  const writes: string[] = [];
  // The root is given with a trailing separator here, as a caller might pass it.
  assert.deepEqual(await userPathEntriesInside(`${ROOT}\\`, false, realScript(writes)), ["%LOCALAPPDATA%\\Cairn\\bin", "D:\\PROFILE\\LOCAL\\CAIRN\\TOOLS\\herdr\\"]);
  assert.deepEqual(writes, []);
  assert.deepEqual(await userPathEntriesInside(ROOT, true, realScript(writes)), ["%LOCALAPPDATA%\\Cairn\\bin", "D:\\PROFILE\\LOCAL\\CAIRN\\TOOLS\\herdr\\"]);
  assert.deepEqual(writes, ["WRITE:ExpandString|D:\\Profile\\Local\\Cairn2\\bin;;C:\\Other"]);
  // A folder with nothing under it in the Path changes nothing.
  writes.length = 0;
  assert.deepEqual(await userPathEntriesInside("C:\\Elsewhere", true, realScript(writes)), []);
  assert.deepEqual(writes, []);
});

void test("CAI-3180: Path reads open the registry read-only and announce failures name their step", async () => {
  const scripts: string[] = [];
  const runner = (_executable: string, argumentsList: readonly string[]): Promise<ToolRun> => {
    const script = readFileSync(argumentsList.at(-1)!, "utf8");
    scripts.push(script);
    return Promise.resolve(scripts.length === 1 ? { exitCode: 0, stdout: 'cairn-task-result:{"entries":[]}', stderr: "" }
      : { exitCode: 1, stdout: 'cairn-task-result:{"status":"failed","step":"announce","message":"broadcast failed"}', stderr: "" });
  };
  assert.deepEqual(await userPathEntriesInside(ROOT, false, runner), []);
  assert.ok(scripts[0]!.includes("OpenSubKey('Environment', $false)"));
  assert.ok(!scripts[0]!.includes("CreateSubKey"));
  assert.deepEqual(await userPathEntriesInside(ROOT, true, runner), { step: "announce", message: "broadcast failed" });
  assert.ok(scripts[1]!.includes("OpenSubKey('Environment', $true)"));
  assert.ok(scripts[1]!.includes("status = 'failed'; step = $step; message = $_.Exception.Message"));
});

/** The user environment script with `HKCU\Environment` as a fake key holding `stored`, and a broadcast that fails. */
function withFakeEnvironment(stored: string | undefined) {
  return (script: string): string => {
    const open = /\[Microsoft\.Win32\.Registry\]::CurrentUser\.(?:CreateSubKey\('Environment'\)|OpenSubKey\('Environment', \$false\))/u;
    const broadcast = "[CairnUninstallEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)";
    assert.ok(open.test(script) && script.includes(broadcast), "the stubbed lines must be in the script");
    const prefix = `function Add-Type {}
$global:store = @{}
${stored === undefined ? "" : `$global:store['HERDR_SOCKET_PATH'] = @('${stored}', 'ExpandString')`}
function New-FakeKey {
  $key = [pscustomobject]@{}
  $key | Add-Member ScriptMethod GetValue { param($name, $default, $options) if ($global:store.ContainsKey($name)) { $global:store[$name][0] } else { $default } }
  $key | Add-Member ScriptMethod GetValueKind { param($name) $global:store[$name][1] }
  $key | Add-Member ScriptMethod SetValue { param($name, $value, $kind) $global:store[$name] = @($value, [string]$kind); [Console]::Out.WriteLine('WRITE:' + $kind + '|' + $value) }
  $key | Add-Member ScriptMethod DeleteValue { param($name, $throw) $global:store.Remove($name); [Console]::Out.WriteLine('WRITE:delete') }
  $key | Add-Member ScriptMethod Dispose { }
  $key
}
`;
    return prefix + script.replace(open, "New-FakeKey").replace(broadcast, "[IntPtr]::Zero");
  };
}

void test("CAI-5773: a User environment value is read unexpanded, set as REG_SZ or deleted with a read-back, and a failed broadcast is only a warning", { skip: hasPowerShell ? false : "PowerShell required" }, async () => {
  const writes: string[] = [];
  const name = "HERDR_SOCKET_PATH";
  assert.deepEqual(await userEnvironmentValue(name, { action: "read" }, realScript(writes, withFakeEnvironment("%USERPROFILE%\\h.sock"))), { value: "%USERPROFILE%\\h.sock" });
  assert.deepEqual(await userEnvironmentValue(name, { action: "read" }, realScript(writes, withFakeEnvironment(undefined))), { value: undefined });
  assert.deepEqual(writes, []);
  const socket = "D:\\Profiles\\Jane Doe\\.config\\herdr\\herdr.sock";
  const warning = "open windows were not told of the change";
  assert.deepEqual(await userEnvironmentValue(name, { action: "set", value: socket }, realScript(writes, withFakeEnvironment("%USERPROFILE%\\h.sock"))), { value: socket, warning });
  assert.deepEqual(writes, [`WRITE:String|${socket}`]);
  assert.deepEqual(await userEnvironmentValue(name, { action: "delete" }, realScript(writes, withFakeEnvironment(socket))), { value: undefined, warning });
  assert.deepEqual(writes, [`WRITE:String|${socket}`, "WRITE:delete"]);
  // A write the key does not keep fails at its verify step instead of reporting success.
  const ignored = (script: string) => withFakeEnvironment(undefined)(script).replace("$global:store[$name] = @($value, [string]$kind); ", "");
  assert.deepEqual(await userEnvironmentValue(name, { action: "set", value: socket }, realScript([], ignored)), { step: "verify", message: "the value read back is not the one written" });
});

const TEMP_DLL = "[IO.Path]::Combine([IO.Path]::GetTempPath(), 'lost.dll')";

void test("CAI-3814: standalone job loaders retry one lost Temp DLL and report a second loss", { skip: process.platform !== "win32" }, async () => {
  const task = parseWindowsTaskName("cairn.cai3814-missing");
  assert.equal(typeof task, "string");
  if (typeof task !== "string") throw new Error(task.message);
  const launcher = runLauncherInvocation({ jobName: "Local\\cairn-cai3814-missing", nodeProgram: process.execPath, nodeArguments: [] });
  if ("failure" in launcher) throw new Error(launcher.failure.message);
  for (const [script, typeName] of [[jobWaitUntilGoneLines(task), "CairnTaskJob"], [launcher.script, "CairnRunJob"]] as const) {
    for (const losses of [1, 2]) {
      const prefix = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $global:calls=0
function Add-Type { param($TypeDefinition, $ErrorAction)
  $global:calls++
  if ($global:calls -le ${String(losses)}) { throw [IO.FileNotFoundException]::new('gone', ${TEMP_DLL}) }
  Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition -ErrorAction Stop
}
`;
      const body = `${prefix}try { & { ${script}\n } } catch { [Console]::Out.WriteLine($_.Exception.Message) } finally { [Console]::Out.WriteLine('CALLS:' + $global:calls); [Console]::Out.WriteLine('LOADED:' + ($null -ne ('${typeName}' -as [type]))) }`;
      const run = await withPowerShellScript(body, (argumentsList) => realScript([], (script) => script)(powerShell, argumentsList));
      assert.equal(run.stderr, "");
      const result = run.stdout;
      assert.match(result, /CALLS:2/u);
      assert.ok(result.includes(`LOADED:${losses === 1 ? "True" : "False"}`), result);
      if (losses === 2) assert.match(result, /Add-Type compilation DLL was missing after one retry: .*lost\.dll/u);
      else {
        assert.doesNotMatch(result, /gone|after one retry|not found|Unable to find type/iu);
        if (script === launcher.script) assert.match(result, /run-job-failed join/u);
      }
    }
  }
});

/** Runs `Add-CairnType` in real PowerShell with `Add-Type` stubbed to lose the named file the given number of times. */
async function compileWithLosses(losses: number, fileName: string, wrapped = false) {
  const lost = `[IO.FileNotFoundException]::new('gone', ${fileName})`;
  const stub = `function Add-Type { param($TypeDefinition, $ErrorAction) $global:calls++; if ($global:calls -le ${String(losses)}) { throw ${wrapped ? `[Exception]::new('outer', ${lost})` : lost} } }\n`;
  const outcome = await runScript(realScript([], (script) => stub + script), "add-type-probe", `$global:calls = 0
try { Add-CairnType -TypeDefinition 'type'; Emit @{ calls = $global:calls } } catch { Emit @{ status = 'failed'; message = $_.Exception.Message; calls = $global:calls } }`);
  return { calls: outcome.answer?.calls, message: "failure" in outcome ? outcome.failure.message : "" };
}

void test("CAI-3813: Add-Type is retried once for a compilation DLL lost from Temp, and for no other failure", { skip: hasPowerShell ? false : "PowerShell required" }, async () => {
  assert.deepEqual(await compileWithLosses(1, TEMP_DLL), { calls: 2, message: "" });
  assert.deepEqual(await compileWithLosses(1, TEMP_DLL, true), { calls: 2, message: "" });
  const twice = await compileWithLosses(2, TEMP_DLL);
  assert.equal(twice.calls, 2);
  assert.match(twice.message, /lost\.dll/u);
  assert.match(twice.message, /after one retry/u);
  // A file elsewhere, or one that is not a DLL, keeps its original failure and is not retried.
  assert.deepEqual(await compileWithLosses(1, "[IO.Path]::Combine([IO.Path]::GetTempPath(), 'nested', 'lost.dll')"), { calls: 1, message: "gone" });
  assert.deepEqual(await compileWithLosses(1, "[IO.Path]::Combine([IO.Path]::GetTempPath(), 'lost.cs')"), { calls: 1, message: "gone" });
});
