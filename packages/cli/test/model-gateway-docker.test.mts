import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { createModelGatewayDockerAdapter, dockerAvailable, runDockerProgram } from "../src/model-gateway-install.ts";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setImmediate as turn } from "node:timers/promises";
import { runDockerStream } from "../src/model-gateway-stream.ts";
import { createLoggedDockerAdapter } from "../src/setup-command-runner.ts";
import { GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS, LOCAL_TOOL_HANG_CEILING_MS } from "../src/outside-command-limits.ts";

function mockDockerSpawn(context: TestContext, implementation: typeof childProcess.spawn) {
  return context.mock.method(childProcess, "spawn", implementation);
}

void test("Docker children disable hints and carry that setting into WSL", async context => {
  const original = { DOCKER_CLI_HINTS: process.env.DOCKER_CLI_HINTS, WSLENV: process.env.WSLENV };
  context.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  process.env.DOCKER_CLI_HINTS = "true";
  process.env.WSLENV = "KEEP/u:DOCKER_CLI_HINTS/u:OTHER";
  const result = await runDockerProgram(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.env.DOCKER_CLI_HINTS, process.env.WSLENV]))"], "capture");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), ["false", "KEEP/u:OTHER:DOCKER_CLI_HINTS"]);
});

void test("logged discarded Docker output keeps only the diagnostic tail", async context => {
  const child = Object.assign(new EventEmitter(), { stdout: null, stderr: new PassThrough() });
  const observer = mockDockerSpawn(context, (() => child as unknown as ChildProcess) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const pending = runDockerProgram("docker", ["logs", "fixture"], "discard", undefined, () => undefined);
    child.stderr.write("discarded prefix" + "x".repeat(8192));
    child.stderr.write("last cause");
    child.emit("close", 7);
    const result = await pending;
    assert.equal(Buffer.byteLength(result.stderr!), 4096);
    assert.ok(result.stderr!.endsWith("last cause"));
  } finally { observer.mock.restore(); syncBuiltinESMExports(); }
});

void test("logged container logs keep the codex-lb bootstrap token out of the setup log", async context => {
  const token = "fixture_" + "B".repeat(35);
  for (const platform of ["darwin", "win32"] as const) {
    // On win32 native Docker is absent, so the adapter probes and runs through `wsl.exe --exec docker logs`.
    const observer = mockDockerSpawn(context, ((program: string, args: readonly string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      const code = platform === "win32" && program === "docker" ? 1 : 0;
      void Promise.all([once(child.stdout, "end"), once(child.stderr, "end")]).then(() => child.emit("close", code));
      child.stdout.end(args.includes("info") && code === 0 ? "27.0\n" : "");
      child.stderr.end(args.includes("logs") ? `  Dashboard bootstrap token (first-run):\n  ${token}\n` : "");
      return child as unknown as ChildProcess;
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    const lines: string[] = [];
    try {
      const adapter = createLoggedDockerAdapter({ platform, architecture: "arm64", environment: {},
        signal: new AbortController().signal, commandLog: line => { lines.push(line); } });
      assert.ok((await adapter.run(["logs", "codex-lb"], "capture", undefined, { positions: [], output: [] })).stderr?.includes(token), platform);
      assert.equal(lines.some(line => line.includes(token)), false, platform);
      const row = JSON.parse(lines.at(-1)!) as { tool: string; stderrTail: string; stderrBytes: number };
      assert.deepEqual([row.tool, row.stderrTail], [platform === "win32" ? "wsl.exe" : "docker", ""], platform);
      assert.ok(row.stderrBytes > token.length, platform);
    } finally { observer.mock.restore(); syncBuiltinESMExports(); }
  }
});

for (const { way, platform, prefix, dockerHost } of [
  { way: "the local Docker", platform: "darwin", prefix: [] },
  { way: "Docker in WSL", platform: "win32", prefix: ["--exec", "docker"] },
  { way: "a configured Docker host", platform: "darwin", prefix: ["--host", "ssh://cairn@gateway-guest"], dockerHost: "ssh://cairn@gateway-guest" },
] as const) void test(`CAI-6940 only an image download may take longer, through ${way}`, async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-docker-limit-")); context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config") }, lines: string[] = [];
  if (dockerHost !== undefined) {
    await mkdir(join(home, "config", "cairn"), { recursive: true });
    await writeFile(join(home, "config", "cairn", "config.json"), JSON.stringify({ connector: { modelGateway: { mode: "gateway", dockerHost } } }));
  }
  const adapter = createLoggedDockerAdapter({ platform, architecture: "arm64", environment, signal: new AbortController().signal, commandLog: line => { lines.push(line); } },
    { run: (program) => Promise.resolve({ exitCode: platform === "win32" && program === "docker" ? 1 : 0, stdout: "27.0\n" }), withInput: () => assert.fail() });
  const commands = [["pull", "fixture:1"], ["container", "ls"], ["exec", "fixture", "pull"]];
  for (const args of commands) await adapter.run(args, "capture");
  const limits = lines.slice(-commands.length).map(line => JSON.parse(line) as { arguments: string[]; limit: { milliseconds: number } }).map(row => [row.arguments, row.limit.milliseconds]);
  assert.deepEqual(limits, commands.map((args, index) => [[...prefix, ...args], index === 0 ? GATEWAY_IMAGE_DOWNLOAD_MILLISECONDS : LOCAL_TOOL_HANG_CEILING_MS]));
});

