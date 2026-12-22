import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { withServiceCommandPolicy, type ToolRun } from "../src/command-policy.ts";
import { durableReplaceFile as replaceFile, NativeMoveError } from "../src/native-file.ts";
import { withIsolatedPowerShell, withWindowsScriptSignal } from "../src/windows-powershell.ts";
import { nativeFilePeer, readAnswer, toolRun } from "@cairn/host-service/native-file/testing";

// These cases stand in for execFile, so no call may reach the process-wide PowerShell session.
const durableReplaceFile: typeof replaceFile = (...args) => withIsolatedPowerShell(() => replaceFile(...args));

for (const scenario of ["published", "refused", "lost reply", "held readback", "short deadline"] as const) {
  void test(`Windows publication reports ${scenario} within one retry budget`, async context => {
    const owned = await fixture(context, [0], false);
    const timeouts: number[] = [];
    const readbacks: number[] = [];
    const replacing = durableReplaceFile(owned.source, owned.target, {
      ...owned.runtime,
      ...(scenario === "short deadline" ? { deadline: 150 } : {}),
      publication: {
        run: async (_script: string, remaining: number) => {
          timeouts.push(remaining);
          owned.state.elapsed += 25;
          const code = scenario === "refused" ? 87
            : scenario === "short deadline" || scenario === "published" && timeouts.length < 3 ? 32 : 0;
          if (code !== 0) return toolRun({ status: "failed", step: "move-file-replace-write-through", nativeErrorCode: code }, 1);
          await rename(owned.source, owned.target);
          if (scenario === "lost reply") return { exitCode: 1, stdout: "", stderr: "" };
          return toolRun({ status: "moved" });
        },
        verify: async (remaining: number) => {
          readbacks.push(remaining);
          if (scenario === "held readback" && readbacks.length === 1) {
            throw new NativeMoveError("unconfirmed", "readback", "Readback held", 5);
          }
          assert.equal(await readFile(owned.target, "utf8"), "next");
        },
      },
    });
    if (scenario === "refused") await assert.rejects(replacing, { outcome: "confirmed-refused", nativeCode: 87 });
    else if (scenario === "lost reply") await assert.rejects(replacing, { outcome: "unconfirmed" });
    else if (scenario === "short deadline") await assert.rejects(replacing, { outcome: "confirmed-refused", nativeCode: 32 });
    else await replacing;
    assert.deepEqual(timeouts, scenario === "published" ? [10_000, 9_875, 9_650]
      : scenario === "short deadline" ? [150, 25] : [10_000]);
    assert.deepEqual(readbacks, scenario === "published" ? [9_625] : scenario === "held readback" ? [9_975, 9_875] : []);
    if (scenario === "refused" || scenario === "short deadline") {
      assert.equal(await readFile(owned.source, "utf8"), "next");
      await assert.rejects(stat(owned.target), { code: "ENOENT" });
    } else {
      assert.equal(await readFile(owned.target, "utf8"), "next");
    }
  });
}


void test("Windows publication shares one attempt budget between snapshot, move and readback", async context => {
  const owned = await fixture(context, [0]);
  const snapshots: number[] = [];
  const moves: number[] = [];
  const reads: number[] = [];
  const baseline = { identity: "1:0:7", digest: "a".repeat(64) };
  const publication = {
    snapshot: (remaining: number) => {
      snapshots.push(remaining);
      owned.state.elapsed += 25;
      if (snapshots.length === 1) return Promise.reject(new NativeMoveError("confirmed-refused", "check baseline", "Baseline held", 32));
      return Promise.resolve(baseline);
    },
    run: async (script: string, remaining: number) => {
      moves.push(remaining);
      assert.match(script, /CairnNativePublicationApi\]::Move\([^\n]+, \$true\)/u);
      assert.ok(script.includes(baseline.digest));
      if (moves.length < 6) return toolRun({ status: "failed", step: "move-file-replace-write-through", nativeErrorCode: 32 }, 1);
      await rename(owned.source, owned.target);
      return toolRun({ status: "moved" });
    },
    verify: (remaining: number) => {
      reads.push(remaining);
      return Promise.reject(new NativeMoveError("unconfirmed", "readback", "Readback held", 5));
    },
  };
  await assert.rejects(durableReplaceFile(owned.source, owned.target, { ...owned.runtime, publication }),
    { outcome: "unconfirmed", nativeCode: 5 });
  assert.deepEqual(snapshots, [10_000, 9_875]);
  assert.deepEqual(moves, [9_850, 9_650, 9_250, 8_450, 6_850, 4_850]);
  assert.deepEqual(reads, [4_850, 2_850]);
  assert.equal(await readFile(owned.target, "utf8"), "next");
});

