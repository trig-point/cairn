import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { ANOTHER_DOCKER_DIAGNOSTIC, GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS, systemDockerRunner } from "../src/model-gateway/docker-exec.ts";
import { GatewayLeftoverLook } from "../src/model-gateway/leftover-look.ts";

function mockSpawn(context: TestContext, implementation: typeof childProcess.spawn) {
  return context.mock.method(childProcess, "spawn", implementation);
}

void test("Windows connector selects native Docker before refusing WSL and keeps secrets on stdin", async (context) => {
  for (const nativeAvailable of [true, false]) {
  const calls: Array<{ program: string; argumentsList: readonly string[]; input: string; stderr: unknown }> = [];
  const observer = mockSpawn(context, ((program: string, argumentsList: readonly string[], options: { stdio: readonly unknown[] }) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const call = { program, argumentsList, input: "", stderr: options.stdio[2] };
    calls.push(call);
    child.stdin.on("data", (chunk: Buffer) => { call.input += chunk.toString("utf8"); });
    queueMicrotask(() => {
      child.stdout.end((program === "docker" && nativeAvailable) || (program === "wsl.exe" && !nativeAvailable) ? argumentsList.includes("info") ? "27.0\n" : "private-reply" : "");
      child.emit("close", (program === "docker" && nativeAvailable) || (program === "wsl.exe" && !nativeAvailable) ? 0 : 1, null);
    });
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const runner = systemDockerRunner("win32");
    assert.deepEqual(await runner(["exec", "container-id"], "private-input", 5000), { exitCode: 0, stdout: "private-reply" });
    assert.deepEqual(await runner(["container", "inspect"], undefined, 5000), { exitCode: 0, stdout: "private-reply" });
    assert.deepEqual(calls.map(call => call.program), nativeAvailable ? ["docker", "docker", "docker"] : ["docker", "wsl.exe", "wsl.exe", "wsl.exe"]);
    assert.deepEqual(calls[0]?.argumentsList, ["info", "--format", "{{.ServerVersion}}"]);
    assert.equal(calls[0]?.input, "");
    assert.equal(calls[nativeAvailable ? 1 : 2]?.input, "private-input");
    assert.ok(calls.every(call => call.stderr === "ignore" && !call.argumentsList.includes("private-input")));
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();
  }
  }
});

void test("Windows Docker retries discovery with a fresh deadline without extending shared probes", async (context) => {
  let now = 1000;
  context.mock.method(Date, "now", () => now);
  let available = false;
  const calls: Array<{ program: string; timeout: number; input: string }> = [];
  let finishProbe: (() => void) | undefined;
  const observer = mockSpawn(context, ((program: string, argumentsList: readonly string[], options: { timeout: number }) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const call = { program, timeout: options.timeout, input: "" };
    calls.push(call);
    child.stdin.on("data", (chunk: Buffer) => { call.input += chunk.toString("utf8"); });
    const finish = () => {
      child.stdout.end(available ? argumentsList.includes("info") ? "27.0\n" : "private-reply" : "");
      child.emit("close", available ? 0 : 1, null);
    };
    if (calls.length === 1) finishProbe = finish;
    else queueMicrotask(finish);
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const runner = systemDockerRunner("win32");
    const first = runner(["exec", "container-id"], "private-input", 100);
    now = 1040;
    const overlapping = runner(["container", "inspect"], undefined, 500);
    assert.ok(finishProbe);
    finishProbe();
    assert.deepEqual(await first, { exitCode: 127, stdout: "" });
    assert.deepEqual(await overlapping, { exitCode: 127, stdout: "" });
    assert.deepEqual(calls.map(call => [call.program, call.timeout]), [["docker", 100], ["wsl.exe", 60]]);
    now = 2000;
    available = true;
    const recovery = runner(["exec", "container-id"], "private-input", 300);
    now = 2020;
    assert.deepEqual(await recovery, { exitCode: 0, stdout: "private-reply" });
    assert.deepEqual(calls.slice(2).map(call => [call.program, call.timeout, call.input]), [["docker", 300, ""], ["docker", 280, "private-input"]]);
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("a configured endpoint gets every command, never WSL, and an endpoint outage reads as unreachable without being remembered", async (context) => {
  const endpoint = "ssh://cairn@gateway-guest";
  let endpointUp = false;
  const calls: Array<readonly string[]> = [];
  const observer = mockSpawn(context, ((program: string, argumentsList: readonly string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const answers = endpointUp && !argumentsList.includes("absent-container");
    calls.push([program, ...argumentsList]);
    queueMicrotask(() => { child.stdout.end(answers ? argumentsList.includes("info") ? "27.0\n" : "private-reply" : ""); child.emit("close", answers ? 0 : 1, null); });
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const runner = systemDockerRunner("win32", endpoint);
    assert.deepEqual(await runner(["exec", "container-id"], "private-input", 5000), { exitCode: 127, stdout: "" });
    endpointUp = true;
    assert.deepEqual(await runner(["exec", "container-id"], "private-input", 5000), { exitCode: 0, stdout: "private-reply" });
    assert.deepEqual(await runner(["container", "inspect", "absent-container"], undefined, 5000), { exitCode: 1, stdout: "" });
    assert.ok(calls.every(([program, flag, host]) => program === "docker" && flag === "--host" && host === endpoint));
    assert.deepEqual(calls.map((call) => call[3]), ["exec", "info", "exec", "container", "info"]);
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();
  }
});

type FakeReply = Readonly<{ exitCode: number; stdout: string }>;

function stubDocker(context: TestContext, respond: (program: string, argumentsList: readonly string[]) => FakeReply) {
  const calls: Array<readonly [string, readonly string[]]> = [];
  const observer = mockSpawn(context, ((program: string, argumentsList: readonly string[]) => {
    calls.push([program, argumentsList]);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const reply = respond(program, argumentsList);
    queueMicrotask(() => { child.stdout.end(reply.stdout); child.emit("close", reply.exitCode, null); });
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  return { calls, restore: () => { observer.mock.restore(); syncBuiltinESMExports(); } };
}

async function tempRecord(record: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-docker-exec-"));
  const recordPath = join(directory, "install-record.json");
  const text = JSON.stringify(record);
  await writeFile(recordPath, text);
  return { directory, recordPath, text };
}

void test("Windows connector uses the Docker holding a recorded gateway container, caches matches briefly, and follows Docker Desktop added and removed", async (context) => {
  const containerId = "a".repeat(64);
  const { directory, recordPath, text } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId }] } });
  let now = 1_000;
  let nativeReply: FakeReply = { exitCode: 127, stdout: "" };
  let wslListReply: FakeReply = { exitCode: 0, stdout: `${containerId}\n` };
  let wslCommandReply: FakeReply = { exitCode: 0, stdout: "ok" };
  const diagnostics: string[] = [];
  const stub = stubDocker(context, (program, args) => program === "docker" ? nativeReply : args.includes("ls") ? wslListReply : wslCommandReply);
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, onDiagnostic: (line) => diagnostics.push(line), now: () => now });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.equal(await readFile(recordPath, "utf8"), text, "connector must never write the install record");
    now += 5_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.deepEqual(stub.calls.map(([program]) => program), ["docker", "wsl.exe", "wsl.exe", "wsl.exe"]);
    nativeReply = { exitCode: 0, stdout: "" };
    now += GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.equal(stub.calls.at(-1)?.[0], "wsl.exe");
    wslListReply = { exitCode: 0, stdout: "" };
    wslCommandReply = { exitCode: 1, stdout: "" };
    now += 1_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [ANOTHER_DOCKER_DIAGNOSTIC]);
    wslListReply = { exitCode: 0, stdout: `${containerId}\n` };
    wslCommandReply = { exitCode: 0, stdout: "back" };
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "back" });
    wslListReply = { exitCode: 0, stdout: "" };
    now += GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS + 1_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [ANOTHER_DOCKER_DIAGNOSTIC, ANOTHER_DOCKER_DIAGNOSTIC]);
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector preserves 124 timeouts, treats failed listings as unanswered, and falls back without recorded IDs or off Windows", async (context) => {
  const { directory, recordPath } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId: "b".repeat(64) }] } });
  let wslExit = 124;
  const diagnostics: string[] = [];
  const stub = stubDocker(context, (program, args) => program === "docker" ? { exitCode: 0, stdout: args.includes("info") ? "27.0\n" : "" } : { exitCode: wslExit, stdout: "" });
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, onDiagnostic: (line) => diagnostics.push(line) });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 124, stdout: "" });
    wslExit = 1;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [], "timeouts and failed listings must not report another Docker");
    await writeFile(recordPath, "{");
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.equal(diagnostics.length, 1);
    for (const setup of [() => writeFile(recordPath, JSON.stringify({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude" }] } })), () => rm(recordPath)]) {
      await setup();
      stub.calls.length = 0;
      assert.deepEqual(await systemDockerRunner("win32", undefined, { recordPath })(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "" });
      assert.deepEqual(stub.calls[0], ["docker", ["info", "--format", "{{.ServerVersion}}"]]);
    }
    for (const platform of ["darwin", "linux"] as const) {
      stub.calls.length = 0;
      assert.deepEqual(await systemDockerRunner(platform, undefined, { recordPath })(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "" });
      assert.deepEqual(stub.calls, [["docker", ["container", "inspect", "teamclaude"]]]);
    }
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows leftover look reports another Docker as unchecked instead of gone and recovers when the recorded container returns", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-leftover-win-"));
  const environment = { HOME: directory };
  const { recordPath } = resolveHostInstallPaths(environment, "member");
  await mkdir(dirname(recordPath), { recursive: true });
  const containerId = "c".repeat(64);
  await writeFile(recordPath, JSON.stringify({ version: 1, movedGateways: [{ resources: [{ kind: "container", name: "teamclaude", containerId, created: true }] }] }));
  let wslState: "running" | "absent" | "unavailable" | "exited" = "running";
  const diagnostics: string[] = [];
  const stub = stubDocker(context, (program, args) => program === "docker" ? { exitCode: 0, stdout: "" }
    : wslState === "unavailable" ? { exitCode: 1, stdout: "" }
    : wslState === "absent" ? { exitCode: 0, stdout: "" }
    : { exitCode: 0, stdout: args.includes("{{.ID}}") ? `${containerId}\n` : `${containerId}\tteamclaude\t${wslState}\n` });
  try {
    const look = new GatewayLeftoverLook({ environment, nodeId: "member", route: undefined, platform: "win32", onDiagnostic: (line) => diagnostics.push(line), serves: () => false });
    await look.look();
    assert.deepEqual(look.runs(), { containers: ["teamclaude"] });
    wslState = "absent";
    await look.look(); await look.look();
    assert.deepEqual(look.runs(), {}, "another Docker must report unchecked, never an empty container list");
    assert.equal(diagnostics.filter((line) => line === ANOTHER_DOCKER_DIAGNOSTIC).length, 1);
    wslState = "unavailable";
    await look.look();
    assert.deepEqual(look.runs(), {});
    wslState = "exited";
    await look.look();
    assert.deepEqual(look.runs(), { containers: [] });
    look.stop();
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector sends a failing writing command once and keeps its exit 1 on the right Docker", async (context) => {
  const containerId = "d".repeat(64);
  const { directory, recordPath } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId }] } });
  let nativeList: FakeReply = { exitCode: 0, stdout: `${containerId}\n` };
  let nativeExec: FakeReply = { exitCode: 0, stdout: "ok" };
  let now = 1_000;
  const stub = stubDocker(context, (program, args) => program === "docker"
    ? (args.includes("ls") ? nativeList : nativeExec)
    : (args.includes("ls") ? { exitCode: 0, stdout: `${containerId}\n` } : { exitCode: 0, stdout: "from-wsl" }));
  const execCount = () => stub.calls.filter(([, args]) => args[0] === "exec" || args[2] === "exec").length;
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, now: () => now });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    nativeExec = { exitCode: 1, stdout: "command-error" }; stub.calls.length = 0;
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 1, stdout: "command-error" });
    assert.equal(execCount(), 1);
    nativeList = { exitCode: 1, stdout: "" }; stub.calls.length = 0;
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 1, stdout: "command-error" });
    assert.equal(execCount(), 1);
    now += GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS + 1_000;
    nativeList = { exitCode: 0, stdout: `${containerId}\n` }; nativeExec = { exitCode: 0, stdout: "ok" };
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    nativeList = { exitCode: 0, stdout: "" }; nativeExec = { exitCode: 1, stdout: "" };
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 0, stdout: "from-wsl" });
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});
