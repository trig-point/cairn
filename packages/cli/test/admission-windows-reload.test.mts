import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveConfigFilePath, resolveRegistryReloadPaths, readSidecarRuntimeDigest } from "@cairn/contract/config";
import { createWindowsConfigWriteOperations, runScript, withSharedPowerShell, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceSpec, type TaskJobReading } from "@cairn/host-service";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { applyRegistryReload } from "../src/admission-reload-client.ts";
import type { AdmissionClock } from "../src/admission-probe.ts";
import { inspectOwnedSidecar, type OwnedSidecar } from "../src/admission-service.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { legacyTaskText } from "./support/windows-task-definitions.mts";
import { refusePublication } from "./support/publication-refusal.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { writeWindowsPrivateFixture } from "./support/windows-private-fixture.mts";
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const hostIndependent = { ...options, skip: process.platform === "win32" ? "Each folder check starts a PowerShell process on Windows; the non-Windows jobs run this case" : false };
const TASK = { kind: "windows-task" as const, taskName: "cairn.sidecar" };
const HOME = "/srv/cairn-host";
const CONFIG_HOME = "/srv/cairn-host/.config";
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const SPEC: ServiceSpec = {
  target: TASK, program: NODE, arguments: ["C:\\cairn-host\\cairn\\packages\\sidecar\\dist\\bin.js"], workingDirectory: HOME, agentCommands: [], run: { kind: "always" },
  environment: { HOME, XDG_CONFIG_HOME: CONFIG_HOME, XDG_STATE_HOME: `${HOME}/.local/state` }, logPath: "C:\\cairn-host\\logs\\sidecar.log",
};
const DEFINITIONS: readonly ServiceDefinition[] = [{ path: "windows-task:\\cairn.sidecar", text: legacyTaskText("C:\\cairn-host\\launchers\\cairn.sidecar.ps1") }, { path: "C:\\cairn-host\\launchers\\cairn.sidecar.ps1", text: "# launcher" }];
const configPath = resolveConfigFilePath({ HOME, XDG_CONFIG_HOME: CONFIG_HOME });
const LAUNCHER = { pid: 5100, parentPid: 900, executablePath: POWERSHELL, commandLine: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${DEFINITIONS[1]!.path}"` };
const SIDECAR = { pid: 5200, parentPid: 5100, executablePath: NODE, commandLine: `"${NODE}" ${SPEC.arguments[0]!}` };

function manager(state: { loaded: boolean; running: boolean }): ServiceManager {
  return {
    render: () => Promise.resolve({ status: "rendered", name: TASK.taskName, definitions: DEFINITIONS }),
    inspect: (): Promise<ServiceInspection> => Promise.resolve({ status: "present", name: TASK.taskName, definitions: DEFINITIONS, ...state }),
    register: () => Promise.reject(new Error("unexpected register")),
    replace: () => Promise.reject(new Error("unexpected replace")),
    remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
}

function inspectWith(state: { loaded: boolean; running: boolean }, reading: TaskJobReading, read: string[] = []): Promise<OwnedSidecar> {
  return inspectOwnedSidecar(manager(state), { target: TASK, definitions: DEFINITIONS }, configPath, undefined, SPEC, (taskName) => { read.push(taskName); return Promise.resolve(reading); });
}

void test("a running Windows sidecar's pid is the node process its task's launcher started", async () => {
  const read: string[] = [];
  const owned = await inspectWith({ loaded: true, running: true }, { job: "present", processes: [LAUNCHER, SIDECAR] }, read);
  assert.deepEqual(read, [TASK.taskName]);
  assert.equal(owned.pid, 5200);
  assert.equal(owned.processFree, false);
});

void test("a running Windows sidecar whose job shows no single program process is unconfirmed, never a pass", async () => {
  for (const reading of [
    { job: "absent" },
    { job: "present", processes: [] },
    { job: "present", processes: [LAUNCHER] },
    { job: "present", processes: [LAUNCHER, { ...SIDECAR, executablePath: "C:\\Tools\\other.exe" }] },
    { job: "present", processes: [LAUNCHER, SIDECAR, { ...SIDECAR, pid: 5201 }] },
    // The reviewer's case: the sidecar 5200 exited, and its helper 5300 left a node child 5400.
    { job: "present", processes: [LAUNCHER, { pid: 5300, parentPid: 5200, executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd /c helper" }, { ...SIDECAR, pid: 5400, parentPid: 5300 }] },
    // The program under a launcher for some other script.
    { job: "present", processes: [{ ...LAUNCHER, commandLine: LAUNCHER.commandLine.replace("cairn.sidecar.ps1", "cairn.connector.ps1") }, SIDECAR] },
  ] satisfies TaskJobReading[]) {
    await assert.rejects(inspectWith({ loaded: true, running: true }, reading), { message: "running service process unconfirmed" }, JSON.stringify(reading));
  }
  await assert.rejects(inspectWith({ loaded: true, running: true }, { failure: { step: "list-job", message: "access denied" } }), { message: "process inventory unconfirmed" });
});

void test("Windows recovery confirms a stopped sidecar only when no process holds its job", async () => {
  const stopped = { loaded: false, running: false };
  const free = await inspectWith(stopped, { job: "absent" });
  assert.equal(free.processFree, true);
  assert.equal(free.pid, undefined);
  for (const reading of [
    { job: "present", processes: [LAUNCHER] },
    { job: "present", processes: [LAUNCHER, SIDECAR] },
    { job: "present", processes: [] },
  ] satisfies TaskJobReading[]) {
    assert.equal((await inspectWith(stopped, reading)).processFree, false, JSON.stringify(reading));
  }
  await assert.rejects(inspectWith(stopped, { failure: { step: "list-job", message: "access denied" } }), { message: "process inventory unconfirmed" });
});

async function reloadWorld(run: (world: { root: string; repositoryRoot: string; service: OwnedSidecar }) => Promise<void>, privateRoot = true): Promise<void> {
  const root = await realpath(await (privateRoot ? privateTempDirectory : mkdtemp)(join(tmpdir(), "windows-reload-")));
  try {
    const repositoryRoot = join(root, "release");
    const runtime = join(repositoryRoot, "packages", "sidecar", "dist");
    await mkdir(runtime, { recursive: true });
    await writeFile(join(runtime, "bin.js"), "fixture runtime\n");
    await writeFile(join(runtime, "..", "package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "./dist/bin.js" } }));
    await mkdir(join(repositoryRoot, "apps", "web", "dist"), { recursive: true });
    await writeFile(join(repositoryRoot, "apps", "web", "dist", "index.html"), "<!doctype html>\n");
    const service: OwnedSidecar = { target: TASK, definitions: DEFINITIONS, environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
      programArguments: [NODE, join(runtime, "bin.js")], loaded: true, running: true, processFree: false, pid: 5200 };
    await run({ root, repositoryRoot, service });
  } finally { await rm(root, { recursive: true, force: true }); }
}

/** Plays the sidecar: on the first wait it answers the request admit wrote, echoing the pid it carries. */
function answeringClock(paths: ReturnType<typeof resolveRegistryReloadPaths>, seen: unknown[]): AdmissionClock {
  let current = 0;
  return { now: () => current, schedule: () => () => {}, wait: async (milliseconds) => {
    if (seen.length === 0) {
      const request = JSON.parse(await readFile(paths.requestPath, "utf8")) as Record<string, unknown>;
      seen.push(request);
      const text = `${JSON.stringify({ ...request, outcome: "applied" })}\n`;
      if (process.platform === "win32") await writeWindowsPrivateFixture(paths.resultPath, text);
      else await writeFile(paths.resultPath, text, { mode: 0o600 });
    }
    current += milliseconds;
  } };
}

void test("a Windows reload binds the request to the job's sidecar pid, sends nothing, and confirms the matching result", options, () => withSharedPowerShell(() => reloadWorld(async ({ repositoryRoot, service }) => {
  const attemptId = randomUUID();
  const configDigest = randomBytes(32).toString("hex");
  const paths = resolveRegistryReloadPaths(service.environment, attemptId);
  const writer = process.platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  await writer?.createPrivateDirectory(paths.directory);
  const seen: unknown[] = [];
  const commands: string[] = [];
  const outcome = await applyRegistryReload({ service, repositoryRoot, attemptId, configDigest, clock: answeringClock(paths, seen), deadline: 60_000,
    ...(writer === undefined ? {} : { writeOperations: writer }),
    inspect: () => Promise.resolve(service), command: (program) => { commands.push(program); return Promise.resolve({ code: 0, stdout: "" }); } });
  assert.equal(outcome, "applied");
  assert.deepEqual(seen, [{ version: 1, attemptId, configDigest, pid: 5200, releaseDigest: readSidecarRuntimeDigest(repositoryRoot) }]);
  assert.deepEqual(commands, []);
})));

void test("reload waits a full minute after a slow request write", hostIndependent, () => reloadWorld(async ({ repositoryRoot, service }) => {
  const attemptId = randomUUID();
  const paths = resolveRegistryReloadPaths(service.environment, attemptId);
  let now = 0;
  let publishedAt: number | undefined;
  const outcome = await applyRegistryReload({ service, repositoryRoot, attemptId, configDigest: randomBytes(32).toString("hex"),
    lockStarted: 0, publicationDeadline: 120_000, deadline: 180_000, inspect: () => Promise.resolve(service),
    clock: { now: () => now, schedule: () => () => {}, wait: async () => {
      assert.notEqual(publishedAt, undefined);
      assert.equal(now, publishedAt, "the receipt should be read on the next poll");
      now = publishedAt! + 59_500;
      const request = JSON.parse(await readFile(paths.requestPath, "utf8")) as Record<string, unknown>;
      await writeFile(paths.resultPath, `${JSON.stringify({ ...request, outcome: "applied" })}\n`, { mode: 0o600 });
    } },
    writeOperations: { ...nodeConfigWriteOperations, writeNewFile: async (path, text) => {
      now += 109_000;
      await nodeConfigWriteOperations.writeNewFile(path, text);
    }, commitReplacing: async (temporary, target) => {
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
      publishedAt = now;
    } },
  });
  assert.equal(outcome, "applied");
  assert.equal(now - publishedAt!, 59_500);
}));

async function assertPublicationStopsAt(steps: string[], privateRoot: boolean): Promise<void> {
  for (const step of steps) {
    await reloadWorld(async ({ repositoryRoot, service }) => {
      const attemptId = randomUUID();
      const paths = resolveRegistryReloadPaths(service.environment, attemptId);
      if (step === "root qualification") {
        await mkdir(join(paths.root, ".."), { recursive: true, mode: 0o700 });
        await writeFile(paths.root, "not a directory");
      }
      if (step === "folder creation") {
        await mkdir(paths.root, { recursive: true, mode: 0o700 });
        await writeFile(paths.directory, "not a directory");
      }
      let now = 9_000;
      let expire: (() => void) | undefined;
      let startedAfterExpiry = false;
      const outcome = await applyRegistryReload({ service, repositoryRoot, attemptId, configDigest: randomBytes(32).toString("hex"),
        lockStarted: 2_000, publicationDeadline: step === "time already spent" ? now : 10_000, deadline: 70_000,
        inspect: () => assert.fail("must not inspect"),
        clock: { now: () => now, schedule: callback => { expire = callback; return () => {}; }, wait: () => assert.fail("must not poll") },
        writeOperations: { ...nodeConfigWriteOperations, writeNewFile: async (path, text) => {
          if (step === "request write") throw new Error(repositoryRoot);
          await nodeConfigWriteOperations.writeNewFile(path, text);
          now = 10_000;
          expire!();
          await runScript(() => {
            startedAfterExpiry = true;
            return Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
          }, "publication-fixture", "Emit @{}");
        } },
      });
      const reason = step === "expired during write" ? "time already spent (8s under lock)" : `${step} (7s under lock)`;
      assert.deepEqual(outcome, { reason: `reload stopped before request: ${reason}` }, step);
      assert.equal(startedAfterExpiry, false, "the write helper must see the publication deadline");
      await assert.rejects(readFile(paths.requestPath), { code: step === "root qualification" && process.platform !== "win32" ? "ENOTDIR" : "ENOENT" });
    }, privateRoot);
  }
}

void test("reload reports the step that stopped request publication", options, () => assertPublicationStopsAt(["time already spent", "root qualification"], false));

void test("reload reports the step that stopped request publication once its folders are qualified", hostIndependent, () => assertPublicationStopsAt(["folder creation", "request write", "expired during write"], true));

void test("a refused or unconfirmed request write keeps its outcome and signals nothing", hostIndependent, async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await reloadWorld(async ({ repositoryRoot, service }) => {
    const attemptId = randomUUID();
    const { requestPath } = resolveRegistryReloadPaths(service.environment, attemptId);
    const result = await applyRegistryReload({ service, repositoryRoot, attemptId, configDigest: randomBytes(32).toString("hex"),
      lockStarted: 2_000, publicationDeadline: 10_000, deadline: 70_000, inspect: () => assert.fail("must not inspect"),
      command: () => assert.fail("must not signal"),
      clock: { now: () => 9_000, schedule: () => () => {}, wait: () => assert.fail("must not poll") },
      writeOperations: refusePublication(requestPath, outcome) });
    assert.deepEqual(result, { reason: `reload stopped before request: request write (7s under lock): ${outcome}: move at ${requestPath}`, publication: outcome });
    assert.equal(await readFile(requestPath).then(() => true, () => false), outcome === "unconfirmed");
  }, true);
});

void test("a Windows reload whose sidecar pid changed before confirmation is unconfirmed", hostIndependent, () => reloadWorld(async ({ repositoryRoot, service }) => {
  const attemptId = randomUUID();
  const paths = resolveRegistryReloadPaths(service.environment, attemptId);
  const outcome = await applyRegistryReload({ service, repositoryRoot, attemptId, configDigest: randomBytes(32).toString("hex"), clock: answeringClock(paths, []), deadline: 60_000,
    inspect: () => Promise.resolve({ ...service, pid: 5300 }) });
  assert.equal(outcome, "unconfirmed");
}));

void test("the macOS reload still sends SIGHUP to the launchd job and binds the request to its pid", hostIndependent, () => reloadWorld(async ({ repositoryRoot, service }) => {
  const mac: OwnedSidecar = { ...service, target: { kind: "launchd", label: "cairn.sidecar" }, pid: 12345 };
  const attemptId = randomUUID();
  const paths = resolveRegistryReloadPaths(mac.environment, attemptId);
  const seen: unknown[] = [];
  const signals: string[][] = [];
  const outcome = await applyRegistryReload({ service: mac, repositoryRoot, attemptId, configDigest: randomBytes(32).toString("hex"), clock: answeringClock(paths, seen), deadline: 60_000,
    inspect: () => Promise.resolve(mac), command: (program, argumentsList) => { signals.push([program, ...argumentsList]); return Promise.resolve({ code: 0, stdout: "" }); } });
  assert.equal(outcome, "applied");
  assert.deepEqual(signals, [["launchctl", "kill", "SIGHUP", `gui/${process.getuid?.()}/cairn.sidecar`]]);
  assert.equal((seen[0] as { pid: number }).pid, 12345);
}));

const ENABLED_XML = DEFINITIONS[0]!.text;
const DISABLED_XML = ENABLED_XML.replace(`Task/Settings/Enabled=${Buffer.from("true").toString("base64")}`, `Task/Settings/Enabled=${Buffer.from("false").toString("base64")}`);
const REGISTERED: readonly ServiceDefinition[] = [{ path: "windows-task:\\cairn.sidecar", text: ENABLED_XML }, DEFINITIONS[1]!];

function stoppedManager(live: readonly ServiceDefinition[]): ServiceManager {
  return { ...manager({ loaded: false, running: false }), render: () => Promise.resolve({ status: "rendered", name: TASK.taskName, definitions: REGISTERED }),
    inspect: () => Promise.resolve({ status: "present", name: TASK.taskName, definitions: live, loaded: false, running: false }) };
}

void test("a sidecar stopped with the operator's stop command still matches its record, so recovery reads its job", async () => {
  const live = [{ ...REGISTERED[0]!, text: DISABLED_XML }, REGISTERED[1]!];
  const owned = await inspectOwnedSidecar(stoppedManager(live), { target: TASK, definitions: REGISTERED }, configPath, undefined, SPEC, () => Promise.resolve({ job: "absent" }));
  assert.deepEqual({ loaded: owned.loaded, running: owned.running, processFree: owned.processFree, pid: owned.pid }, { loaded: false, running: false, processFree: true, pid: undefined });
  assert.deepEqual(owned.definitions, REGISTERED);
});

void test("a stopped sidecar whose task differs in anything but being disabled still refuses", async () => {
  const live = [{ ...REGISTERED[0]!, text: `${DISABLED_XML}\nTask/Settings/Hidden=${Buffer.from("true").toString("base64")}` }, REGISTERED[1]!];
  await assert.rejects(inspectOwnedSidecar(stoppedManager(live), { target: TASK, definitions: REGISTERED }, configPath, undefined, SPEC, () => Promise.resolve({ job: "absent" })), { message: "service definition changed or unreadable" });
});

void test("a sidecar spec that names the release link owns the node process running the real release the launcher resolved", async () => {
  const releases = "C:\\cairn-host\\releases";
  const linked: ServiceSpec = { ...SPEC, releaseLink: `${releases}\\current`, arguments: [`${releases}\\current\\packages\\sidecar\\dist\\bin.js`] };
  const real = { ...SIDECAR, commandLine: `"${NODE}" ${releases}\\cairn-${"a".repeat(40)}\\packages\\sidecar\\dist\\bin.js` };
  const inspect = (spec: ServiceSpec) => inspectOwnedSidecar(manager({ loaded: true, running: true }), { target: TASK, definitions: DEFINITIONS }, configPath, undefined, spec,
    () => Promise.resolve({ job: "present", processes: [LAUNCHER, real] }));
  assert.equal((await inspect(linked)).pid, 5200);
  await assert.rejects(inspect({ ...SPEC, arguments: linked.arguments }), { message: "running service process unconfirmed" });
});

void test("a running Windows sidecar records the arguments its process really started with", async () => {
  const owned = await inspectWith({ loaded: true, running: true }, { job: "present", processes: [LAUNCHER, SIDECAR] });
  assert.deepEqual(owned.runningProgramArguments, [NODE, SPEC.arguments[0]]);
  const stopped = await inspectWith({ loaded: false, running: false }, { job: "absent" });
  assert.equal(stopped.runningProgramArguments, undefined);
});
