import assert from "node:assert/strict";
import test from "node:test";
import { createWindowsTaskServiceManager, windowsTaskHostPath, type ServiceResult, type ServiceSpec } from "../src/index.ts";
import type { TaskHostWrite } from "../src/windows-task-host-file.ts";
import { answerOf, as, capture, replay as tool, said, withAnswer, type Capture } from "./support/windows-task-replay.mts";

const DIGEST = "ab".repeat(32);
const LAUNCHERS = "D:\\cairn-state\\launchers";
const NAME = "cai3087-host";
const LAUNCHER = `${LAUNCHERS}\\${NAME}.ps1`;
const HOST_PATH = windowsTaskHostPath(DIGEST, LAUNCHERS);
const HOST_ACTION = `${HOST_PATH} "${LAUNCHER}"`;

const spec = (overrides: Partial<ServiceSpec> = {}): ServiceSpec => ({
  target: { kind: "windows-task", taskName: NAME }, program: "D:\\node\\node", arguments: ["run"], workingDirectory: "D:\\cairn-state",
  environment: { XDG_STATE_HOME: "D:\\cairn-state\\state" }, agentCommands: [], run: { kind: "always" }, ...overrides,
});

/** The register answer Task Scheduler gives, with the action the host form reads back as. */
const registered = (action = HOST_ACTION): Capture => withAnswer(capture("register-registered"), (answer) => { (answer.task as Record<string, unknown>).actions = [action]; });
const replaced = (action = HOST_ACTION): Capture => withAnswer(capture("replace-replaced"), (answer) => { (answer.task as Record<string, unknown>).actions = [action]; });
const hashed = (digest = DIGEST): Capture => said("host-health", { status: "hashed", digest });
const counted = (count: number): Capture => said("host-references", { status: "counted", count });
const registerFailed = said("register", { status: "failed", step: "register", message: "denied", launcherWritten: true, registered: false, started: false }, 1);
const cleaned = said("unregister", { status: "cleaned", taskRemains: false, launcherRemains: false });

function world(write: Partial<TaskHostWrite> | Error = { created: true }, removal: "removed" | "kept" = "removed", older: readonly string[] = []) {
  const events: string[] = [];
  const taskHost = { digest: DIGEST, files: {
    write: (path: string) => { events.push(`write ${path}`); return write instanceof Error ? Promise.reject(write) : Promise.resolve({ created: true, ...write }); },
    remove: (path: string) => { events.push(`remove ${path}`); return Promise.resolve(removal); },
    candidates: () => Promise.resolve(older),
  } };
  return { events, taskHost };
}

const manager = (runTool: ReturnType<typeof tool>["runTool"], taskHost?: ReturnType<typeof world>["taskHost"] | null) =>
  createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: LAUNCHERS, runTool, ...(taskHost === undefined ? {} : { taskHost }) });
const xmlOf = (script: string): string => Buffer.from(/UTF8.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)\.Replace/u.exec(script)![1]!, "base64").toString("utf8");

void test("a host-form register writes the host first, reads the exact action back and hashes the file", async () => {
  const { events, taskHost } = world({ created: true, alteredAside: `${HOST_PATH}.altered-x` });
  const steps = tool(registered(), hashed());
  const result = await manager(steps.runTool, taskHost).register(spec());
  assert.deepEqual(events, [`write ${HOST_PATH}`]);
  assert.deepEqual(steps.operations(), ["register", "host-health"]);
  assert.equal(result.outcome, "registered");
  assert.equal(result.outcome === "registered" ? result.hostAlteredAside : undefined, `${HOST_PATH}.altered-x`);
  const xml = xmlOf(steps.calls[0]!.script);
  assert.ok(xml.includes(`<Command>${HOST_PATH}</Command><Arguments>&quot;${LAUNCHER}&quot;</Arguments>`), xml);
});