for (const dispatched of [false, true]) {
  void test(`Windows publication handles deadline expiry with dispatch ${dispatched}`, async context => {
    const owned = await fixture(context, [0], false);
    const expiration = new AbortController();
    const ready = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    const runner = durableReplaceFile(owned.source, owned.target, {
      ...owned.runtime,
      deadline: 150,
      timeoutSignal: () => expiration.signal,
      publication: {
        run: async () => {
          if (dispatched) await rename(owned.source, owned.target);
          ready.resolve();
          await drained.promise;
          return { exitCode: 1, stdout: "", stderr: "", beforeDispatch: !dispatched };
        },
        verify: () => assert.fail("expired move has no receipt"),
      },
    });
    const failure = runner.catch((error: unknown) => error);
    try {
      assert.equal(await Promise.race([ready.promise.then(() => "runner ready"), failure]), "runner ready");
      owned.state.elapsed = 150;
      expiration.abort();
      if (dispatched) {
        const nextTurn = new Promise(resolve => setImmediate(resolve, "runner still draining"));
        assert.equal(await Promise.race([failure, nextTurn]), "runner still draining");
      }
    } finally { drained.resolve(); }
    const error = await failure;
    assert.ok(error instanceof NativeMoveError, String(error));
    assert.equal(error.outcome, dispatched ? "unconfirmed" : "confirmed-refused");
    assert.deepEqual(owned.state.delays, []);
    assert.equal(await readFile(dispatched ? owned.target : owned.source, "utf8"), "next");
  });
}
void test("a stalled Windows publication capture expires as unconfirmed", async context => {
  const owned = await fixture(context, [0], false);
  const started = Promise.withResolvers<void>();
  const capture = Promise.withResolvers<ToolRun>();
  const expiration = new AbortController();
  const timeouts: number[] = [];
  const timing = {
    ...owned.runtime,
    deadline: 150,
    timeoutSignal: (remaining: number) => { timeouts.push(remaining); return expiration.signal; },
  };
  const replacing = withServiceCommandPolicy({
    capture: () => { started.resolve(); return capture.promise; },
    session: () => assert.fail("must use standalone capture"),
  }, () => durableReplaceFile(owned.source, owned.target, {
    ...timing,
    publication: { verify: () => assert.fail("move has no receipt") },
  }));
  const outcome = replacing.then(() => "published", (error: unknown) => error);
  try {
    await started.promise;
    owned.state.elapsed = 151;
    expiration.abort();
    const failure = await Promise.race([outcome, new Promise(resolve => setImmediate(resolve, "capture still pending"))]);
    assert.ok(failure instanceof NativeMoveError, String(failure));
    assert.equal(failure.outcome, "unconfirmed");
    assert.equal(failure.operation, "move");
    assert.deepEqual(timeouts, [150]);
    assert.deepEqual(owned.state.delays, []);
  } finally {
    capture.resolve({ exitCode: 1, stdout: "", stderr: "" });
    await outcome;
  }
});

