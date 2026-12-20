import assert from "node:assert/strict";
import { tmpdir, userInfo } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import type { ServiceInspection, ServiceManager, ServiceSpec } from "@cairn/host-service";
import { checkSetupReadiness, createSetupReadinessSteps } from "../src/setup-readiness.ts";
import { captureReadinessProgram, createSetupReadinessRuntime, createWslHolderRuntime, dockerServerCheck, wslHolderSpec } from "../src/setup-readiness-runtime.ts";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";
import { legacyTaskText } from "./support/windows-task-definitions.mts";

const context: SetupToolContext = { platform: "darwin", architecture: "arm64", environment: process.env, signal: new AbortController().signal };
const windows: SetupToolContext = { ...context, platform: "win32", architecture: "x64", environment: { USERPROFILE: "C:\\fixture\\user", LOCALAPPDATA: "C:\\fixture\\user\\AppData\\Local", SystemRoot: "C:\\Windows" } };
void test("a stopped Docker daemon asks to start Docker, and only on Linux does a refused socket name the docker group", () => {
  const user = userInfo().username, start = "absent: Start Docker with a running server", refused = "permission denied while trying to connect to the Docker daemon socket";
  for (const [platform, stderr, expected] of [["linux", "WARNING: Error loading config file: config.json: permission denied\nCannot connect to the Docker daemon. Is the docker daemon running?", start],
    ["linux", refused, `conflicting: ${user} cannot use Docker. Add ${user} to the docker group, then sign in again.`], ["darwin", refused, start]] as const) {
    const check = dockerServerCheck({ exitCode: 1, stdout: "", stderr }, "native", platform);
    assert.equal(`${check.state}: ${check.reason}`, expected, `${platform}: ${stderr}`);
  }
});
void test("Docker requires a server version and Windows OpenSSH requires an absolute system directory", async () => {
  for (const stdout of ["", "Docker client 28.0.1", "null", "{}"]) assert.equal(dockerServerCheck({ exitCode: 0, stdout }, "native").state, "unknown");
  assert.equal(dockerServerCheck({ exitCode: 1, stdout: "28.0.1" }, "native").state, "absent");
  assert.deepEqual(dockerServerCheck({ exitCode: 0, stdout: "28.0.1\n" }, "wsl"), { state: "done-and-ours", reason: "Docker server ready", backend: "wsl" });
  for (const SystemRoot of [undefined, "relative"]) {
    const local = { ...windows, environment: { ...windows.environment, SystemRoot } };
    assert.deepEqual(await checkSetupReadiness("openssh", local, createSetupReadinessRuntime(local)), { state: "unknown", reason: "Windows directory missing" });
  }
});

function holderManager() {
  const definitions = [{ path: "windows-task:\\cairn-wsl-holder", text: legacyTaskText("C:\\fixture\\holder.ps1") }, { path: "C:\\fixture\\holder.ps1", text: "owned-launcher" }];
  let reading: ServiceInspection = { status: "absent", name: "cairn-wsl-holder" };
  let registrations = 0;
  let failAfterRegistration = false;
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "rendered", name: "cairn-wsl-holder", definitions }),
    inspect: () => Promise.resolve(reading),
    register: () => {
      registrations += 1;
      reading = { status: "present", name: "cairn-wsl-holder", definitions, loaded: true, running: true };
      if (failAfterRegistration) throw new Error("connection lost");
      return Promise.resolve({ outcome: "registered", name: "cairn-wsl-holder", definitionPath: "fixture", path: "fixture" });
    },
    replace: () => assert.fail("never replace an existing task"), remove: () => assert.fail("never remove an existing task"),
    start: () => assert.fail("never start an existing task"),
  };
  return { manager, definitions, setReading: (value: ServiceInspection) => { reading = value; }, loseReply: () => { failAfterRegistration = true; }, registrations: () => registrations };
}

