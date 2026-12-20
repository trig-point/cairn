import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { systemDockerRunner } from "../src/model-gateway/docker-exec.ts";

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