async function fixture(context: TestContext, errors: (number | null | undefined)[] = [5, 0], targetExists = true) {
  const root = await mkdtemp(join(tmpdir(), "cairn-replace-retry-"));
  const source = join(root, "source.tmp");
  const target = join(root, "status.json");
  await writeFile(source, "next", { mode: 0o600 });
  if (targetExists) await writeFile(target, "previous", { mode: 0o600 });
  const state = { elapsed: 0, attempts: 0, cost: 0, delays: [] as number[], timeouts: [] as number[],
    changed: "", reparse: "", foreignVolume: "", wrongReadback: false,
    onDelay: async () => {}, onRead: () => {}, onProcessClose: async () => {}, invalid: false };
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const peer = nativeFilePeer({ errors, errorMessage: "native failure",
    onReplace: (attempt, timeout) => { state.attempts = attempt; state.timeouts.push(timeout); state.elapsed += state.cost; if (state.cost > timeout) throw new Error("native call timed out"); },
    onMove: rename,
    failureStep: () => state.invalid ? "native-api" : "move-file-replace-write-through",
    read: async (path) => {
      state.onRead();
      const metadata = await stat(path, { bigint: true });
      const fileId = path === state.changed || (state.wrongReadback && path === target)
        ? "FFFFFFFFFFFFFFFF" : metadata.ino.toString(16).padStart(16, "0");
      return readAnswer({ volume: path === state.foreignVolume ? "00000002" : "00000001", fileId,
        reparse: path === state.reparse, realPath: `C:\\scratch\\${basename(path)}` });
    },
  });
  const mocked = context.mock.method(childProcess, "execFile", (program: string, args: string[], settings: childProcess.ExecFileOptionsWithStringEncoding,
    callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    const child = new EventEmitter();
    peer(program, args, settings, (error, stdout, stderr) => {
      callback(error, stdout, stderr);
      void state.onProcessClose().then(() => child.emit("close"));
    });
    return child;
  });
  syncBuiltinESMExports();
  context.after(async () => {
    Object.defineProperty(process, "platform", { value: platform });
    mocked.mock.restore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const runtime = { stillOwned: () => true, now: () => state.elapsed, after: async (milliseconds: number) => {
    state.delays.push(milliseconds); state.elapsed += milliseconds; await state.onDelay();
  } };
  return { root, source, target, state, runtime, replace: () => durableReplaceFile(source, target, runtime) };
}

void test("Windows replacement without ownership makes one attempt and preserves native denial", async (context) => {
  const owned = await fixture(context, [5, 0]);
  const runtime = { now: owned.runtime.now, after: owned.runtime.after };
  const failure = await durableReplaceFile(owned.source, owned.target, runtime).catch((error: unknown) => error);
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "NATIVE_REPLACE_WINDOWS_FAILED");
  const cause = failure.cause as Record<string, unknown>;
  assert.equal(cause.firstNativeError, 5);
  assert.equal(cause.finalNativeError, 5);
  assert.equal(cause.attemptCount, 1);
  assert.equal(owned.state.attempts, 1);
  assert.deepEqual(owned.state.delays, []);
  assert.equal(await readFile(owned.target, "utf8"), "previous");
});

void test("a signalled Windows replacement retains numeric retry evidence", async context => {
  const owned = await fixture(context, [32, 0]);
  await withWindowsScriptSignal(new AbortController().signal, owned.replace);
  assert.equal(owned.state.attempts, 2);
  assert.equal(await readFile(owned.target, "utf8"), "next");
});

void test("a cancelled Windows replacement waits for the move process to close", async context => {
  const owned = await fixture(context, [5]);
  const controller = new AbortController();
  const callbackReturned = Promise.withResolvers<void>();
  const processExited = Promise.withResolvers<void>();
  owned.state.onProcessClose = async () => {
    if (owned.state.attempts === 0) return;
    controller.abort();
    callbackReturned.resolve();
    await processExited.promise;
  };
  let returned = false;
  const failure = withWindowsScriptSignal(controller.signal, () =>
    durableReplaceFile(owned.source, owned.target)).catch((error: unknown) => error).finally(() => { returned = true; });
  try {
    await callbackReturned.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(returned, false);
    assert.equal(await readFile(owned.target, "utf8"), "previous");
  } finally { processExited.resolve(); }
  assert.match(String(await failure), /NATIVE_REPLACE_WINDOWS_FAILED/u);
});

for (const nativeErrorCode of [5, 32]) {
  void test(`Windows replacement retries numeric ${nativeErrorCode} after an explicit reader release`, async (context) => {
    const owned = await fixture(context, [nativeErrorCode, 0]);
    let releaseReader!: () => void;
    const readerClosed = new Promise<void>((settle) => { releaseReader = settle; });
    let retryReady!: () => void;
    const ready = new Promise<void>((settle) => { retryReady = settle; });
    owned.state.onDelay = async () => { retryReady(); await readerClosed; };
    const replacing = owned.replace();
    const observed = await Promise.race([ready.then(() => "ready"), replacing.then(() => "finished", () => "failed")]);
    assert.equal(observed, "ready");
    assert.equal(owned.state.attempts, 1);
    assert.equal(await readFile(owned.target, "utf8"), "previous");
    releaseReader();
    await replacing;
    assert.equal(owned.state.attempts, 2);
    assert.equal(await readFile(owned.target, "utf8"), "next");
    await assert.rejects(stat(owned.source), { code: "ENOENT" });
    assert.deepEqual(owned.state.timeouts, [120_000, 120_000]);
  });
}

void test("Windows replacement has eight attempts and growing delays under one budget", async (context) => {
  const owned = await fixture(context, [5, 32]);
  const failure = await owned.replace().catch((error: unknown) => error);
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "NATIVE_REPLACE_WINDOWS_FAILED");
  const cause = failure.cause as Record<string, unknown>;
  assert.equal(cause.attemptCount, 8);
  assert.equal(cause.firstNativeError, 5);
  assert.equal(cause.finalNativeError, 32);
  assert.deepEqual(owned.state.delays, [100, 200, 400, 800, 1_600, 2_000, 2_000]);
  assert.equal(await readFile(owned.target, "utf8"), "previous");
  assert.equal(await readFile(owned.source, "utf8"), "next");
});