void test("a registration that reads back the previous action, or no exact action, is a failure", async () => {
  const wrong = await manager(tool(registered("D:\\other\\tool -File x"), hashed()).runTool, world().taskHost).register(spec());
  assert.ok(wrong.outcome === "failed" && /not exactly/u.test(wrong.message), JSON.stringify(wrong));
  const twice = withAnswer(registered(), (answer) => { (answer.task as Record<string, unknown>).actions = [HOST_ACTION, HOST_ACTION]; });
  const two = await manager(tool(twice, hashed()).runTool, world().taskHost).register(spec());
  assert.ok(two.outcome === "failed" && /not exactly/u.test(two.message), JSON.stringify(two));
});

void test("a failed register removes a host it wrote when no task uses it", async () => {
  const { events, taskHost } = world();
  const steps = tool(registerFailed, cleaned, counted(0));
  const result = await manager(steps.runTool, taskHost).register(spec());
  assert.ok(result.outcome === "failed" && result.message.endsWith("nothing was left behind"), JSON.stringify(result));
  assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${HOST_PATH}`]);
});

void test("a failed register keeps and names a host a task uses, a host it cannot delete, and leaves a reused host alone", async () => {
  const used = world();
  const usedResult: ServiceResult = await manager(tool(registerFailed, cleaned, counted(1)).runTool, used.taskHost).register(spec());
  assert.ok(usedResult.outcome === "failed" && usedResult.message.includes(`kept ${HOST_PATH}: a task still uses it`), JSON.stringify(usedResult));
  assert.deepEqual(used.events, [`write ${HOST_PATH}`]);

  const held = world({ created: true }, "kept");
  const heldResult = await manager(tool(registerFailed, cleaned, counted(0)).runTool, held.taskHost).register(spec());
  assert.ok(heldResult.outcome === "failed" && heldResult.message.includes(`kept ${HOST_PATH}: it is in use`), JSON.stringify(heldResult));

  const reused = world({ created: false });
  const reusedSteps = tool(registerFailed, cleaned);
  const reusedResult = await manager(reusedSteps.runTool, reused.taskHost).register(spec());
  assert.ok(reusedResult.outcome === "failed" && reusedResult.message.endsWith("nothing was left behind"));
  assert.deepEqual(reused.events, [`write ${HOST_PATH}`]);
  assert.ok(!reusedSteps.operations().includes("host-references"));
});

void test("registering a name that exists removes the host this call wrote", async () => {
  const { events, taskHost } = world();
  const result = await manager(tool(capture("register-exists"), counted(0)).runTool, taskHost).register(spec());
  assert.ok(result.outcome === "refused" && result.reason === "already-registered");
  assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${HOST_PATH}`]);
});

void test("a host file that cannot be written stops before any script runs", async () => {
  const steps = tool();
  const result = await manager(steps.runTool, world(new Error("disk full")).taskHost).register(spec());
  assert.ok(result.outcome === "failed" && result.step === "write-host" && result.message.includes("disk full"), JSON.stringify(result));
  assert.deepEqual(steps.operations(), []);
});

void test("a replace writes the host after reading the previous task, and reports a renamed-aside file", async () => {
  const { events, taskHost } = world({ created: true, alteredAside: `${HOST_PATH}.altered-y` });
  const steps = tool(capture("replace-read"), capture("disable-disabled"), capture("stop-job-ended"), replaced(), hashed());
  const result = await manager(steps.runTool, taskHost).replace(spec());
  assert.equal(result.outcome, "replaced");
  assert.equal(result.outcome === "replaced" ? result.hostAlteredAside : undefined, `${HOST_PATH}.altered-y`);
  assert.deepEqual(steps.operations(), ["replace-read", "disable", "stop-job", "replace-install", "host-health"]);
  assert.deepEqual(events, [`write ${HOST_PATH}`]);
});

