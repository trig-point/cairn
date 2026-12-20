import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSettingsResetServer } from "../src/settings-reset.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";

const testOptions = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

async function exchange(socketPath: string, text: string): Promise<unknown> {
  return await new Promise<unknown>((resolveReply, rejectReply) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    socket.once("error", rejectReply);
    socket.once("connect", () => socket.end(text));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => {
      try {
        resolveReply(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error: unknown) {
        rejectReply(error instanceof Error ? error : new Error("invalid reply"));
      }
    });
  });
}

void test("real IPC resets one key and all pins through its writer callback", testOptions, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "reset-ipc-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  const keys: string[] = [];
  const server = await startSettingsResetServer({ socketPath, reset: (key) => {
    keys.push(key);
    return Promise.resolve({ appliedVersion: "fixture-version" });
  } });
  try {
    await context.test("the socket and directory expose owner-only POSIX modes", {
      skip: process.platform === "win32" ? "Named pipes do not expose POSIX socket modes" : false,
    }, async () => {
      assert.equal((await lstat(directory)).mode & 0o777, 0o700);
      assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
    });
    assert.deepEqual(await exchange(socketPath, '{"key":"MODEL_DEFAULT"}\n'),
      { ok: true, result: { appliedVersion: "fixture-version" } });
    assert.deepEqual(await exchange(socketPath, '{"key":"all"}\n'),
      { ok: true, result: { appliedVersion: "fixture-version" } });
    assert.deepEqual(keys, ["MODEL_DEFAULT", "all"]);
  } finally {
    await server.close();
    await server.close();
    await assert.rejects(lstat(socketPath), { code: "ENOENT" });
    await rm(directory, { recursive: true, force: true });
  }
});

void test("missing, malformed, unknown and oversized requests never invoke the writer", testOptions, async () => {
  const directory = await mkdtemp(join(tmpdir(), "reset-invalid-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  let resets = 0;
  const server = await startSettingsResetServer({ socketPath, reset: () => { resets += 1; return Promise.resolve({}); } });
  try {
    for (const text of ["{}\n", "{bad}\n", '{"key":"SECRET_TOKEN"}\n',
      '{"key":"MODEL_DEFAULT","value":"hidden"}\n', '{"key":"all"}\n{"key":"all"}\n', "x".repeat(16_385)]) {
      assert.deepEqual(await exchange(socketPath, text), { ok: false, error: "reset-failed" });
    }
    assert.equal(resets, 0);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("an empty request ending at EOF never invokes the writer", {
  ...testOptions, skip: process.platform === "win32" ? "Windows named pipes close both directions when the client ends" : false,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "reset-empty-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  let resets = 0;
  const server = await startSettingsResetServer({ socketPath, reset: () => { resets += 1; return Promise.resolve({}); } });
  try {
    assert.deepEqual(await exchange(socketPath, ""), { ok: false, error: "reset-failed" });
    assert.equal(resets, 0);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("writer failures and empty results produce a fixed failure without values", testOptions, async () => {
  const directory = await mkdtemp(join(tmpdir(), "reset-failed-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  const server = await startSettingsResetServer({ socketPath, reset: (key) => {
    if (key === "all") return Promise.resolve(undefined);
    return Promise.reject(new Error("secret-setting-value"));
  } });
  try {
    assert.deepEqual(await exchange(socketPath, '{"key":"MODEL_DEFAULT"}\n'), { ok: false, error: "reset-failed" });
    assert.deepEqual(await exchange(socketPath, '{"key":"all"}\n'), { ok: false, error: "reset-failed" });
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("closing waits for a writer that already began before releasing the listener", testOptions, async () => {
  const directory = await mkdtemp(join(tmpdir(), "reset-drain-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, directory).socketPath;
  let announceStarted: () => void = () => undefined;
  const started = new Promise<void>((resolveStarted) => { announceStarted = resolveStarted; });
  let finishReset: () => void = () => undefined;
  const readyToFinish = new Promise<void>((resolveFinished) => { finishReset = resolveFinished; });
  const events: string[] = [];
  const server = await startSettingsResetServer({ socketPath, reset: async () => {
    events.push("started");
    announceStarted();
    await readyToFinish;
    events.push("finished");
    return {};
  } });
  const socket = connect(socketPath);
  socket.on("error", () => socket.destroy());
  socket.once("connect", () => socket.write('{"key":"all"}\n'));
  try {
    await started;
    const closed = server.close().then(() => { events.push("closed"); });
    finishReset();
    await closed;
    assert.deepEqual(events, ["started", "finished", "closed"]);
  } finally {
    finishReset();
    socket.destroy();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("restart recovers the owned socket left by a killed reset process", {
  ...testOptions, skip: process.platform === "win32" ? "Named pipes leave no filesystem socket inode after process exit" : false,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "reset-killed-"));
  const socketPath = join(directory, "reset.sock");
  const child = fork(new URL("./fixtures/settings-reset-child.mts", import.meta.url), [socketPath], {
    execArgv: ["--experimental-strip-types"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  let server: Awaited<ReturnType<typeof startSettingsResetServer>> | undefined;
  try {
    assert.deepEqual(await once(child, "message"), ["listening", undefined]);
    const previous = await lstat(socketPath);
    assert.equal(previous.isSocket(), true);
    assert.equal(previous.uid, process.getuid?.());
    assert.equal(child.kill("SIGKILL"), true);
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    assert.equal((await lstat(socketPath)).ino, previous.ino);
    server = await startSettingsResetServer({ socketPath, reset: () => Promise.resolve({ recovered: true }) });
    assert.deepEqual(await exchange(socketPath, '{"key":"all"}\n'), { ok: true, result: { recovered: true } });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("startup refuses a live listener, symlink and foreign socket owner", {
  ...testOptions, skip: process.platform === "win32" ? "Named pipes have no POSIX socket inode, symlink or uid owner" : false,
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "reset-refused-"));
  const socketPath = join(directory, "reset.sock");
  const server = await startSettingsResetServer({ socketPath, reset: () => Promise.resolve({ original: true }) });
  const original = await lstat(socketPath);
  try {
    await assert.rejects(startSettingsResetServer({ socketPath, reset: () => Promise.resolve({}) }), /reset-socket-exists/u);
    assert.equal((await lstat(socketPath)).ino, original.ino);
    const linkPath = join(directory, "link.sock");
    await symlink(socketPath, linkPath);
    await assert.rejects(startSettingsResetServer({ socketPath: linkPath, reset: () => Promise.resolve({}) }), /reset-socket-exists/u);
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
    const unixProcess = process as typeof process & { getuid(): number };
    const actualUid = unixProcess.getuid();
    let uidReads = 0;
    context.mock.method(unixProcess, "getuid", () => uidReads++ === 0 ? actualUid : actualUid + 1);
    await assert.rejects(startSettingsResetServer({ socketPath, reset: () => Promise.resolve({}) }), /reset-socket-exists/u);
    context.mock.restoreAll();
    assert.equal((await lstat(socketPath)).ino, original.ino);
    assert.deepEqual(await exchange(socketPath, '{"key":"all"}\n'), { ok: true, result: { original: true } });
  } finally {
    context.mock.restoreAll();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