for (const boundary of ["delay", "revalidation"]) void test(`Windows replacement refuses a retry after caller ownership is lost during ${boundary}`, async (context) => {
  const owned = await fixture(context);
  let stillOwned = true;
  let ownershipChecks = 0;
  let releaseReader!: () => void;
  const readerClosed = new Promise<void>((settle) => { releaseReader = settle; });
  let retryReady!: () => void;
  const ready = new Promise<void>((settle) => { retryReady = settle; });
  owned.state.onDelay = async () => { retryReady(); await readerClosed; };
  const dependencies = { ...owned.runtime, stillOwned: () => { ownershipChecks += 1; return stillOwned; } };
  const replacing = durableReplaceFile(owned.source, owned.target, dependencies);
  const failure = replacing.catch((error: unknown) => error);
  assert.equal(await Promise.race([ready.then(() => "ready"), failure.then(() => "finished")]), "ready");
  assert.equal(ownershipChecks, 0);
  if (boundary === "delay") stillOwned = false;
  else owned.state.onRead = () => { stillOwned = false; };
  releaseReader();
  const error = await failure;
  assert.ok(error instanceof Error);
  assert.equal(error.message, "NATIVE_REPLACE_WINDOWS_FAILED");
  const cause = error.cause as Record<string, unknown>;
  assert.equal(cause.stage, "ownership-lost");
  assert.equal(cause.firstNativeError, 5);
  assert.equal(cause.finalNativeError, 5);
  assert.equal(cause.attemptCount, 1);
  assert.equal(ownershipChecks, boundary === "delay" ? 1 : 2);
  assert.equal(owned.state.attempts, 1);
  assert.equal(await readFile(owned.target, "utf8"), "previous");
  assert.equal(await readFile(owned.source, "utf8"), "next");
});

void test("Windows process execution consumes the retry budget", async (context) => {
  const owned = await fixture(context, [5]);
  owned.state.cost = 4_900;
  const failure = await owned.replace().catch((error: unknown) => error);
  assert.ok(failure instanceof Error);
  assert.equal((failure.cause as Record<string, unknown>).attemptCount, 2);
  assert.deepEqual(owned.state.timeouts, [120_000, 120_000]);
  assert.ok(owned.state.elapsed <= 10_000);
});

for (const nativeErrorCode of [undefined, null, 87]) {
  void test(`Windows replacement does not retry missing or nonretryable evidence ${String(nativeErrorCode)}`, async (context) => {
    const owned = await fixture(context, [nativeErrorCode]);
    await assert.rejects(owned.replace(), /NATIVE_REPLACE_WINDOWS_FAILED/u);
    assert.equal(owned.state.attempts, 1);
    assert.deepEqual(owned.state.delays, []);
  });
}

for (const changedPath of ["source", "parent"] as const) {
  void test(`Windows replacement revalidates the ${changedPath} before retrying`, async (context) => {
    const owned = await fixture(context);
    owned.state.onDelay = () => { owned.state.changed = changedPath === "source" ? owned.source : owned.root; return Promise.resolve(); };
    const failure = await owned.replace().catch((error: unknown) => error);
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, "NATIVE_REPLACE_WINDOWS_FAILED");
    assert.equal((failure.cause as Record<string, unknown>).stage, "retry-identity");
    assert.equal((failure.cause as Record<string, unknown>).firstNativeError, 5);
    assert.equal(owned.state.attempts, 1);
    assert.equal(await readFile(owned.target, "utf8"), "previous");
  });
}

void test("Windows replacement can create a missing target", async (context) => {
  const owned = await fixture(context, [0], false);
  await owned.replace();
  assert.equal(owned.state.attempts, 1);
  assert.equal(await readFile(owned.target, "utf8"), "next");
});

void test("Windows replacement never retries a moved target with the wrong identity", async (context) => {
  const owned = await fixture(context, [0]);
  owned.state.wrongReadback = true;
  await assert.rejects(owned.replace(), /NATIVE_REPLACE_TARGET_READBACK_FAILED/u);
  assert.equal(owned.state.attempts, 1);
});

for (const refusal of ["reparse", "volume"] as const) {
  void test(`Windows replacement still refuses ${refusal} before moving`, async (context) => {
    const owned = await fixture(context, [0]);
    if (refusal === "reparse") owned.state.reparse = owned.source;
    else owned.state.foreignVolume = owned.root;
    await assert.rejects(owned.replace());
    assert.equal(owned.state.attempts, 0);
  });
}
