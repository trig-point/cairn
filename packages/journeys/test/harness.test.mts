#!/usr/bin/env node
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTurn } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { decodeSocketText } from "@cairn/contract/fleet";
import type { ServerMessage } from "@cairn/contract";
import { PlaneClient } from "../support/client.mts";
import { JourneyHarness, installStandIn, overrideStandInScript, standInScript } from "../support/harness.mts";
import { bounded, HANG_CEILING_MS, Processes, stopOwnedChild, WORK_CEILING_MS } from "../support/processes.mts";
import { startSidecar } from "../support/sidecar.mts";

void test("the journey stand-in is a native executable that reports agent versions", { skip: process.platform === "win32" }, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-journey-launch-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bin"));
  const executable = join(root, "bin", "claude");
  await installStandIn(root, "claude", AbortSignal.timeout(WORK_CEILING_MS));
  const header = (await readFile(executable)).subarray(0, 4);
  assert.equal(header.toString("hex"), process.platform === "linux" ? "7f454c46" : "cffaedfe");
  const version = (codex: string) => execFileSync(executable, ["--version"], { encoding: "utf8",
    env: { JOURNEY_GATEWAY_CODEX: codex }, timeout: WORK_CEILING_MS }).trim();
  assert.equal(version("0"), "2.1.0 (Claude Code)");
  assert.equal(version("1"), `codex-cli ${MANAGED_CODEX_VERSION}`);
  const messenger = new URL("./two-member-message.test.mts", import.meta.url);
  await overrideStandInScript(root, messenger);
  assert.deepEqual((await readFile(executable)).subarray(0, 4), header);
  assert.equal(await realpath(standInScript(root)), fileURLToPath(messenger));
  assert.equal(version("0"), "2.1.0 (Claude Code)");
});

void test("sidecar readiness fails when IPC disconnects before reporting ports", async () => {
  const child = new ChildProcess();
  const processes = new class extends Processes {
    override start(): ChildProcess { return child; }
  }();
  const waiting = new AbortController();
  const startup = assert.rejects(startSidecar(processes, {}, waiting.signal), /IPC disconnected before reporting/u);
  try {
    child.emit("disconnect");
    await Promise.race([startup, nextTurn().then(() => {
      throw new Error("Sidecar startup stayed pending after IPC disconnect");
    })]);
    assert.equal(child.listenerCount("message"), 0);
    assert.equal(child.listenerCount("disconnect"), 0);
    assert.equal(child.listenerCount("close"), 0);
    assert.equal(processes.events.listenerCount("change"), 0);
  } finally {
    waiting.abort();
  }
});

void test("harness intentional child stop requires verified ownership before marking or signalling", async () => {
  const child = new ChildProcess();
  const signal = AbortSignal.timeout(WORK_CEILING_MS);
  const actions: string[] = [];
  const boundary = {
    verify: () => Promise.resolve(false),
    expectExit: () => { actions.push("expected"); },
    terminate: () => { actions.push("signal"); child.emit("close", 0, null); },
  };
  await assert.rejects(stopOwnedChild(child, boundary, signal), /ownership/iu);
  assert.deepEqual(actions, []);
  await assert.rejects(stopOwnedChild(child, { ...boundary, verify: () => Promise.reject(new Error("inventory unavailable")) }, signal), /inventory unavailable/u);
  assert.deepEqual(actions, []);
  await stopOwnedChild(child, { ...boundary, verify: () => Promise.resolve(true) }, signal);
  assert.deepEqual(actions, ["expected", "signal"]);
});

async function herdrFixture(context: TestContext): Promise<{ root: string; executable: string }> {
  const root = await realpath(await mkdtemp("/tmp/cj-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bin"));
  const executable = join(root, "bin", "herdr");
  await symlink(process.execPath, executable);
  await writeFile(join(root, "server"), `
    require("node:net").createServer().listen(0, () => {
      if (!process.send) return;
      if (process.env.JOURNEY_FIXTURE_NO_WORKER) { process.send("ready"); return; }
      const worker = require("node:child_process").spawn(process.execPath,
        ["-e", "require('node:net').createServer().listen(0)"],
        { stdio: ["ignore", "inherit", "ignore"], windowsHide: true });
      worker.once("spawn", () => process.send("ready"));
    });
  `);
  return { root, executable };
}