void test("a replace that fails after the host is written restores the previous task and removes the new host", async () => {
  // Only a task that was running is started again by the restore.
  for (const wasRunning of [true, false]) {
    const { events, taskHost } = world();
    const read = withAnswer(capture("replace-read"), (answer) => { answer.wasRunning = wasRunning; });
    const install = as(capture("powershell-error"), "replace-install");
    const restored = said("replace-restore", { status: "restored", enabled: answerOf(capture("replace-read")).wasEnabled });
    const steps = tool(read, capture("disable-disabled"), capture("stop-job-ended"), install, capture("disable-disabled"), capture("stop-job-ended"), restored, counted(0));
    const result = await manager(steps.runTool, taskHost).replace(spec());
    assert.ok(result.outcome === "failed" && result.previousJob === "restored", JSON.stringify(result));
    assert.equal(result.previousStarted, wasRunning ? true : undefined);
    assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${HOST_PATH}`]);
  }
});

const OLD_ONE = windowsTaskHostPath("cd".repeat(32), LAUNCHERS);
const OLD_TWO = windowsTaskHostPath("ef".repeat(32), LAUNCHERS);
const listed = (...paths: string[]): Capture => said("host-references", { status: "listed", paths });

void test("a register deletes older host files no task names, and reports the ones it keeps", async () => {
  const { events, taskHost } = world({ created: true }, "removed", [OLD_ONE, OLD_TWO]);
  const result = await manager(tool(registered(), hashed(), listed(OLD_TWO.toUpperCase())).runTool, taskHost).register(spec());
  assert.ok(result.outcome === "registered", JSON.stringify(result));
  assert.deepEqual(result.hostCleanup, { removed: [OLD_ONE], kept: [{ path: OLD_TWO, reason: "a task uses it" }] });
  assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${OLD_ONE}`]);
});

void test("an older host file a running task holds is kept and named, not forced", async () => {
  const { taskHost } = world({ created: true }, "kept", [OLD_ONE]);
  const result = await manager(tool(registered(), hashed(), listed()).runTool, taskHost).register(spec());
  assert.ok(result.outcome === "registered");
  assert.deepEqual(result.hostCleanup, { removed: [], kept: [{ path: OLD_ONE, reason: "it is in use" }] });
});

void test("a cleanup that cannot read the task list keeps every candidate and still succeeds", async () => {
  const { events, taskHost } = world({ created: true }, "removed", [OLD_ONE]);
  const result = await manager(tool(registered(), hashed(), as(capture("powershell-error"), "host-references")).runTool, taskHost).register(spec());
  assert.ok(result.outcome === "registered");
  assert.deepEqual(result.hostCleanup, { removed: [], kept: [{ path: OLD_ONE, reason: "could not tell whether a task uses it" }] });
  assert.deepEqual(events, [`write ${HOST_PATH}`]);
});

