import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { fork } from "node:child_process";
import { EventEmitter, getEventListeners, on, once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { authenticateLocalServer, readLocalLine } from "../src/local-socket.ts";
import { fixtureKey, install, rawConnect, request, start, type QualificationEvent } from "./support/socket-qualification.mts";

const darwin = { skip: process.platform !== "darwin", timeout: 45_000 };
const domain = "qualification-v1", observe = new AbortController().signal;

async function workspace(context: TestContext) {
  const root = await mkdtemp("/private/tmp/cq-");
  context.after(() => rm(root, { recursive: true, force: true }));
  const installedLength = Buffer.byteLength(join(userInfo().homedir, ".local/state/cairn/connector/review.sock"));
  const directory = join(root, "s".repeat(installedLength - Buffer.byteLength(join(root, "s/q.sock")) + 1));
  return { root, directory, path: join(directory, "q.sock"), installedLength };
}

function launch(context: TestContext, entry: string, args: string[]) {
  const child = fork(entry, args, { execArgv: [], env: {}, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  context.after(async () => { child.kill("SIGKILL"); await exit; });
  const reports = on(child, "message", { signal: AbortSignal.timeout(30_000) });
  const next = async () => {
    const event = await reports.next();
    assert.equal(event.done, false);
    return event.value[0] as QualificationEvent;
  };
  return { child, exit, next };
}

void test("installed peers and same-UID alternatives on the request descriptor", darwin, async context => {
  const { root, path } = await workspace(context);
  const credential = join(root, "review-admission");
  await mkdir(credential, { mode: 0o700 });
  await writeFile(join(credential, "fleet-review-token"), "qualification.synthetic\n", { mode: 0o600 });
  const key = join(root, "synthetic-machine-key");
  await writeFile(key, fixtureKey, { mode: 0o600 });
  const cli = await install(root, "cli", "cli");
  const connector = await install(root, "connector", "connector");
  const wrongCli = await install(root, "other-cli", "cli");
  const wrongConnector = await install(root, "other-connector", "connector");
  const executable = await realpath(process.execPath);
  const uid = process.getuid!();

  const installed = new Map<string, string>();
  for (const entry of [cli, connector, wrongCli, wrongConnector]) {
    const info = await lstat(entry);
    assert.equal(info.uid, uid);
    assert.equal(info.mode & 0o777, 0o700);
    installed.set(entry, createHash("sha256").update(await readFile(entry)).digest("hex"));
  }
  assert.equal(new Set(installed.values()).size, 4);

  context.diagnostic("Peer PID is sampled at probe time. I/O by another process sharing the peer descriptor can change it without PID reuse.");
  for (const [label, listener, caller] of [
    ["installed pair", connector, cli], ["wrong client with key", connector, wrongCli], ["wrong server with key", wrongConnector, cli],
  ] as const) {
    const server = launch(context, listener, [path, key, credential]);
    const validation = await server.next();
    assert.equal(validation.validator, "accepted");
    assert.ok(Number.isFinite(validation.elapsedMs));
    const { capability } = await server.next();
    assert.equal(capability?.version, 1);
    const client = launch(context, caller, [path, key, JSON.stringify(capability)]);
    const serverPeer = (await client.next()).peer;
    const clientPeer = (await server.next()).peer;
    assert.deepEqual(serverPeer, { pidAtProbe: server.child.pid, uid, executable });
    assert.deepEqual(clientPeer, { pidAtProbe: client.child.pid, uid, executable });
    assert.equal((await client.next()).result, "accepted");
    assert.deepEqual(await client.exit, [0, null]);
    context.diagnostic(JSON.stringify({ label, serverPeer, clientPeer, listener, caller, validation, launchDigests: [installed.get(listener), installed.get(caller)] }));
    server.child.send("close");
    assert.deepEqual(await server.exit, [0, null]);
  }
  await writeFile(join(credential, "fleet-review-token"), "invalid token\n");
  const rejected = launch(context, connector, [path, key, credential]);
  const validation = await rejected.next();
  assert.equal(validation.validator, "Fleet credential source could not be verified");
  context.diagnostic(JSON.stringify({ label: "malformed synthetic token", validation }));
  await rejected.next();
  rejected.child.send("close");
  assert.deepEqual(await rejected.exit, [0, null]);
});

void test("private installed-length path, bad ownership and live path protection", darwin, async context => {
  const { directory, path, root, installedLength } = await workspace(context);
  async function refused(candidate: string, message: RegExp) {
    await assert.rejects(async () => { await (await start(candidate, fixtureKey, undefined, clock().deadline)).close(); }, message);
  }
  await refused(relative(process.cwd(), path), /absolute socket path/u);
  const darwinPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...darwinPlatform, value: "linux" });
  try { await refused(path, /Darwin absolute socket path required/u); }
  finally { Object.defineProperty(process, "platform", darwinPlatform); }
  await refused(join(root, "x".repeat(104)), /path-too-long/u);
  await symlink(root, directory);
  await refused(path, /directory-refused/u);
  await rm(directory);
  await mkdir(directory).then(() => chmod(directory, 0o755));
  const getuid = context.mock.method(process as NodeJS.Process & { getuid(): number }, "getuid", () => 123456);
  try { await refused(path, /directory-refused/u); }
  finally { getuid.mock.restore(); }
  const listener = await start(path, fixtureKey, undefined, clock().deadline);
  context.after(listener.close);
  assert.equal(Buffer.byteLength(path), installedLength);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  const entry = await lstat(path);
  assert.equal(entry.mode & 0o777, 0o600);
  await refused(path, /socket-exists/u);
  assert.equal((await lstat(path)).ino, entry.ino);
  await chmod(path, 0o660);
  await assert.rejects(async () => (await request(path, listener.capability, fixtureKey)).destroy(), /not private/u);
  context.diagnostic(`Private socket path measured ${installedLength} bytes`);
});

void test("stale socket recovery, version and generation refusal", darwin, async context => {
  const { root, path } = await workspace(context);
  const entry = await install(root, "connector", "connector");
  const key = join(root, "key");
  await writeFile(key, fixtureKey, { mode: 0o600 });
  const crashed = launch(context, entry, [path, key, root]);
  await crashed.next();
  const { capability: stale } = await crashed.next();
  assert.ok(stale);
  crashed.child.kill("SIGKILL");
  assert.deepEqual(await crashed.exit, [null, "SIGKILL"]);
  assert.equal((await lstat(path)).isSocket(), true);
  const listener = await start(path, fixtureKey, undefined, clock().deadline);
  context.after(listener.close);
  assert.equal(listener.capability.version, 1);
  assert.notEqual(listener.capability.generation, stale.generation);
  for (const capability of [stale, { ...listener.capability, version: 0 }]) {
    await (await watch(listener, () => request(path, capability, fixtureKey))).expect("stale");
  }
});

async function watch(listener: Awaited<ReturnType<typeof start>>, connect: () => ReturnType<typeof rawConnect>) {
  const connection = listener.connected(), refusal = listener.refused(), socket = await connect();
  const [peer] = await connection, closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  return { socket, async expect(reason: string, action?: string | (() => void)) {
    try {
      socket.resume();
      if (typeof action === "string") {
        const before = socket.bytesWritten;
        socket.write(action);
        assert.ok(socket.bytesWritten > before, "Refusal payload was not written");
      } else action?.();
      if (reason === "drain-deadline" || reason === "connection-cap") assert.equal(peer.destroyed, true, reason);
      function verify([actual, ended]: [string, typeof peer]) {
        assert.equal(actual, reason);
        assert.equal(ended, peer);
        assert.equal(peer.destroyed, true, reason);
      }
      const reply = once(socket, "data").then(() => assert.fail("Unexpected reply before refusal"));
      await Promise.race([refusal.then(verify), closed.then(() => { assert.fail("Closed without terminal reason"); }), reply]);
      await closed;
    } finally { peer.destroy(); }
  } };
}

void test("machine proof refuses independent wrong keys", darwin, async context => {
  const { path } = await workspace(context), timer = clock();
  const listener = await start(path, fixtureKey, undefined, timer.deadline);
  context.after(listener.close);
  const wrong = Buffer.alloc(32, 7), caller = await watch(listener, () => rawConnect(path));
  await assert.rejects(authenticateLocalServer(caller.socket, wrong, observe, domain), /server-proof/u);
  await caller.expect("local-socket-timeout", () => timer.advance(2));
  const peer = await watch(listener, () => rawConnect(path)), client = "f".repeat(64);
  peer.socket.write(`${domain} client ${client}\n`);
  const [, , server] = (await readLocalLine(peer.socket, 1024, observe)).split(" ");
  assert.match(server!, /^[0-9a-f]{64}$/u);
  const proof = createHmac("sha256", wrong).update(`${domain}\nclient\n${client}\n${server}`).digest("hex");
  await peer.expect("local-auth-client-proof", `client-proof ${proof}\n`);
});

function clock() {
  const scheduled: [number, AbortController][] = [];
  const events = new EventEmitter();
  return {
    armed: () => once(events, "armed"),
    deadline: (milliseconds: number) => {
      const controller = new AbortController();
      scheduled.push([milliseconds, controller]);
      events.emit("armed");
      return controller.signal;
    },
    advance(count: number, elapsed = 1_001) {
      assert.equal(scheduled.length, count);
      const [milliseconds, controller] = scheduled[count - 1]!;
      assert.equal(milliseconds, 1_000);
      assert.equal(getEventListeners(controller.signal, "abort").length, 1);
      if (elapsed >= milliseconds) controller.abort();
    },
  };
}
for (const [stage, count] of [["hello", 1], ["proof", 2], ["request", 3]] as const) {
  void test(`${stage} silence expires at its own deadline`, darwin, async context => {
    const { path } = await workspace(context), timer = clock();
    const listener = await start(path, fixtureKey, undefined, timer.deadline);
    context.after(listener.close);
    const armed = timer.armed(), peer = await watch(listener, () => rawConnect(path)), { socket } = peer;
    if (stage === "proof") {
      socket.write(`${domain} client ${"f".repeat(64)}\n`);
      assert.match(await readLocalLine(socket, 1024, observe), / server /u);
    }
    if (stage === "request") await authenticateLocalServer(socket, fixtureKey, observe, domain);
    await armed;
    await peer.expect("local-socket-timeout", () => timer.advance(count));
  });
}

void test("oversized request is refused by the size limit", darwin, async context => {
  const { path } = await workspace(context), listener = await start(path, fixtureKey, undefined, clock().deadline);
  context.after(listener.close);
  const peer = await watch(listener, () => rawConnect(path));
  await authenticateLocalServer(peer.socket, fixtureKey, observe, domain);
  await peer.expect("local-socket-too-large", " ".repeat(256) + JSON.stringify(listener.capability) + "\n");
});

void test("connection cap refuses excess and disconnect releases capacity", darwin, async context => {
  const { path } = await workspace(context), listener = await start(path, fixtureKey, undefined, clock().deadline);
  context.after(listener.close);
  const held = await request(path, listener.capability, fixtureKey, true);
  try {
    assert.equal(await readLocalLine(held, 32, observe), "held");
    await (await watch(listener, () => rawConnect(path))).expect("connection-cap");
  } finally {
    const released = listener.released();
    held.destroy();
    await released;
  }
  const next = await request(path, listener.capability, fixtureKey);
  try { assert.equal(await readLocalLine(next, 32, observe), "accepted"); } finally { next.destroy(); }
});

void test("restart deadline drains a held socket and changes generation", darwin, async context => {
  const { path } = await workspace(context), timer = clock();
  const listener = await start(path, fixtureKey, undefined, timer.deadline);
  context.after(listener.close);
  const peer = await watch(listener, () => request(path, listener.capability, fixtureKey, true));
  const held = await readLocalLine(peer.socket, 32, observe);
  peer.socket.resume();
  assert.equal(held, "held");
  const began = performance.now(), drain = listener.close();
  await peer.expect("drain-deadline", () => timer.advance(4));
  await drain;
  context.diagnostic(`Drain after clock step took ${(performance.now() - began).toFixed(2)} ms`);
  const next = await start(path, fixtureKey, undefined, clock().deadline);
  context.after(next.close);
  assert.notEqual(next.capability.generation, listener.capability.generation);
  const socket = await request(path, next.capability, fixtureKey);
  try { assert.equal(await readLocalLine(socket, 32, observe), "accepted"); } finally { socket.destroy(); }
});