function killFixtureProcess(pid: number, sendSignal = process.kill.bind(process)): void {
  try { sendSignal(pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

void test("failed cleanup kills both journey herdr servers and their groups", { timeout: HANG_CEILING_MS }, async context => {
  const { root, executable } = await herdrFixture(context);
  const processes = new Processes(undefined, undefined, () => { throw new Error("normal stop failed"); });
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "c"), XDG_STATE_HOME: join(root, "s") };
  const children = [
    processes.start(executable, ["server"], environment, true),
    processes.start(executable, ["server"], { ...environment, JOURNEY_FIXTURE_NO_WORKER: "1" }, true),
  ];
  const originalKill = process.kill.bind(process);
  const signals = context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === -children[1]!.pid! && signal === "SIGKILL") throw Object.assign(new Error("No process group"), { code: "ESRCH" });
    return originalKill(pid, signal);
  });
  const directSignals = children.map(child => context.mock.method(child, "kill"));
  const closed = children.map(child => once(child, "close"));
  let stopped = false;
  try {
    await Promise.all(children.map(child => once(child, "message")));
    await assert.rejects(processes.close(), error => error instanceof Error
      && [error, error.cause].some(failure => failure instanceof Error && failure.message === "normal stop failed"));
    for (const child of children) {
      assert.equal(child.signalCode, "SIGKILL", `Herdr server ${child.pid} survived failed cleanup`);
      assert.ok(signals.mock.calls.some(call => call.arguments[0] === -child.pid! && call.arguments[1] === "SIGKILL"),
        `Herdr process group ${child.pid} was not killed`);
    }
    assert.deepEqual(directSignals.map(signal => signal.mock.calls.map(call => call.arguments)), [[], [["SIGKILL"]]]);
    await Promise.all(closed);
    stopped = true;
  } finally {
    if (!stopped) for (const child of children) killFixtureProcess(-child.pid!, originalKill);
  }
});

void test("failed cleanup signals other groups before Herdr exits", { timeout: HANG_CEILING_MS }, async context => {
  const { root, executable } = await herdrFixture(context);
  const cleanupError = new Error("inventory unavailable");
  const processes = new Processes(undefined, undefined, undefined, () => Promise.reject(cleanupError));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "c"), XDG_STATE_HOME: join(root, "s"), JOURNEY_FIXTURE_NO_WORKER: "1" };
  const herdr = processes.start(executable, ["server"], environment, true);
  const other = processes.start(executable, ["server", "other"], environment, true);
  const signals = context.mock.method(process, "kill");
  const otherGroup = -other.pid!;
  try {
    await Promise.all([once(herdr, "message"), once(other, "message")]);
    const signaledBeforeHerdrExit = once(herdr, "exit").then(() =>
      signals.mock.calls.some(({ arguments: [pid, signal] }) => pid === otherGroup && signal === "SIGKILL"));
    await assert.rejects(processes.close(), error => error === cleanupError);
    assert.equal(await signaledBeforeHerdrExit, true, "Other process group was still unsignaled at Herdr exit");
  } finally {
    if (herdr.signalCode === null && herdr.exitCode === null) killFixtureProcess(herdr.pid!);
    if (other.signalCode === null && other.exitCode === null) killFixtureProcess(other.pid!);
  }
});