void test("a replace deletes the host file the replaced task used once nothing names it", async () => {
  const { events, taskHost } = world({ created: true }, "removed", [OLD_ONE]);
  const steps = tool(capture("replace-read"), capture("disable-disabled"), capture("stop-job-ended"), replaced(), hashed(), listed());
  const result = await manager(steps.runTool, taskHost).replace(spec());
  assert.ok(result.outcome === "replaced");
  assert.deepEqual(result.hostCleanup?.removed, [OLD_ONE]);
  assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${OLD_ONE}`]);
});

void test("a failed replace cleans nothing", async () => {
  const { events, taskHost } = world({ created: true }, "removed", [OLD_ONE]);
  const install = as(capture("powershell-error"), "replace-install");
  const restored = said("replace-restore", { status: "restored", enabled: answerOf(capture("replace-read")).wasEnabled });
  const steps = tool(capture("replace-read"), capture("disable-disabled"), capture("stop-job-ended"), install, capture("disable-disabled"), capture("stop-job-ended"), restored, counted(0));
  const result = await manager(steps.runTool, taskHost).replace(spec());
  assert.ok(result.outcome === "failed");
  assert.ok(!events.includes(`remove ${OLD_ONE}`));
});

void test("a remove deletes host files nothing names, keeps those a sibling task uses, and reports both", async () => {
  const { events, taskHost } = world({ created: true }, "removed", [OLD_ONE, OLD_TWO]);
  const steps = tool(capture("remove-check-present"), capture("disable-disabled"), capture("stop-job-ended"), capture("remove-removed"), listed(OLD_TWO));
  const result = await manager(steps.runTool, taskHost).remove(spec().target);
  assert.ok(result.outcome === "removed", JSON.stringify(result));
  assert.deepEqual(result.hostCleanup, { removed: [OLD_ONE], kept: [{ path: OLD_TWO, reason: "a task uses it" }] });
  assert.deepEqual(events, [`remove ${OLD_ONE}`]);
});

const disabled = capture("disable-disabled");
const ended = capture("stop-job-ended");
const hostProblems = [["altered", hashed("0".repeat(64))], ["missing", said("host-health", { status: "missing" })], ["unreadable", said("host-health", { status: "surprise" })]] as const;

void test("a register whose host check fails is taken back and its host removed", async () => {
  for (const [label, answer] of hostProblems) {
    const { events, taskHost } = world();
    const steps = tool(registered(), answer, disabled, ended, cleaned, counted(0));
    const result = await manager(steps.runTool, taskHost).register(spec());
    assert.ok(result.outcome === "failed" && result.message.includes(`reads back ${label}`) && result.message.endsWith("nothing was left behind"), `${label}: ${JSON.stringify(result)}`);
    assert.deepEqual(steps.operations(), ["register", "host-health", "disable", "stop-job", "unregister", "host-references"], label);
    assert.deepEqual(events, [`write ${HOST_PATH}`, `remove ${HOST_PATH}`], label);
  }
});

void test("a host reference listing that fails keeps the host, and the listing stops on an error instead of skipping it", async () => {
  const { events, taskHost } = world();
  const steps = tool(registerFailed, cleaned, said("host-references", { status: "failed", step: "list-tasks", message: "access denied" }, 1));
  const result = await manager(steps.runTool, taskHost).register(spec());
  assert.ok(result.outcome === "failed" && result.message.includes(`kept ${HOST_PATH}: could not tell whether a task uses it`), JSON.stringify(result));
  assert.deepEqual(events, [`write ${HOST_PATH}`]);
  const script = steps.calls.find((call) => call.operation === "host-references")!.script;
  assert.ok(script.includes("Get-ScheduledTask -ErrorAction Stop") && !script.includes("Get-ScheduledTask -ErrorAction SilentlyContinue"), script);
});

void test("a cleanup that throws reports why it stopped and still lets the operation succeed", async () => {
  const { taskHost } = world();
  const throwing = { ...taskHost, files: { ...taskHost.files, candidates: () => Promise.reject(new Error("the launcher directory cannot be read")) } };
  const removal = tool(capture("remove-check-present"), capture("disable-disabled"), capture("stop-job-ended"), capture("remove-removed"));
  const removed = await manager(removal.runTool, throwing).remove(spec().target);
  assert.ok(removed.outcome === "removed", JSON.stringify(removed));
  assert.deepEqual(removed.hostCleanup, { removed: [], kept: [], unfinished: "the launcher directory cannot be read" });
  const registeredResult = await manager(tool(registered(), hashed()).runTool, throwing).register(spec());
  assert.ok(registeredResult.outcome === "registered" && registeredResult.hostCleanup?.unfinished === "the launcher directory cannot be read");
});

void test("the cleanup listing answers in ASCII and matches a non-ASCII host path decoded from its escapes", async () => {
  const accented = windowsTaskHostPath("cd".repeat(32), ["D:", "Jos\u00e9", "launchers"].join("\\"));
  const { events, taskHost } = world({ created: true }, "removed", [accented]);
  const escaped = { ...said("host-references", { status: "listed", paths: [] }), stdout: `cairn-task-result:{"status":"listed","paths":["${accented.replaceAll("\\", "\\\\").replace("\u00e9", "\\u00e9")}"]}\r\n` };
  const steps = tool(registered(), hashed(), escaped);
  const result = await manager(steps.runTool, taskHost).register(spec());
  assert.ok(result.outcome === "registered", JSON.stringify(result));
  assert.deepEqual(result.hostCleanup, { removed: [], kept: [{ path: accented, reason: "a task uses it" }] });
  assert.deepEqual(events, [`write ${HOST_PATH}`]);
  const script = steps.calls.find((call) => call.operation === "host-references")!.script;
  assert.ok(script.includes("[regex]::Replace($json, '[^\\x00-\\x7F]'"), "the answer escapes every non-ASCII character");
});
