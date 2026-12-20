import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { command, gatewaySupervisor, jobApi, supervisorPowerShell, type Command } from "../support/gateway-supervisor.mts";
import { taskXmlPolicy } from "../support/gateway-task-xml.mts";

const name = "cairn.relay";
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const absent = { code: 113, stdout: "", stderr: "Could not find service" };

void test("Windows relay teardown requires one owned installation generation and an empty job", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "journey-supervisor-"));
  try {
    const launcher = "launcher in the installer record";
    const task = "Task/Actions/Exec/Command=Y2Fpcm4=\nTask/Settings/Enabled=dHJ1ZQ==";
    let registration = task, active = 2, teardowns = 0, unregisters = 0;
    const runner: Command = async (_file, args, _signal, env) => {
      const script = args.at(-1)!;
      if (script.includes("Stop-ScheduledTask")) {
        teardowns++;
        const openJob = script.indexOf("$held = [JourneyJob]::Open");
        assert.ok(openJob >= 0 && openJob < script.indexOf("Stop-ScheduledTask"), "Hold the job before the task can release it");
        assert.ok(script.includes("[JourneyJob]::TerminateAndWait($held)"));
        const registered = registration !== "ABSENT";
        assert.deepEqual(JSON.parse(env!.CAIRN_JOURNEY_SERVICE_OWNER!), { path, launcher, task: registered ? task.split("\n")[0] : null });
        if (registered) registration = task.replace("dHJ1ZQ==", "ZmFsc2U=");
        if (active === 0) { unregisters += Number(registered); registration = "ABSENT"; await rm(path); }
      } else if (script.includes("Export-ScheduledTask")) {
        return ok(registration);
      }
      return ok(String(active));
    };
    const service = gatewaySupervisor("win32", directory, runner);
    const path = service.definitionPath(name);
    await writeFile(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(launcher)]));
    const installed = { path: "windows-task:\\cairn.relay", text: task };
    const saved = [{ path, text: launcher }, installed];
    await assert.rejects(service.remove(name, {
      pending: [installed, { path, text: "different launcher" }],
      recorded: [saved[0]!, { ...installed, text: task.replace("Y2Fpcm4=", "b3RoZXI=") }],
    }, context.signal), /service ownership changed/u);
    await assert.rejects(service.remove(name, { pending: saved, recorded: null }, context.signal), /job still has active processes/u);
    assert.equal(unregisters, 0);
    registration = "ABSENT";
    const [result] = await Promise.allSettled([service.remove(name, { pending: saved, recorded: null }, context.signal)]);
    assert.equal(teardowns, 1, "An active job with no registration must never reach a mutation command");
    assert.equal(result.status, "rejected");
    assert.match(String(result.reason), /active without a Scheduler registration/u);
    registration = task.replace("dHJ1ZQ==", "ZmFsc2U=");
    active = 0;
    await service.remove(name, { pending: saved, recorded: null }, context.signal);
    assert.equal(unregisters, 1);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await writeFile(path, launcher);
    await service.remove(name, { pending: saved, recorded: null }, context.signal);
    assert.equal(unregisters, 1);
    await assert.rejects(readFile(path), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("launchd accepts a failed bootout only when readback finds no job", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "journey-launchd-"));
  try {
    const launcher = "owned plist", path = join(directory, name + ".plist");
    const block = (fields: string) => ok(`gui/501/${name} = {\n${fields}\n}\n`);
    const loaded = block(`\tpath = ${path}\n\targs = {\n\t\tpath = /decoy.plist\n\t}`);
    const saved = { pending: null, recorded: [{ path, text: launcher }] };
    const bootoutFailure = { code: 5, stdout: "", stderr: "Boot-out failed" };
    const cases = [
      { readback: absent },
      { readback: loaded, error: /Could not unload/u },
      { readback: bootoutFailure, error: /Could not inspect/u },
      { readback: block(`\tpath = /other.plist\n\targs = {\n\t\tpath = ${path}\n\t}`), error: /Unexpected definition/u },
      { readback: block(`\targs = {\n\t\tpath = ${path}\n\t}`), error: /Unexpected definition/u },
      { readback: block(`\targs = {\n}\n\tpath = ${path}`), error: /Unexpected definition/u },
      { readback: block(`\tpath = ${path}\n\tpath = /other.plist`), error: /Unexpected definition/u },
      { readback: block(`\tpath = ${path}\n\targs = {`), error: /Unexpected definition/u },
    ];
    for (const { readback, error } of cases) {
      let attempted = false;
      const service = gatewaySupervisor("darwin", directory, (_file, args) => {
        if (args[0] === "bootout") { attempted = true; return Promise.resolve(bootoutFailure); }
        return Promise.resolve(attempted ? readback : loaded);
      }, 501);
      await writeFile(path, launcher);
      const removal = service.remove(name, saved, context.signal);
      if (!error) {
        await removal;
        await assert.rejects(readFile(path), { code: "ENOENT" });
      } else {
        await assert.rejects(removal, error);
        assert.equal(await readFile(path, "utf8"), launcher);
      }
      assert.ok(attempted);
    }
    let bootouts = 0;
    const service = gatewaySupervisor("darwin", directory, (_file, args) => {
      if (args[0] !== "bootout") return Promise.resolve(bootouts === 0 ? loaded : absent);
      bootouts++;
      return Promise.resolve(bootoutFailure);
    }, 501);
    await writeFile(path, "replacement plist");
    await assert.rejects(service.stop(name, context.signal, saved), /service ownership changed/u);
    assert.equal(bootouts, 0);
    await writeFile(path, launcher);
    await service.stop(name, context.signal, saved);
    assert.equal(bootouts, 1);
    assert.equal(await readFile(path, "utf8"), launcher);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const namespace = ["http://schemas", "microsoft", "com/windows/2004/02/mit/task"].join(".");
const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="${namespace}">
  <Principals><Principal id="Author"><UserId>S-1-5-18</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals>
  <Triggers><LogonTrigger><UserId>S-1-5-18</UserId></LogonTrigger></Triggers>
  <Settings><AllowStartOnDemand>true</AllowStartOnDemand></Settings>
  <Actions Context="Author"><Exec><Command>node</Command><Arguments>run relay</Arguments></Exec></Actions>
</Task>`;

void test("native Scheduler XML fills omitted Enabled and preserves other task fields", { skip: process.platform !== "win32" }, async (context) => {
  const normalize = (task: string) => supervisorPowerShell(command, `${taskXmlPolicy}\nNormalize-JourneyTask $env:CAIRN_JOURNEY_XML_FIXTURE`,
    context.signal, { ...process.env, CAIRN_JOURNEY_XML_FIXTURE: task });
  const installed = await normalize(xml);
  const disabled = await normalize(xml.replace("</Settings>", "\n    <Enabled>false</Enabled>\n  </Settings>"));
  assert.match(installed, /^Task\/Settings\/Enabled=dHJ1ZQ==$/mu);
  assert.equal(disabled, installed.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U="));
  assert.match(installed, /^Task\/Actions\/Exec\/Arguments=cnVuIHJlbGF5$/mu);
});

void test("Windows guards every teardown write and stops a task that starts before disable", { skip: process.platform !== "win32" }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "journey-owned-task-"));
  const fixtureName = "cairn.fixture-" + [...randomBytes(12)].map((byte) => String.fromCharCode(97 + byte % 26)).join("");
  const receipts = join(directory, "writes.txt");
  const fixtureJob = `
class JourneyJob {
  static [int] $opens = 0
  static [IntPtr] Open([string]$name) {
    [JourneyJob]::opens++
    $mode = $env:CAIRN_TEST_REPLACE_AFTER
    if ($mode -eq 'unregistered') { return [IntPtr]1 }
    if ($mode -eq 'late-job' -and [JourneyJob]::opens -gt 1 -and
        !([IO.File]::ReadAllText($env:CAIRN_TEST_WRITES).Contains('stop'))) { return [IntPtr]1 }
    return [IntPtr]::Zero
  }
  static [uint32] ActiveProcesses([IntPtr]$handle) {
    Add-Content -LiteralPath $env:CAIRN_TEST_WRITES -Value 'query'
    return 1
  }
  static [uint32] TerminateAndWait([IntPtr]$handle) {
    Add-Content -LiteralPath $env:CAIRN_TEST_WRITES -Value 'drain'
    return 0
  }
  static [bool] CloseHandle([IntPtr]$handle) { return $true }
}
`;
  const fixture = `
$state = 'Ready'; $present = $env:CAIRN_TEST_REPLACE_AFTER -ne 'unregistered'; $xml = $env:CAIRN_TEST_TASK_XML
function Get-ScheduledTask {
  if ($script:present) { [pscustomobject]@{ TaskPath = '\\'; TaskName = $env:CAIRN_TEST_TASK_NAME; State = $script:state } }
}
function Export-ScheduledTask { $script:xml }
function Record-Write($step) {
  Add-Content -LiteralPath $env:CAIRN_TEST_WRITES -Value $step
  if ($env:CAIRN_TEST_REPLACE_AFTER -eq $step) {
    if ($step -eq 'unregister') { [IO.File]::WriteAllText($owner.path, 'replacement') }
    else { $script:xml = $script:xml.Replace('run relay', 'other arguments') }
  }
}
function Disable-ScheduledTask {
  $script:state = if ($env:CAIRN_TEST_REPLACE_AFTER -eq 'queued') { 'Queued' } else { 'Running' }
  Record-Write 'disable'
}
function Stop-ScheduledTask { $script:state = 'Disabled'; Record-Write 'stop' }
function Unregister-ScheduledTask { $script:present = $false; Record-Write 'unregister' }
if ($env:CAIRN_TEST_REPLACE_AFTER -eq 'inspect' -and $env:CAIRN_JOURNEY_SERVICE_OWNER) {
  $xml = $xml.Replace('run relay', 'other arguments')
}
`;
  try {
    for (const replaceAfter of ["inspect", "disable", "queued", "stop", "unregister", "late-job", "unregistered", "never"]) {
      await writeFile(receipts, "");
      const runner: Command = async (file, args, signal, env) => {
        if (!args.at(-1)!.includes("Export-ScheduledTask")) return ok("0");
        const script = args.at(-1)!.replace(jobApi, () => fixtureJob);
        const result = await command(file, [...args.slice(0, -1), fixture + script], signal, {
          ...process.env, ...env, CAIRN_TEST_TASK_XML: xml, CAIRN_TEST_TASK_NAME: fixtureName,
          CAIRN_TEST_WRITES: receipts, CAIRN_TEST_REPLACE_AFTER: replaceAfter,
        });
        // The fixture child resets its fake registration on every invocation.
        return !env && (await readFile(receipts, "utf8")).includes("unregister") ? ok("ABSENT") : result;
      };
      const service = gatewaySupervisor("win32", directory, runner);
      const path = service.definitionPath(fixtureName);
      await writeFile(path, "\ufeffowned");
      const initial = await service.inspect(fixtureName, context.signal);
      const saved = { pending: [{ path, text: "owned" }, ...(initial.task ? [{ path: `windows-task:\\${fixtureName}`, text: initial.task }] : [])], recorded: null };
      const removal = service.remove(fixtureName, saved, context.signal);
      const writes = ["disable", "stop", "unregister"];
      if (replaceAfter === "late-job" || replaceAfter === "never") {
        await removal;
        await assert.rejects(readFile(path), { code: "ENOENT" });
        if (replaceAfter === "late-job") writes.splice(2, 0, "drain");
      } else {
        await assert.rejects(removal, /Gateway PowerShell operation failed/u);
        assert.equal(await readFile(path, "utf8"), replaceAfter === "unregister" ? "replacement" : "\ufeffowned");
        writes.splice(replaceAfter === "queued" ? 1 : writes.indexOf(replaceAfter) + 1);
        if (replaceAfter === "unregistered") writes.push("query");
      }
      assert.deepEqual((await readFile(receipts, "utf8")).trim().split(/\s+/u).filter(Boolean), writes);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("native job teardown queries the held handle before claiming zero processes", { skip: process.platform !== "win32" }, async (context) => {
  const result = await supervisorPowerShell(command, `${jobApi}
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ScratchJob {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
}
'@
$name = 'journey-proof-' + [Guid]::NewGuid()
$job = [ScratchJob]::CreateJobObject([IntPtr]::Zero, $name)
$terminateOnly = [ScratchJob]::OpenJobObject(8, $false, $name)
try {
  if ($job -eq [IntPtr]::Zero -or $terminateOnly -eq [IntPtr]::Zero) { throw 'Scratch job setup failed' }
  [JourneyJob]::TerminateAndWait($job)
  try { [JourneyJob]::TerminateAndWait($terminateOnly) } catch {
    if ($_.Exception.InnerException.NativeErrorCode -ne 5) { throw }
    'query denied'
  }
} finally {
  $null = [JourneyJob]::CloseHandle($terminateOnly)
  $null = [JourneyJob]::CloseHandle($job)
}`, context.signal);
  assert.equal(result.replaceAll("\r", ""), "0\nquery denied");
});
