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

type FakeReply = Readonly<{ exitCode: number; stdout: string; spawnErrorCode?: string }>;

function stubDocker(context: TestContext, respond: (program: string, argumentsList: readonly string[], timeout: number) => FakeReply) {
  const calls: Array<readonly [string, readonly string[], number]> = [];
  const observer = mockSpawn(context, ((program: string, argumentsList: readonly string[], options: { timeout: number }) => {
    calls.push([program, argumentsList, options.timeout]);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const reply = respond(program, argumentsList, options.timeout);
    queueMicrotask(() => {
      if (reply.spawnErrorCode !== undefined) {
        child.emit("error", Object.assign(new Error(`spawn ${program} ${reply.spawnErrorCode}`), { code: reply.spawnErrorCode }));
      } else {
        child.stdout.end(reply.stdout);
        child.emit("close", reply.exitCode, null);
      }
    });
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
  const { directory, recordPath, text } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId, created: true }] } });
  let now = 1_000;
  let replies: { native: FakeReply; wslList: FakeReply; wslCommand: FakeReply } = {
    native: { exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" },
    wslList: { exitCode: 0, stdout: `${containerId}\tteamclaude\n` },
    wslCommand: { exitCode: 0, stdout: "ok" },
  };
  const diagnostics: string[] = [];
  const stub = stubDocker(context, (program, args) => program === "docker" ? replies.native : args.includes("ls") ? replies.wslList : replies.wslCommand);
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, onDiagnostic: (line) => diagnostics.push(line), now: () => now });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.equal(await readFile(recordPath, "utf8"), text, "connector must never write the install record");
    now += 5_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.deepEqual(stub.calls.map(([program]) => program), ["docker", "wsl.exe", "wsl.exe", "wsl.exe"]);
    replies.native = { exitCode: 0, stdout: "" };
    now += GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    assert.equal(stub.calls.at(-1)?.[0], "wsl.exe");
    replies = { ...replies, wslList: { exitCode: 0, stdout: "" }, wslCommand: { exitCode: 1, stdout: "" } };
    now += 1_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 1, stdout: "" });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [ANOTHER_DOCKER_DIAGNOSTIC]);
    replies = { ...replies, wslList: { exitCode: 0, stdout: `${containerId}\tteamclaude\n` }, wslCommand: { exitCode: 0, stdout: "back" } };
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "back" });
    replies.wslList = { exitCode: 0, stdout: "" };
    now += GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS + 1_000;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [ANOTHER_DOCKER_DIAGNOSTIC, ANOTHER_DOCKER_DIAGNOSTIC]);
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector preserves 124 timeouts, treats failed listings as unanswered, and falls back without recorded IDs or off Windows", async (context) => {
  const { directory, recordPath } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId: "b".repeat(64), created: true }] } });
  let wslExit = 124;
  const diagnostics: string[] = [];
  const stub = stubDocker(context, (program, args) => program === "docker" ? { exitCode: 0, stdout: args.includes("info") ? "27.0\n" : "" }
    : args.includes("sh") ? { exitCode: 0, stdout: "installed\n" } : { exitCode: wslExit, stdout: "" });
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, onDiagnostic: (line) => diagnostics.push(line) });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 124, stdout: "" });
    wslExit = 1;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.deepEqual(diagnostics, [], "timeouts and failed listings must not report another Docker");
    await writeFile(recordPath, "{");
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 127, stdout: "" });
    assert.equal(diagnostics.length, 1);
    for (const setup of [() => writeFile(recordPath, JSON.stringify({ version: 1, modelGateway: { resources: [{ kind: "volume", name: "data" }] } })), () => rm(recordPath)]) {
      await setup();
      stub.calls.length = 0;
      assert.deepEqual(await systemDockerRunner("win32", undefined, { recordPath })(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "" });
      assert.deepEqual(stub.calls[0]?.slice(0, 2), ["docker", ["info", "--format", "{{.ServerVersion}}"]]);
    }
    for (const platform of ["darwin", "linux"] as const) {
      stub.calls.length = 0;
      assert.deepEqual(await systemDockerRunner(platform, undefined, { recordPath })(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "" });
      assert.deepEqual(stub.calls.map(([program, args]) => [program, args]), [["docker", ["container", "inspect", "teamclaude"]]]);
    }
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows leftover look reports another Docker as unchecked instead of gone and recovers when the recorded container returns", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-leftover-win-"));
  const environment = { HOME: directory };
  const { recordPath } = resolveHostInstallPaths(environment, "member");
  await mkdir(dirname(recordPath), { recursive: true });
  const cairnId = "c".repeat(64);
  await writeFile(recordPath, JSON.stringify({ version: 1, movedGateways: [{ resources: [
    { kind: "container", name: "teamclaude", containerId: cairnId, created: true }, { kind: "container", name: "owned", containerId: "e".repeat(64), created: false }] }] }));
  let nativeReply: FakeReply = { exitCode: 0, stdout: "" };
  let wslState: "running-by-name" | "absent" | "unavailable" | "exited" = "running-by-name";
  const stub = stubDocker(context, (program, args) => {
    if (program === "docker") return nativeReply;
    if (args.includes("sh")) return { exitCode: 0, stdout: "installed\n" };
    if (wslState === "unavailable") return { exitCode: 1, stdout: "" };
    if (wslState === "absent") return { exitCode: 0, stdout: "" };
    const isSearch = args.includes("{{.ID}}\t{{.Names}}");
    return { exitCode: 0, stdout: wslState === "running-by-name" ? (isSearch ? "replaced-id\towned\n" : "replaced-id\towned\trunning\n")
      : (isSearch ? `${cairnId}\tteamclaude\n` : `${cairnId}\tteamclaude\texited\n`) };
  });
  try {
    const look = new GatewayLeftoverLook({ environment, nodeId: "member", route: undefined, platform: "win32", onDiagnostic: () => undefined, serves: () => false });
    for (const [native, wsl, expected, noCommand] of [
      [{ exitCode: 0, stdout: "" }, "running-by-name", { containers: ["owned"] }, false],
      [{ exitCode: 0, stdout: "" }, "absent", { containers: [] }, true],
      [{ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }, "absent", { containers: [] }, true],
      [{ exitCode: 127, stdout: "" }, "absent", {}, true],
      [{ exitCode: 0, stdout: "other\towned\n" }, "running-by-name", {}, true],
      [{ exitCode: 1, stdout: "" }, "running-by-name", {}, true],
      [{ exitCode: 0, stdout: "" }, "unavailable", {}, true],
      [{ exitCode: 0, stdout: "" }, "exited", { containers: [] }, false],
    ] as const) {
      nativeReply = native;
      wslState = wsl;
      stub.calls.length = 0;
      await look.look();
      assert.deepEqual(look.runs(), expected);
      if (noCommand) assert.equal(stub.calls.some(([, args]) => args.includes("{{.ID}}\t{{.Names}}\t{{.State}}")), false);
    }
    look.stop();
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector sends a failing writing command once and keeps its exit 1 on the right Docker", async (context) => {
  const containerId = "d".repeat(64);
  const { directory, recordPath } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId, created: true }] } });
  let nativeList: FakeReply = { exitCode: 0, stdout: `${containerId}\tteamclaude\n` };
  let nativeExec: FakeReply = { exitCode: 0, stdout: "ok" };
  const stub = stubDocker(context, (program, args) => program === "docker"
    ? (args.includes("ls") ? nativeList : nativeExec)
    : (args.includes("ls") ? { exitCode: 0, stdout: `${containerId}\tteamclaude\n` } : { exitCode: 0, stdout: "from-wsl" }));
  const execCount = () => stub.calls.filter(([, args]) => args[0] === "exec" || args[2] === "exec").length;
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    nativeExec = { exitCode: 1, stdout: "command-error" }; stub.calls.length = 0;
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 1, stdout: "command-error" });
    assert.deepEqual([execCount(), stub.calls.length], [1, 1]);
    nativeExec = { exitCode: 0, stdout: "ok" };
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "ok" });
    nativeList = { exitCode: 0, stdout: "" }; nativeExec = { exitCode: 1, stdout: "first-error" }; stub.calls.length = 0;
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 1, stdout: "first-error" });
    assert.deepEqual([execCount(), stub.calls.length], [1, 1]);
    assert.deepEqual(await runner(["exec", "-i", containerId], "write-key", 5_000), { exitCode: 0, stdout: "from-wsl" });
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector caps native Docker listings at half the budget and gives WSL listings the rest", async (context) => {
  const containerId = "f".repeat(64);
  const { directory, recordPath } = await tempRecord({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId, created: true }] } });
  let now = 0;
  let wslCost = 0;
  let nativeReply: (timeout: number) => FakeReply = () => ({ exitCode: 0, stdout: "" });
  const stub = stubDocker(context, (program, args, timeout) => {
    if (program === "docker") return nativeReply(timeout);
    if (!args.includes("ls")) return { exitCode: 0, stdout: "ok" };
    now += Math.min(timeout, wslCost);
    return timeout < wslCost ? { exitCode: 124, stdout: "" } : { exitCode: 0, stdout: `${containerId}\tteamclaude\n` };
  });
  try {
    for (const [budget, reply, cost, expected] of [
      [5_000, () => ({ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }), 4_500, [["docker", 2_500], ["wsl.exe", 5_000], ["wsl.exe", 500]]],
      [10_000, (timeout: number) => { now += timeout; return { exitCode: 124, stdout: "" }; }, 50, [["docker", 5_000], ["wsl.exe", 5_000], ["wsl.exe", 4_950]]],
      [10_000, () => ({ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }), 6_000, [["docker", 5_000], ["wsl.exe", 10_000], ["wsl.exe", 4_000]]],
    ] as const) {
      nativeReply = reply;
      wslCost = cost;
      now = 0;
      stub.calls.length = 0;
      const runner = systemDockerRunner("win32", undefined, { recordPath, now: () => now });
      assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, budget), { exitCode: 0, stdout: "ok" });
      assert.deepEqual(stub.calls.map(([program, , timeout]) => [program, timeout]), expected);
    }
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});