void test("failed cleanup reports Herdr group EPERM without falling back to the PID", { timeout: HANG_CEILING_MS }, async context => {
  const { root, executable } = await herdrFixture(context);
  const cleanupError = new Error("inventory unavailable");
  const denied = Object.assign(new Error("Herdr signal denied"), { code: "EPERM" });
  const processes = new Processes(undefined, undefined, undefined, () => Promise.reject(cleanupError));
  const child = processes.start(executable, ["server"], { HOME: root, XDG_CONFIG_HOME: join(root, "c"), XDG_STATE_HOME: join(root, "s"), JOURNEY_FIXTURE_NO_WORKER: "1" }, true);
  const originalKill = process.kill.bind(process);
  context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (Math.abs(pid) === child.pid && signal === "SIGKILL") throw denied;
    return originalKill(pid, signal);
  });
  const directSignals = context.mock.method(child, "kill");
  try {
    await once(child, "message");
    await assert.rejects(processes.close(), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [cleanupError, denied]);
      return true;
    });
    assert.equal(directSignals.mock.callCount(), 0, "EPERM triggered a direct Herdr PID signal");
  } finally {
    if (child.signalCode === null && child.exitCode === null) killFixtureProcess(child.pid!, originalKill);
  }
});

void test("journey startup reaps orphaned herdr servers and leaves other processes running", { timeout: HANG_CEILING_MS }, async context => {
  const { root, executable } = await herdrFixture(context);
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const start = (args, stderr) => {
      const child = spawn(process.argv[1], args, { detached: true, stdio: ["ignore", "ignore", stderr] });
      child.unref();
      return child.pid;
    };
    console.log(JSON.stringify([start(["server"], "inherit"), start(["server", "extra"], "ignore")]));
  `, executable], { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const orphanEnded = once(parent.stderr, "end");
  parent.stderr.resume();
  const exited = once(parent, "exit");
  const chunks = await Array.fromAsync(parent.stdout);
  const [orphan, malformed] = JSON.parse(Buffer.concat(chunks).toString()) as [number, number];
  const live = spawn(executable, ["server"], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
  try {
    await Promise.all([exited, once(live, "spawn")]);
    for (const pid of [orphan, malformed, live.pid!]) assert.equal(process.kill(pid, 0), true);
    const signals = context.mock.method(process, "kill");
    const startupCheckpoint = new Error("startup reached herdr download");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(startupCheckpoint);
    context.after(() => { globalThis.fetch = originalFetch; });
    const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
    try {
      await assert.rejects(harness.start(), error => error === startupCheckpoint);
      assert.ok(signals.mock.calls.some(call => call.arguments[0] === -orphan && call.arguments[1] === "SIGKILL"),
        `Orphaned herdr server ${orphan} survived startup`);
      assert.equal(signals.mock.calls.some(call => call.arguments[0] === orphan && call.arguments[1] === "SIGKILL"), false);
      await orphanEnded;
      for (const pid of [malformed, live.pid!]) {
        assert.equal(signals.mock.calls.some(call => Math.abs(call.arguments[0]) === pid && call.arguments[1] === "SIGKILL"), false);
        assert.equal(process.kill(pid, 0), true);
      }
    } finally { await harness.close(); }
  } finally {
    live.kill("SIGKILL");
    killFixtureProcess(orphan);
    killFixtureProcess(malformed);
  }
});

void test("a later readiness check does not read an earlier check's refusal as its own answer", async context => {
  const signal = AbortSignal.timeout(WORK_CEILING_MS);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  context.after(() => { server.close(); });
  await once(server, "listening", { signal });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const nodeId = "member";
  const ready: ServerMessage = {
    type: "agent.feed.status",
    nodeId,
    status: "feed-available",
    actionCapabilities: ["directory.resolve"],
  };
  let refused = false;
  server.on("connection", socket => {
    const reply = (message: ServerMessage) => { socket.send(JSON.stringify(message)); };
    socket.on("message", data => {
      const request = JSON.parse(decodeSocketText(data)) as { type: string; requestId: string };
      if (request.type === "hello") reply({ type: "hello.ack", requestId: request.requestId, protocolVersion: 1, protocolVersions: { min: 1, max: 1 }, capabilities: [], ownerId: "owner" });
      if (request.type === "agent.feed.subscribe") reply(ready);
      if (request.type !== "directory.resolve") return;
      if (refused) { reply({ type: "directory.resolved", requestId: request.requestId, nodeId, relativePath: "." }); return; }
      refused = true;
      reply({ type: "error", requestId: request.requestId, code: "machine-not-connected", message: "Not connected yet" });
      reply(ready);
    });
  });
  const harness = new JourneyHarness(signal);
  const url = `ws://127.0.0.1:${address.port}`;
  const client = new PlaneClient(url, signal);
  context.after(() => { client.close(); });
  harness.plane = { address: url, members: [nodeId] };
  harness.client = client;
  await client.connect();
  await harness.admitted();
  await harness.admitted();
});

