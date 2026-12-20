import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as files from "node:fs/promises";
import { userInfo, tmpdir } from "node:os";
import { darwinPrivateTempDirectory, darwinSigningFiles } from "../../../test-support/darwin-file-fixtures.mts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMacToolRunner } from "../src/herdr-signing/mac-tools.ts";
import { readKeychainCertificates } from "../src/herdr-signing/discovery.ts";
import { X509Certificate } from "node:crypto";
import { readPrivateKeyInventory } from "../src/herdr-signing/key-record.ts";
import { test, type TestContext } from "node:test";
import { tryTakeRunLock } from "@cairn/host-service";
import { discardPending } from "../src/herdr-signing/discard.ts";
import { refuseRecordedSwap, snapshotTarget, swapSignedCopy, type SigningFiles } from "../src/herdr-signing/swap.ts";
import { discardCurrentAccount, runSignHerdrCommand, signHerdr } from "../src/herdr-signing/sign-herdr.ts";
import { acquireSigningLock, signingState, writePendingMarker, type SigningState } from "../src/herdr-signing/state.ts";

const signingFiles = { ...files, ...darwinSigningFiles };

for (const failure of ["copy", "rollback", "swap", "cleanup", "existing-owned-name"]) {
  void test(`filesystem ${failure} failure preserves or explicitly reports original/rollback bytes`, async () => {
    const directory = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-swap-")));
    const target = join(directory, "herdr");
    const marker = join(directory, "pending.json");
    await files.writeFile(target, "original", { mode: 0o755 });
    const overrides: Partial<SigningFiles> = {};
    if (failure === "copy") overrides.copyFile = () => Promise.reject(new Error("controlled copy failure"));
    if (failure === "rollback") overrides.link = () => Promise.reject(new Error("controlled rollback failure"));
    if (failure === "swap") overrides.rename = (source, destination) => destination === target ? Promise.reject(new Error("controlled rename failure")) : files.rename(source, destination);
    if (failure === "cleanup") overrides.unlink = (path) => path === marker ? Promise.reject(new Error("controlled cleanup failure")) : files.unlink(path);
    if (failure === "existing-owned-name") await files.writeFile(target + ".pre-sign", "unrelated", { mode: 0o600 });
    const expected = failure === "copy" ? "binary-copy-failed" : failure === "rollback" || failure === "existing-owned-name" ? "rollback-preparation-failed" : failure === "swap" ? "binary-swap-failed" : "signed-cleanup-failed";
    try {
      await assert.rejects(swapSignedCopy({ snapshot: await snapshotTarget(target, signingFiles), marker, uid: uid(), files: { ...signingFiles, ...overrides }, sign: async (copy) => {
        if (failure === "cleanup") await assert.rejects(refuseRecordedSwap(marker, uid(), signingFiles), /target matches original/);
        await files.appendFile(copy, "-signed");
      } }), new RegExp(expected));
      assert.equal(await files.readFile(target, "utf8"), failure === "cleanup" ? "original-signed" : "original");
      if (failure === "swap" || failure === "cleanup") assert.equal(await files.readFile(target + ".pre-sign", "utf8"), "original");
      if (failure === "existing-owned-name") assert.equal(await files.readFile(target + ".pre-sign", "utf8"), "unrelated");
      if (failure === "cleanup") {
        await assert.rejects(refuseRecordedSwap(marker, uid(), { ...signingFiles, access: () => Promise.reject(new Error("read-only")) }), /target matches signed candidate/);
        await assert.rejects(refuseRecordedSwap(marker, uid(), { ...signingFiles, realpath: (() => Promise.resolve(target + ".alias")) as unknown as typeof files.realpath }), /target unavailable/);
        await files.appendFile(target, "-external");
        await assert.rejects(refuseRecordedSwap(marker, uid(), signingFiles), /target matches neither recorded identity/);
        await files.unlink(marker);
        await writePendingMarker(marker, { target });
        await assert.rejects(refuseRecordedSwap(marker, uid(), signingFiles), /recorded identities unavailable/);
      }
    } finally { await files.rm(directory, { recursive: true, force: true }); }
  });
}