void test("Windows connector keeps one fallback Docker choice without recorded IDs or names and switches when IDs appear in the record", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-docker-fallback-"));
  const recordPath = join(directory, "install-record.json");
  const containerId = "1".repeat(64);
  let now = 1_000;
  const stub = stubDocker(context, (program, args) => program === "docker"
    ? { exitCode: 0, stdout: args.includes("info") ? "27.0\n" : args.includes("ls") ? "" : "from-native" }
    : { exitCode: 0, stdout: args.includes("ls") ? `${containerId}\tteamclaude\n` : "from-wsl" });
  try {
    const runner = systemDockerRunner("win32", undefined, { recordPath, now: () => now });
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "from-native" });
    now += 600_000;
    stub.calls.length = 0;
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "from-native" });
    assert.deepEqual(stub.calls.map(([program, args]) => [program, args[0]]), [["docker", "container"]]);
    await writeFile(recordPath, JSON.stringify({ version: 1, modelGateway: { resources: [{ kind: "container", name: "teamclaude", containerId, created: true }] } }));
    assert.deepEqual(await runner(["container", "inspect", "teamclaude"], undefined, 5_000), { exitCode: 0, stdout: "from-wsl" });
  } finally { stub.restore(); await rm(directory, { recursive: true, force: true }); }
});