void test("real sidecar admits two members and starts a stand-in lane with a readable reply", async () => {
  const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
  const competitors = [createServer((socket) => socket.destroy()), createServer((socket) => socket.destroy())] as const;
  try {
    const plane = await harness.start({ gatewaySetup: async ({ hostConfig }) => {
      const { port, fleet } = hostConfig.sidecar as { port: number; fleet: { uplink: { port: number } } };
      for (const [competitor, requestedPort] of [[competitors[0], port], [competitors[1], fleet.uplink.port]] as const) {
        competitor.listen({ port: requestedPort, host: "127.0.0.1", signal: harness.signal });
        await once(competitor, "listening", { signal: harness.signal });
        const address = competitor.address();
        assert.ok(address !== null && typeof address !== "string");
        console.log(`CONTENDER configured=${requestedPort} bound=${address.port}`);
      }
      return (_nodeId, config) => config;
    } });
    const client = harness.client!;
    const nodeId = plane.members[0]!;
    const workingDirectory = harness.workingDirectories.get(nodeId);
    assert.ok(workingDirectory !== undefined);
    client.send({ type: "agent.spawn", requestId: "spawn", nodeId, name: "journey-stand-in", kind: "claude", workingDirectory, parentAgentId: null });
    const spawned = await client.wait((message) => "requestId" in message && message.requestId === "spawn" && message.type !== "agent.spawn.delivered", "Stand-in spawn never settled");
    assert.equal(spawned.type, "agent.spawned", JSON.stringify(spawned));
    if (spawned.type !== "agent.spawned") throw new Error("Stand-in did not start");
    assert.equal(spawned.nodeId, nodeId);
    const state = await client.wait((message) => message.type === "agent.state" && message.nodeId === nodeId && message.paneId === spawned.paneId && message.state === "waiting" && message.sessionId !== null, "Stand-in idle session was not reported");
    if (state.type !== "agent.state" || state.sessionId === null) throw new Error("Stand-in idle session missing");
    client.send({ type: "transcript.read", requestId: "reply", nodeId, sessionId: state.sessionId, vendor: "claude", direction: "before", limit: 50 });
    const reply = await client.wait((message) => "requestId" in message && message.requestId === "reply", "Stand-in reply missing");
    assert.equal(reply.type, "transcript.page", `Transcript read failed: ${JSON.stringify(reply)}`);
    assert.ok(JSON.stringify(reply).includes("Journey stand-in reply"), `Stand-in transcript empty or missing reply: ${JSON.stringify(reply)}`);
    const inventory = await harness.processes.capture();
    const paneProcess = inventory.find((row) => row.command.includes(standInScript(harness.root)) && row.command.includes(" --session-id "));
    assert.ok(paneProcess !== undefined, "Herdr pane process must exist");
    assert.equal(await harness.processes.owns(paneProcess), true, "Herdr pane must belong to this journey");
    console.log("OWNERSHIP Herdr pane belongs to this journey");
    console.log(`SMOKE two members, lane ${spawned.paneId}, known reply`);
  } finally {
    console.log(harness.processes.logs.join(""));
    try {
      await bounded(Promise.all(competitors.map((server) => new Promise<void>((resolve, reject) => {
        if (!server.listening) { resolve(); return; }
        server.close((error) => error === undefined ? resolve() : reject(error));
      }))), harness.processes.cleanupSignal());
    } finally { await harness.close(); }
  }
});