void test("publishing a swap journal cannot overwrite a concurrent upgrade", async () => {
  const directory = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-swap-race-")));
  const target = join(directory, "herdr");
  const marker = join(directory, "pending.json");
  try {
    await files.writeFile(target, "original", { mode: 0o755 });
    await assert.rejects(swapSignedCopy({
      snapshot: await snapshotTarget(target, signingFiles), marker, uid: uid(), sign: copy => files.appendFile(copy, "-signed"),
      files: { ...signingFiles, rename: async (source, destination) => {
        await files.rename(source, destination);
        if (destination === marker) await files.writeFile(target, "new upgrade");
      } },
    }), /binary-changed-during-signing/);
    assert.equal(await files.readFile(target, "utf8"), "new upgrade");
  } finally { await files.rm(directory, { recursive: true, force: true }); }
});

function startNode(args: string[], program = process.execPath) {
  return spawn(program, args, { stdio: ["pipe", "pipe", "pipe", ...(program === process.execPath ? ["ipc" as const] : [])], windowsHide: true });
}

void test("premature signer exit prints a failure and exits nonzero", async () => {
  const url = new URL("../src/herdr-signing/sign-herdr.ts", import.meta.url).href;
  const child = startNode(["--input-type=module", "-e",
    `const { runSignHerdrCommand } = await import(${JSON.stringify(url)}); await runSignHerdrCommand(["--herdr", "/fixture"], console.log, options => { options.stage("password prompt"); process.exit(0); });`]);
  let errors = "";
  assert.ok(child.stderr);
  child.stderr.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
  assert.deepEqual(await once(child, "close"), [1, null]);
  assert.match(errors, /process exited without a result during password prompt/);
});

async function exitedPid(): Promise<number> {
  const child = startNode(["-e", ""]);
  await once(child, "exit");
  assert.ok(child.pid !== undefined);
  return child.pid;
}

function watchWorker(child: ReturnType<typeof startNode>) {
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  return { closed: once(child, "close"), output: () => output };
}

async function expectExit(worker: string, root: string, phase: string, code: number, mode?: number | string): Promise<string> {
  const result = watchWorker(startNode([worker, root, phase, ...(mode === undefined ? [] : [String(mode)])]));
  assert.deepEqual(await result.closed, [code, null], result.output());
  return result.output();
}

async function interruptSigner(worker: string, root: string, phase: string): Promise<string> {
  const child = startNode([worker, root, phase]);
  const result = watchWorker(child);
  const reached = once(child, "message").then(([message]: unknown[]) => message);
  try { assert.equal(await Promise.race([reached, result.closed.then(result.output)]), phase); }
  finally { child.kill("SIGKILL"); }
  assert.deepEqual(await result.closed, [null, "SIGKILL"], result.output());
  return result.output();
}

async function assertNativeWriterRefusal(worker: string, root: string): Promise<void> {
  const native = startNode(["-i"], "/usr/bin/security");
  const result = watchWorker(native);
  assert.ok(native.pid);
  try {
    await once(native, "spawn");
    assert.match(await expectExit(worker, root, "discard", 1, native.pid), new RegExp(`native signer PID ${native.pid}`));
  } finally { native.stdin?.end(); await result.closed; }
}

type CrashFixture = { worker: string; root: string; phase: string; keychain: string; run: ReturnType<typeof createMacToolRunner> };