void test("real native spawn reports the CLI off PATH without running Docker", async (context) => {
  const homeDirectory = await mkdtemp(join(tmpdir(), "cai2795-"));
  const dockerPath = join(homeDirectory, ".docker", "bin", "docker");
  const originalPath = process.env["PATH"];
  try {
    await mkdir(join(homeDirectory, ".docker", "bin"), { recursive: true });
    await writeFile(dockerPath, "fixture, never executed");
    process.env["PATH"] = homeDirectory;
    const adapter = createModelGatewayDockerAdapter("darwin", undefined, { homeDirectory, exists: existsSync });
    assert.equal(await dockerAvailable(adapter), false);
    assert.equal(adapter.unavailableReason, `Docker found at ${dockerPath}; add its directory to PATH or open a login shell, then rerun.`);
    assert.ok(adapter.unavailableReason);
    context.diagnostic(adapter.unavailableReason);
  } finally {
    if (originalPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalPath;
    await rm(homeDirectory, { recursive: true, force: true });
  }
});

void test("a Docker socket the user cannot open names the user and the docker group on Linux only", async () => {
  const denied = "permission denied while trying to connect to the Docker daemon socket";
  for (const [platform, reason] of [["linux", "lane cannot use Docker. Add lane to the docker group, then sign in again."], ["darwin", undefined]] as const) {
    const adapter = createModelGatewayDockerAdapter(platform, () => Promise.resolve({ exitCode: 1, stdout: "", stderr: denied }), { homeDirectory: tmpdir(), exists: () => false, username: () => "lane" });
    assert.equal(await dockerAvailable(adapter), false);
    assert.equal(adapter.unavailableReason, reason, platform);
  }
});

void test("A6 runner kills its child and waits for closed pipes before settling", async (context) => {
  const kills: string[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: (signal: string) => { kills.push(signal); return true; } });
  const observer = mockDockerSpawn(context, (() => child as unknown as ChildProcess) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  const abort = new AbortController();
  let settled = false;
  const pending = createModelGatewayDockerAdapter("darwin").run(["logs", "fixture-owned-container"], "capture", abort.signal)
    .then((result) => { settled = true; return result; });
  try {
    stdout.write("fixture private stdout");
    stderr.write("fixture private stderr");
    abort.abort();
    assert.deepEqual(kills, ["SIGKILL"]);
    assert.equal(stdout.destroyed, true);
    assert.equal(stderr.destroyed, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    child.emit("error", new Error("fixture private abort diagnostic"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    child.emit("close", null);
    assert.deepEqual(await pending, { exitCode: 1, stdout: "" });
  } finally {
    child.emit("close", null);
    observer.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("interactive login inherits the terminal and reports interruption as failure", async (context) => {
  const calls: Array<{ program: string; stdio: unknown }> = [];
  const observer = mockDockerSpawn(context, ((program: string, _argumentsList: readonly string[], options: { stdio: unknown }) => {
    calls.push({ program, stdio: options.stdio });
    const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
    queueMicrotask(() => child.emit("close", null));
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const result = await createModelGatewayDockerAdapter("darwin").run(
      ["exec", "--user", "1000:1000", "-it", "fixture-helper", "teamclaude", "login", "--token"], "inherit");
    assert.deepEqual(calls, [{ program: "docker", stdio: "inherit" }]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("failed WSL probes preserve captured stdout diagnostics and UTF-8 stderr", async (context) => {
  const distributionError = "There is no distribution with the supplied name.\r\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n";
  const socketPath = "/var/run/docker.sock";
  for (const diagnostic of [
    { stdout: Buffer.from(distributionError, "utf16le"), stderr: Buffer.alloc(0), expected: distributionError.trim() },
    { stdout: Buffer.from("\ufeff" + distributionError, "utf16le"), stderr: Buffer.alloc(0), expected: distributionError.trim() },
    { stdout: Buffer.alloc(0), stderr: Buffer.from("WSL daemon unavailable"), expected: "WSL daemon unavailable" },
    { stdout: Buffer.from("WSL stdout reason"), stderr: Buffer.from("WSL stderr reason"), expected: "WSL stderr reason; WSL stdout reason" },
    { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), expected: "no server version" },
    { stdout: Buffer.alloc(0), stderr: Buffer.from(`permission denied while trying to connect to the Docker daemon socket at unix://${socketPath}`), expected: undefined },
  ]) {
    const calls: string[] = [];
    const observer = mockDockerSpawn(context, ((program: string) => {
      calls.push(program);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        child.stdout.end(program === "docker" ? Buffer.alloc(0) : diagnostic.stdout);
        child.stderr.end(program === "docker" ? Buffer.from("native daemon unavailable") : diagnostic.stderr);
        child.emit("close", program === "docker" ? 17 : 4294967295);
      });
      return child as unknown as ChildProcess;
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    try {
      const adapter = createModelGatewayDockerAdapter("win32");
      assert.equal(await dockerAvailable(adapter), false);
      assert.equal(adapter.unavailableReason, diagnostic.expected === undefined
        ? "Docker in WSL: Join the docker group. https://github.com/trig-point/cairn/blob/main/docs/wiki/install/windows.md#docker-for-a-model-gateway"
        : `Docker is missing or unreachable. Native Docker: exit 17 (native daemon unavailable). WSL Docker: exit 4294967295 (${diagnostic.expected}).`);
      await assert.rejects(adapter.run(["volume", "create", "must-not-exist"]));
      assert.deepEqual(calls, ["docker", "wsl.exe"]);
    } finally {
      observer.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

void test("Windows selects responding native Docker before unavailable WSL", async () => {
  const calls: string[] = [];
  const adapter = createModelGatewayDockerAdapter("win32", (program) => {
    calls.push(program);
    return Promise.resolve(program === "docker" ? { exitCode: 0, stdout: "27.0\n" } : { exitCode: 1, stdout: "" });
  });
  assert.equal(await dockerAvailable(adapter), true);
  assert.equal(await adapter.hostPath("C:\\gateway data\\gateway ca"), "C:\\gateway data\\gateway ca");
  await adapter.run(["container", "ls"], "discard");
  assert.deepEqual(calls, ["docker", "docker"]);
});

void test("Windows fallback keeps commands, paths and instructions on WSL", async () => {
  const calls: Array<{ program: string; argumentsList: readonly string[] }> = [];
  const adapter = createModelGatewayDockerAdapter("win32", (program, argumentsList) => {
    calls.push({ program, argumentsList });
    if (program === "docker") throw new Error("native missing");
    return Promise.resolve({ exitCode: 0, stdout: argumentsList[1] === "wslpath" ? "/mnt/c/gateway ca\n" : "27.0\n" });
  });
  assert.equal(await dockerAvailable(adapter), true);
  assert.equal(await adapter.hostPath("C:\\gateway ca"), "/mnt/c/gateway ca");
  await adapter.run(["container", "ls"]);
  assert.equal(adapter.commandPrefix, "wsl.exe --exec docker");
  assert.deepEqual(calls.map((call) => call.program), ["docker", "wsl.exe", "wsl.exe", "wsl.exe"]);
  assert.deepEqual(calls[3]?.argumentsList, ["--exec", "docker", "container", "ls"]);
});

void test("non-Windows Docker uses native commands and unchanged host paths", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    const calls: string[] = [];
    const adapter = createModelGatewayDockerAdapter(platform, (program) => {
      calls.push(program);
      return Promise.resolve({ exitCode: 0, stdout: "27.0\n" });
    });
    assert.equal(await dockerAvailable(adapter), true);
    assert.equal(await adapter.hostPath("/tmp/gateway ca"), "/tmp/gateway ca");
    assert.equal(adapter.commandPrefix, "docker");
    assert.deepEqual(calls, ["docker"]);
  }
});

void test("a configured endpoint takes every gateway Docker command and names itself when it does not answer", async () => {
  const endpoint = "ssh://cairn@gateway-guest";
  const calls: Array<readonly string[]> = [];
  let endpointUp = false;
  const adapter = createModelGatewayDockerAdapter("win32", (program, argumentsList) => {
    calls.push([program, ...argumentsList]);
    return Promise.resolve(endpointUp ? { exitCode: 0, stdout: "27.0\n" } : { exitCode: 1, stdout: "" });
  }, undefined, undefined, undefined, () => endpoint);
  assert.equal(await dockerAvailable(adapter), false);
  assert.match(adapter.unavailableReason ?? "", /ssh:\/\/cairn@gateway-guest did not answer/u);
  endpointUp = true;
  assert.equal(await dockerAvailable(adapter), true);
  await adapter.run(["container", "inspect", "teamclaude"]);
  assert.deepEqual(calls.map((call) => call.slice(0, 4).join(" ")), ["info", "info", "container"].map((command) => `docker --host ${endpoint} ${command}`));
  const unreadable = createModelGatewayDockerAdapter("win32", () => assert.fail("no Docker call"), undefined, undefined, undefined, () => { throw new Error("Cannot read the Cairn config"); });
  await assert.rejects(unreadable.run(["container", "ls"]), /Cannot read the Cairn config/u);
});

void test("a Docker stream ends only after a clean exit", async (t) => {
  const node = (script: string, input?: Readable) => runDockerStream(process.execPath, ["-e", script], process.env, input);
  await t.test("output and input pass through as bytes", async () => {
    const stream = node("process.stdin.pipe(process.stdout)", Readable.from([Buffer.from([0, 255, 10])]));
    assert.deepEqual(await buffer(stream.output), Buffer.from([0, 255, 10]));
    assert.equal((await stream.result).exitCode, 0);
  });
  await t.test("a cut output errors", async () => {
    const stream = node('process.stdout.write("half"); process.exitCode = 3');
    await assert.rejects(buffer(stream.output), /code 3/u);
    assert.equal((await stream.result).exitCode, 3);
  });
  await t.test("a failed input is never a success", async () => {
    const input = new Readable({ read() { this.destroy(new Error("source cut")); } });
    const stream = node("process.stdin.on('data', () => {}).on('end', () => process.exit(0))", input);
    await assert.rejects(buffer(stream.output));
    assert.notEqual((await stream.result).exitCode, 0);
  });
});

void test("a reader that gives up after the program ended still gets its result", { timeout: 60_000, skip: process.platform === "win32" }, async () => {
  // The program ends at once and leaves its output open, as one whose last bytes are not read yet does.
  // The heir holds stdout in one run and stderr alone in the other.
  for (const heir of ["while printf . 2>/dev/null; do sleep 0.02; done", "exec >/dev/null; while printf . >&2; do sleep 0.02; done"]) {
    const stream = runDockerStream("sh", ["-c", `printf '%-20s' $$; (${heir}) &`], process.env);
    await once(stream.output, "readable");
    const pid = Number.parseInt(String(stream.output.read(20)), 10);
    const alive = () => { try { return process.kill(pid, 0); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); return false; } };
    while (alive()) await turn();
    stream.output.destroy();
    await stream.result;
  }
});

void test("a stop closes the output of a reader that has paused", { timeout: 60_000, skip: process.platform === "win32" }, async () => {
  const stop = new AbortController();
  // The kill ends the program but not the heir of its output, which is how output outlives a stopped program.
  const stream = runDockerStream("sh", ["-c", "(while printf . 2>/dev/null; do sleep 0.02; done) & wait"], process.env, undefined, stop.signal);
  // The reader never reads, and never closes the output itself.
  await once(stream.output, "readable");
  stop.abort();
  assert.notEqual((await stream.result).exitCode, 0);
});
