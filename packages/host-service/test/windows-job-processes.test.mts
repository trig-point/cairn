// These two imports come first: the first points home and state variables at scratch, the second fails the file if it did not.
import { isolatedHome } from "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { enabledTaskDefinitions, readTaskJobProcesses, taskProgramProcessId, windowsCommandLineArguments, type TaskJobReading } from "../src/index.ts";
import type { ToolRun } from "../src/launchd.ts";

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const SCHEDULER_PARENT_PID = 912;
const LAUNCHER_PATH = "C:\\cairn-host\\state\\launchers\\cairn.sidecar.ps1";
const ENTRY = "C:\\cairn-host\\cairn\\packages\\sidecar\\dist\\bin.js";
const PROGRAM = { launcherPath: LAUNCHER_PATH, program: NODE, arguments: [ENTRY] };
// Command lines as Win32_Process reports them for the task action and the launcher's `& $program @programArguments`.
const LAUNCHER = { pid: 5100, parentPid: SCHEDULER_PARENT_PID, executablePath: POWERSHELL, commandLine: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${LAUNCHER_PATH}"` };
const SIDECAR = { pid: 5200, parentPid: 5100, executablePath: NODE, commandLine: `"${NODE}" ${ENTRY}` };

function answering(answer: unknown, capture: (script: string) => void = () => undefined) {
  return (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    capture(readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\r\n`, stderr: "" });
  };
}

void test("a job no process holds reads as absent", async () => {
  assert.deepEqual(await readTaskJobProcesses("cairn-host.sidecar", answering({ status: "read", job: "absent" })), { job: "absent" });
});

void test("a process that joined or left between the two listings is not reported", async () => {
  const reading = await readTaskJobProcesses("cairn-host.sidecar", answering({ status: "read", job: "present", first: [5100, 5200, 5300], second: [5100, 5200, 5400], processes: [LAUNCHER, SIDECAR, { pid: 5300, parentPid: 5200, executablePath: "C:\\git.exe", commandLine: "git status" }] }));
  assert.deepEqual(reading, { job: "present", processes: [LAUNCHER, SIDECAR] });
});

void test("a task name that is not plain is refused without running PowerShell", async () => {
  let ran = false;
  const reading = await readTaskJobProcesses("cairn host'; Stop-Computer", () => { ran = true; return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }); });
  assert.ok("failure" in reading);
  assert.equal(ran, false);
});

void test("the program's pid is the launcher's one child running the program and its arguments", () => {
  assert.equal(taskProgramProcessId({ job: "present", processes: [LAUNCHER, SIDECAR] }, PROGRAM), 5200);
  assert.equal(taskProgramProcessId({ job: "present", processes: [LAUNCHER, { ...SIDECAR, executablePath: NODE.toUpperCase() }] }, PROGRAM), 5200);
  const withDescendants = [LAUNCHER, SIDECAR, { pid: 5300, parentPid: 5200, executablePath: NODE, commandLine: `"${NODE}" worker.js` }, { pid: 5400, parentPid: 5200, executablePath: "C:\\Program Files\\Git\\cmd\\git.exe", commandLine: "git status" }];
  assert.equal(taskProgramProcessId({ job: "present", processes: withDescendants }, PROGRAM), 5200);
  // Orphans an earlier sidecar left behind are roots too, but none of them is the launcher.
  const restartedBesideOrphans = [LAUNCHER, { ...SIDECAR, pid: 5201 }, { pid: 5300, parentPid: 5200, executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd /c helper" }];
  assert.equal(taskProgramProcessId({ job: "present", processes: restartedBesideOrphans }, PROGRAM), 5201);
});

void test("an absent, empty, unread or foreign job, or any other shape, reads as no pid", () => {
  const readings: readonly TaskJobReading[] = [
    { job: "absent" },
    { job: "present", processes: [] },
    { failure: { step: "read-job-processes", message: "access denied" } },
    // The launcher between restarts: no program process yet.
    { job: "present", processes: [LAUNCHER] },
    // Another program under the launcher.
    { job: "present", processes: [LAUNCHER, { ...SIDECAR, executablePath: "C:\\Tools\\other.exe" }] },
    // The program with other arguments.
    { job: "present", processes: [LAUNCHER, { ...SIDECAR, commandLine: `"${NODE}" C:\\elsewhere\\bin.js` }] },
    { job: "present", processes: [LAUNCHER, { ...SIDECAR, commandLine: `"${NODE}" ${ENTRY} --extra` }] },
    // The program with no launcher in the job.
    { job: "present", processes: [{ ...SIDECAR, parentPid: 4000 }] },
    // A PowerShell root that runs another task's launcher.
    { job: "present", processes: [{ ...LAUNCHER, commandLine: LAUNCHER.commandLine.replace("cairn.sidecar.ps1", "cairn.connector.ps1") }, SIDECAR] },
    // Two launchers.
    { job: "present", processes: [LAUNCHER, { ...LAUNCHER, pid: 5101 }, SIDECAR] },
    // A launcher that is not PowerShell.
    { job: "present", processes: [{ ...LAUNCHER, executablePath: "C:\\Tools\\shell.exe" }, SIDECAR] },
    // Only a grandchild runs the program.
    { job: "present", processes: [LAUNCHER, { pid: 5150, parentPid: 5100, executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd /c start" }, { ...SIDECAR, parentPid: 5150 }] },
    // Two program processes under the launcher.
    { job: "present", processes: [LAUNCHER, SIDECAR, { ...SIDECAR, pid: 5201 }] },
    // The program beside another child of the launcher.
    { job: "present", processes: [LAUNCHER, SIDECAR, { pid: 5250, parentPid: 5100, executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd" }] },
  ];
  for (const reading of readings) assert.equal(taskProgramProcessId(reading, PROGRAM), undefined, JSON.stringify(reading));
});

void test("command lines split the way Windows splits them", () => {
  assert.deepEqual(windowsCommandLineArguments(`"C:\\Program Files\\nodejs\\node.exe" C:\\a\\bin.js`), ["C:\\Program Files\\nodejs\\node.exe", "C:\\a\\bin.js"]);
  assert.deepEqual(windowsCommandLineArguments(`node.exe  "C:\\with space\\bin.js"\targ`), ["node.exe", "C:\\with space\\bin.js", "arg"]);
  assert.deepEqual(windowsCommandLineArguments(`node.exe a\\\\"b c" d\\"e`), ["node.exe", "a\\b c", 'd"e']);
  assert.deepEqual(windowsCommandLineArguments(`node.exe C:\\dir\\ x`), ["node.exe", "C:\\dir\\", "x"]);
  assert.deepEqual(windowsCommandLineArguments(`"C:\\odd\\"path x`), ["C:\\odd\\", "path", "x"]);
  assert.deepEqual(windowsCommandLineArguments(""), []);
});

const ENABLED_LINE = `Task/Settings/Enabled=${Buffer.from("true").toString("base64")}`;
const DISABLED_LINE = `Task/Settings/Enabled=${Buffer.from("false").toString("base64")}`;
const normalized = (enabledLine: string) => [`Task/Actions/Exec/Command=${Buffer.from("powershell.exe").toString("base64")}`, enabledLine, `Task/Settings/Hidden=${Buffer.from("false").toString("base64")}`].join("\n");
const LAUNCHER_DEFINITION = { path: "C:\\cairn\\launchers\\cairn.sidecar.ps1", text: `# ${DISABLED_LINE}` };

void test("a disabled task's definitions read as the enabled definitions they were registered as", () => {
  const disabled = [{ path: "windows-task:\\cairn.sidecar", text: normalized(DISABLED_LINE) }, LAUNCHER_DEFINITION];
  assert.deepEqual(enabledTaskDefinitions(disabled), [{ path: "windows-task:\\cairn.sidecar", text: normalized(ENABLED_LINE) }, LAUNCHER_DEFINITION]);
});

void test("a job member left undescribed fails the read instead of being dropped", async () => {
  // The reviewer's case: both listings hold 5100, 5101 and 5200, but only 5100 and 5200 are described.
  const reading = await readTaskJobProcesses("cairn-host.sidecar", answering({ status: "read", job: "present", first: [5100, 5101, 5200], second: [5100, 5101, 5200], processes: [LAUNCHER, SIDECAR] }));
  assert.ok("failure" in reading, JSON.stringify(reading));
});

void test("each job member carries its start time, and a start time that is not text fails the read", async () => {
  let script = "";
  const started = { ...SIDECAR, createdAt: "2026-12-12T10:00:00.0000000Z" };
  const reading = await readTaskJobProcesses("cairn-host.sidecar", answering({ status: "read", job: "present", first: [5100, 5200], second: [5100, 5200], processes: [LAUNCHER, started] }, (text) => { script = text; }));
  assert.deepEqual(reading, { job: "present", processes: [LAUNCHER, started] });
  assert.match(script, /createdAt = .*CreationDate\.ToUniversalTime\(\)\.ToString\('o'\)/u);
  const malformed = await readTaskJobProcesses("cairn-host.sidecar", answering({ status: "read", job: "present", first: [5200], second: [5200], processes: [{ ...SIDECAR, createdAt: 5 }] }));
  assert.ok("failure" in malformed, JSON.stringify(malformed));
});

void test("every home and state variable of this test process points into its scratch home", () => {
  for (const name of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[name] ?? ""), `${name} is ${String(process.env[name])}`);
});