void test("macOS discard removes only the recorded pending signing state", { skip: process.platform !== "darwin" }, async t => {
  const run = createMacToolRunner();
  const worker = fileURLToPath(new URL("./helpers/signing-recovery-worker.mts", import.meta.url));
  const security = (...args: string[]) => run({ program: "/usr/bin/security", arguments: args });
  const searchList = await security("list-keychains", "-d", "user");
  for (const phase of ["before-import", "after-import", "partition", "trust", "swap-installed"]) {
    await t.test(`crash at ${phase}`, async t => {
      const root = await files.mkdtemp("/private/tmp/cairn-sign-recover-");
      const keychain = join(root, "isolated.keychain-db");
      try {
        await checkCrashCase(t, { worker, root, phase, keychain, run });
      } finally {
        if (await files.lstat(keychain).then(() => true, () => false)) assert.equal((await security("delete-keychain", keychain)).code, 0);
        await files.rm(root, { recursive: true, force: true });
        assert.equal((await security("list-keychains", "-d", "user")).stdout, searchList.stdout);
      }
    });
  }
});

async function checkCrashCase(t: TestContext, fixture: CrashFixture): Promise<void> {
  await interruptSigner(fixture.worker, fixture.root, fixture.phase);
  const state = signingState(join(fixture.root, "state"));
  if (fixture.phase === "swap-installed") {
    await t.test("refuses while a committed swap is pending", async () => {
      assert.match(await expectExit(fixture.worker, fixture.root, "discard", 1), /swap-pending.*target matches signed candidate/);
    });
    return;
  }
  await discardCrashCase(t, fixture, state);
}