void test("owned WSL holder checks the launcher and task, reads uncertain registration and skips reruns", async () => {
  const fixture = holderManager();
  fixture.loseReply();
  const holder = createWslHolderRuntime(fixture.manager, wslHolderSpec(windows));
  assert.equal((await holder.holder()).state, "absent");
  await holder.installHolder();
  assert.equal((await holder.holder()).state, "done-and-ours");
  await holder.installHolder();
  assert.equal(fixture.registrations(), 1);
  for (const definitions of [[{ path: "fixture", text: "foreign" }], fixture.definitions.map((definition) => ({ ...definition, text: `${definition.text}-changed` }))]) {
    fixture.setReading({ status: "present", name: "cairn-wsl-holder", definitions, loaded: true, running: true });
    assert.equal((await holder.holder()).state, "conflicting");
    await assert.rejects(holder.installHolder(), /differs/u);
  }
  fixture.setReading({ status: "present", name: "cairn-wsl-holder", definitions: fixture.definitions, loaded: true, running: false });
  assert.equal((await holder.holder()).state, "conflicting");
  fixture.setReading({ status: "unreadable", name: "cairn-wsl-holder", message: "unavailable" });
  assert.equal((await holder.holder()).state, "unknown");
  assert.equal(fixture.registrations(), 1);
});

void test("WSL registration with no observed effect fails and pins Windows paths", async () => {
  const fixture = holderManager();
  const holder = createWslHolderRuntime({ ...fixture.manager, register: () => Promise.resolve({ outcome: "refused", name: "cairn-wsl-holder", reason: "already-registered", message: "conflict" }) }, wslHolderSpec(windows));
  await assert.rejects(holder.installHolder(), /Install WSL holder/u);
  const spec: ServiceSpec = wslHolderSpec(windows);
  assert.equal(spec.program, "C:\\Windows\\System32\\wsl.exe");
  assert.deepEqual(spec.arguments, ["--exec", "sleep", "infinity"]);
  assert.deepEqual(spec.run, { kind: "always" });
  assert.throws(() => wslHolderSpec(context), /Windows directory/u);
});

void test("real subprocess capture keeps both streams and distinguishes missing programs", async () => {
  assert.deepEqual(await captureReadinessProgram(context, process.execPath, ["-e", "process.stdout.write('status');process.stderr.write('detail');process.exitCode=1"]), { exitCode: 1, stdout: "status", stderr: "detail" });
  assert.deepEqual(await captureReadinessProgram(context, process.execPath, ["-e", ""]), { exitCode: 0, stdout: "", stderr: "" });
  assert.equal((await captureReadinessProgram(context, "/fixture/missing/program", [])).exitCode, 127);
});

void test("WSL setup records the holder and native Docker skips it", async (testContext) => {
  const lines: string[] = [];
  const LOCALAPPDATA = await mkdtemp(`${tmpdir()}/cairn-holder-`);
  testContext.after(() => rm(LOCALAPPDATA, { recursive: true, force: true }));
  const local = { ...windows, environment: { LOCALAPPDATA }, answers: {}, progress: { isTerminal: false, write: (text: string) => { lines.push(text); } } };
  const path = receiptPath(local.environment, local.platform)!;
  let backend: "native" | "wsl" = "native";
  let installed = false;
  const ready = { state: "done-and-ours" as const, reason: "Ready" };
  const runtime = { openSsh: () => Promise.resolve(ready), docker: () => Promise.resolve({ ...ready, backend }),
    holder: () => Promise.resolve(installed ? ready : { state: "absent" as const, reason: "Missing" }), installHolder: () => { installed = true; return Promise.resolve(); } };
  const steps = createSetupReadinessSteps(() => ({ gateway: true }), "x64", () => runtime);
  await steps[2]!.action(local, { human: () => assert.fail("No holder needed for native Docker") }, local.signal);
  assert.equal(await readReceipt(path), undefined);
  backend = "wsl";
  for (const kind of ["openssh", "docker"] as const) assert.deepEqual(await checkSetupReadiness(kind, local, runtime), kind === "docker" ? { ...ready, backend: "wsl" } : ready);
  await steps[2]!.action(local, { human: () => assert.fail("WSL installation is automatic") }, local.signal);
  assert.deepEqual((await readReceipt(path))?.entries.filter(entry => entry.kind === "windows-task").map(({ taskName, ownership, writer }) => ({ taskName, ownership, writer })),
    [{ taskName: "cairn-wsl-holder", ownership: "created", writer: "setup" }]);
  assert.deepEqual(lines, ["checking wsl-holder", "checking openssh", "checking docker", "checking wsl-holder", "installing WSL holder", "checking wsl-holder"].flatMap(label => [`cairn: ${label}\n`, `cairn: ${label}: done\n`]));
});