async function discardCrashCase(t: TestContext, { worker, root, phase, keychain, run }: CrashFixture, state: SigningState): Promise<void> {
  const marker = await files.readFile(state.creationMarker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const pending = marker === undefined ? undefined : JSON.parse(marker) as { hash: string; applicationLabel?: string; temporary: string; target: string; keychain: string; phase: string };
  const markerKept = async () => assert.equal(await files.readFile(state.creationMarker, "utf8"), marker);
  if (phase === "before-import") {
    await t.test("refuses while a native signing tool is alive", () => assertNativeWriterRefusal(worker, root));
    await files.rm(pending!.temporary, { recursive: true });
    delete pending!.applicationLabel;
    await files.writeFile(state.creationMarker, JSON.stringify(pending));
  }
  if (phase === "partition") {
    await expectExit(worker, root, "key-only", 0);
    await t.test("keeps the marker while user trust remains for an absent certificate", async () => {
      assert.match(await expectExit(worker, root, "discard", 1, "residual-trust"), /user trust remains for absent certificate/);
    });
    const unsigned = await run({ program: "/usr/bin/codesign", arguments: ["--remove-signature", pending!.target] });
    assert.equal(unsigned.code, 0, unsigned.stderr);
  }
  const decoy = phase === "after-import" ? (await expectExit(worker, root, "decoy", 0)).trim().split("\n").at(-1)! : undefined;
  if (phase === "trust") {
    const ambiguous = (await expectExit(worker, root, "ambiguous", 0)).trim().split("\n").at(-1)!;
    await t.test("refuses a same-name certificate with another fingerprint", async () => {
      assert.match(await expectExit(worker, root, "discard", 1), /ambiguous or unrelated Herdr certificate/);
      await markerKept();
      assert.equal((await readKeychainCertificates(run, keychain)).length, 2);
    });
    assert.equal((await run({ program: "/usr/bin/security", arguments: ["delete-certificate", "-Z", ambiguous, keychain] })).code, 0);
    await t.test("removes trust with the identity and keeps the marker while trust remains", async () => {
      const output = await expectExit(worker, root, "discard", 1, "trust-file");
      assert.match(output, /A macOS dialog may appear to remove trust/);
      assert.match(output, new RegExp(`^identity-trust-remains user trust remains for SHA-1=${pending!.hash}\nRemove the user trust setting`, "m"));
      await markerKept();
      assert.deepEqual(await readKeychainCertificates(run, keychain), []);
    });
    await t.test("keeps the marker while trust settings name the absent certificate", async () => {
      assert.match(await expectExit(worker, root, "discard", 1, "trust-file"),
        new RegExp(`^identity-trust-remains user trust remains for absent certificate SHA-1=${pending!.hash}\nRemove the user trust setting`, "m"));
      await markerKept();
    });
    const untrusted = await run({ program: "/usr/bin/plutil", arguments: ["-remove", `trustList.${pending!.hash}`, join(root, "trust.plist")] });
    assert.equal(untrusted.code, 0, untrusted.stderr);
  }
  if (phase === "before-import") {
    await t.test("a release that cannot remove its retired lock leaves no owner record", async () => {
      await files.unlink(pending!.target);
      const release = await acquireSigningLock(signingState(join(root, "retirement")), pending!.target, uid());
      const retiredState = signingState(join(root, "retirement"));
      await writePendingMarker(retiredState.creationMarker, {});
      await files.writeFile(join(retiredState.lock, "fixture"), "");
      await assert.rejects(release, { code: "ENOTEMPTY" });
      await assert.rejects(files.lstat(retiredState.lock), { code: "ENOENT" });
      await assert.rejects(files.lstat(join(retiredState.lock + ".discarded", "operation.json")), { code: "ENOENT" });
    });
    await t.test("keeps the lock and marker when staging cleanup fails", async () => {
      const staging = pending!.temporary;
      await files.mkdir(staging, { mode: 0o700 });
      await files.writeFile(join(staging, "key.pem"), "fixture", { mode: 0o600 });
      await files.chmod(staging, 0o500);
      try {
        assert.match(await expectExit(worker, root, "discard", 1), /pending marker retained/);
        assert.ok((await files.lstat(state.lock)).isDirectory());
        assert.ok((await files.lstat(state.creationMarker)).isFile());
      } finally { await files.chmod(staging, 0o700); }
    });
  }
  if (decoy) {
    for (const [mode, behaviour, reason] of [
      ["pss", "refuses when an RSA-PSS certificate could share the private key", /^identity-key-uncomparable .*\nCairn cannot read RSA-PSS keys\. Delete the pending certificate/m],
      ["blank", "refuses an empty key dump that contradicts the certificates", /contradicts certificate inventory/],
      ["partial", "refuses a key dump that omits the recorded private key", /private key query found 1 by label/],
    ] as const) {
      await t.test(behaviour, async () => {
        assert.match(await expectExit(worker, root, "discard", 1, mode), reason);
        await markerKept();
      });
    }
    await t.test("an interrupt after deletion reports the completed removal", async () => {
      const interrupted = await expectExit(worker, root, "discard", 130, "interrupt");
      assert.match(interrupted, /Keychain removal completed/);
      assert.doesNotMatch(interrupted, /keychains unchanged/);
    });
  }
  await t.test("removes exactly the recorded state and leaves an unrelated identity", async () => {
    const removed = await expectExit(worker, root, "discard", 0, phase === "trust" ? "trust-file" : undefined);
    if (pending !== undefined) {
      assert.match(removed, new RegExp(pending.hash));
      await assert.rejects(files.lstat(pending.temporary), { code: "ENOENT" });
    }
    const certificates = await readKeychainCertificates(run, keychain);
    assert.deepEqual(certificates.map(pem => new X509Certificate(pem).fingerprint.replaceAll(":", "")), decoy === undefined ? [] : [decoy]);
    assert.equal((await readPrivateKeyInventory(run, keychain)).length, decoy === undefined ? 0 : 1);
    for (const path of [state.creationMarker, state.lock, join(state.directory, "identity-staging")]) await assert.rejects(files.lstat(path), { code: "ENOENT" });
  });
}

async function leftLock(state: SigningState, record: unknown): Promise<void> {
  await files.mkdir(state.directory, { recursive: true, mode: 0o700 });
  await files.mkdir(state.lock, { mode: 0o700 });
  if (record !== undefined) await files.writeFile(join(state.lock, "operation.json"), typeof record === "string" ? record : JSON.stringify(record), { mode: 0o600 });
}

async function recordedPid(state: SigningState): Promise<unknown> {
  return (JSON.parse(await files.readFile(join(state.lock, "operation.json"), "utf8")) as { pid: unknown }).pid;
}

const uid = (): number => (process.platform === "win32" ? 501 : userInfo().uid);

void test("a lock left by a signer that exited is reclaimed, and a pending marker still refuses afterwards", async () => {
  const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-sign-dead-")));
  const state = signingState(join(root, "state"));
  try {
    await leftLock(state, { pid: await exitedPid(), target: "/recorded/target" });
    await writePendingMarker(state.swapMarker, { target: "/recorded/target" });
    const originalOwner = await recordedPid(state);
    const journal = await files.readFile(state.swapMarker, "utf8");
    const lines: string[] = [];
    assert.equal(await runSignHerdrCommand(["--herdr", "/recorded/target"], line => lines.push(line), options => signHerdr({
      ...options, platform: "darwin", account: { uid: uid(), effectiveUid: uid(), home: root }, stateDirectory: state.directory, files: signingFiles,
    })), 1);
    assert.match(lines.join("\n"), /swap-pending.*recorded\/target.*target unavailable/);
    assert.equal(await recordedPid(state), originalOwner);
    assert.equal(await files.readFile(state.swapMarker, "utf8"), journal);
    const release = await acquireSigningLock(state, "/recorded/target", uid());
    assert.equal(await recordedPid(state), process.pid);
    await assert.rejects(refuseRecordedSwap(state.swapMarker, uid()), /swap-pending.*recorded\/target.*target unavailable/);
    await release();
    await assert.rejects(files.lstat(state.lock), { code: "ENOENT" });
    assert.deepEqual((await files.readdir(state.directory)).filter((name) => name.includes(".stale-") || name.includes(".claim-")), []);
  } finally { await files.rm(root, { recursive: true, force: true }); }
});

for (const answer of ["alive", "EPERM", "EINVAL", "unknown"]) {
  void test(`a lock whose recorded signer answers ${answer} stays busy and untouched`, async () => {
    const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-sign-live-")));
    const state = signingState(join(root, "state"));
    try {
      await leftLock(state, { pid: 4242, target: "/recorded/target" });
      const probed: number[] = [];
      await assert.rejects(acquireSigningLock(state, "/another/target", uid(), { probe: (pid) => { probed.push(pid); return answer; } }), /signing-busy/);
      assert.deepEqual(probed, [4242]);
      assert.equal(await recordedPid(state), 4242);
      const control = signingState(join(root, "control"));
      await leftLock(control, { pid: 4242, target: "/recorded/target" });
      await (await acquireSigningLock(control, "/another/target", uid(), { probe: () => "ESRCH" }))();
    } finally { await files.rm(root, { recursive: true, force: true }); }
  });
}

void test("discard with no pending marker removes a dead retired lock so signing can start", { skip: process.platform !== "darwin" }, async () => {
  const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-sign-retired-")));
  const state = signingState(join(root, "state"));
  try {
    await leftLock({ ...state, lock: `${state.lock}.discarded` }, { pid: await exitedPid(), target: "/recorded/target" });
    await assert.rejects(acquireSigningLock(state, "/recorded/target", uid()), /signing-pending/);
    const lines: string[] = [];
    await discardPending(state, () => Promise.reject(new Error("no tool runs without a marker")), uid(), line => lines.push(line));
    assert.deepEqual(lines, ["No pending signing marker.", `Removed signer lock ${state.lock}.discarded.`]);
    await (await acquireSigningLock(state, "/recorded/target", uid()))();
  } finally { await files.rm(root, { recursive: true, force: true }); }
});

void test("releasing with a pending marker never retires the lock while another acquirer holds the acquisition lock", async () => {
  const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-sign-retire-")));
  const state = signingState(join(root, "state"));
  try {
    const release = await acquireSigningLock(state, "/recorded/target", uid());
    await writePendingMarker(state.creationMarker, {});
    const acquiring = await tryTakeRunLock(join(state.directory, "acquire.db"));
    assert.equal(acquiring.kind, "held");
    try { await release(); } finally { if (acquiring.kind === "held") acquiring.lock.release(); }
    assert.equal(await recordedPid(state), process.pid);
    await assert.rejects(files.lstat(`${state.lock}.discarded`), { code: "ENOENT" });
  } finally { await files.rm(root, { recursive: true, force: true }); }
});

void test("discard off macOS refuses as an unsupported platform before checking the account", async () => {
  const lines: string[] = [];
  assert.equal(await runSignHerdrCommand(["--discard-pending"], line => lines.push(line), signHerdr, {},
    (print, signal) => discardCurrentAccount(print, signal, { platform: "linux", account: { uid: 0, effectiveUid: 0, home: "/root" } })), 1);
  assert.match(lines.join("\n"), /^unsupported-platform\n/);
});

const targetRefusals: ReadonlyArray<readonly [string, (root: string) => Promise<string>, RegExp]> = [
  ["an alias target", async root => {
    await files.copyFile("/usr/bin/true", join(root, "real-herdr"));
    await files.symlink(join(root, "real-herdr"), join(root, "herdr"));
    return join(root, "herdr");
  }, /^identity-incomplete target is an alias/],
  ["a group-writable target parent", async root => {
    await files.mkdir(join(root, "shared"), { mode: 0o700 });
    await files.chmod(join(root, "shared"), 0o770);
    return join(root, "shared", "herdr");
  }, /^identity-incomplete unproven target parent/],
  ["a foreign-owned target parent", () => Promise.resolve("/usr/bin/cairn-absent-herdr"), /^identity-incomplete unproven target parent=\/usr\/bin/],
  ["a missing target parent", root => Promise.resolve(join(root, "absent", "herdr")), /^identity-incomplete unreadable target .*ENOENT/],
  ["an unparseable staged certificate", async root => {
    await files.writeFile(join(root, "state", "identity-staging", "identity-fixture", "certificate.pem"), "not a certificate", { mode: 0o600 });
    return join(root, "herdr");
  }, /^identity-incomplete unreadable staged certificate/],
];

for (const [name, setup, refusal] of targetRefusals) {
  void test(`discard refuses ${name} before any deletion and keeps the marker`, { skip: process.platform !== "darwin" }, async () => {
    const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-sign-target-")));
    const state = signingState(join(root, "state"));
    const keychain = join(root, "login.keychain-db");
    const temporary = join(state.directory, "identity-staging", "identity-fixture");
    try {
      await files.writeFile(keychain, "", { mode: 0o600 });
      await files.mkdir(temporary, { recursive: true, mode: 0o700 });
      const target = await setup(root);
      await writePendingMarker(state.creationMarker, { keychain, target, hash: "A".repeat(40), temporary, phase: "import/access-pending" });
      const requests: string[] = [];
      const fakeRun: Parameters<typeof discardPending>[1] = request => {
        requests.push(`${request.program} ${request.arguments[0] ?? ""}`);
        if (request.program === "/bin/ps") return Promise.resolve({ code: 0, stdout: `${uid()} ${process.pid} node\n`, stderr: "" });
        if (request.arguments[0] === "login-keychain") return Promise.resolve({ code: 0, stdout: JSON.stringify(keychain), stderr: "" });
        if (request.arguments.at(-1) === keychain) return Promise.resolve({ code: 0, stdout: '{"status":7}', stderr: "" });
        return Promise.reject(new Error(`unexpected tool ${request.program}`));
      };
      const lines: string[] = [];
      assert.equal(await runSignHerdrCommand(["--discard-pending"], line => lines.push(line), signHerdr, {},
        (print, signal) => discardPending(state, fakeRun, uid(), print, signal)), 1);
      assert.match(lines.join("\n"), refusal);
      assert.match(lines.join("\n"), /Installed binary and keychains unchanged\./);
      assert.ok(requests.every(request => !request.includes("delete")), requests.join("\n"));
      assert.ok((await files.lstat(state.creationMarker)).isFile());
    } finally { await files.rm(root, { recursive: true, force: true }); }
  });
}
