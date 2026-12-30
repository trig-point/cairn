import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { dirname, join } from "node:path";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { inspectNativeFile, startWindowsScriptProcess, withIsolatedPowerShell, withSharedPowerShell, type SharedPowerShellReport } from "@cairn/host-service";
import { createWindowsConfigWriteOperations, secureWindowsPrivateDirectories, WindowsPrivatePublicationError } from "../src/windows-private-publication.ts";
import { publishHostMaterials } from "../src/host-install-materials.ts";
import { privatePublicationReply } from "./support/windows-descriptor.mts";

const paths = resolveHostInstallPaths({ HOME: "/tmp/cairn-test-home", XDG_CONFIG_HOME: "/tmp/cairn-test-config", XDG_STATE_HOME: "/tmp/cairn-test-state" }, "host");

void test("Windows private publication sends every secret parent through protected ACL setup and checks readback", async () => {
  let encoded = "";
  await secureWindowsPrivateDirectories(paths, (argumentsList) => {
    encoded = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    return Promise.resolve(privatePublicationReply({ status: "secured" }));
  });
  const script = encoded;
  assert.match(script, /CreateDirectory\(\$missing\.Pop\(\), \$security\)/u);
  assert.equal([...script.matchAll(/CreateDirectory\(/gu)].length, [...script.matchAll(/CreateDirectory\([^\n]+, \$security\)/gu)].length);
  assert.match(script, /SetAccessRuleProtection\(\$true, \$false\)/u);
  assert.match(script, /AreAccessRulesProtected/u);
  assert.match(script, /GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)/u);
  assert.match(script, /Get-Acl -LiteralPath/u);
  for (const path of [paths.cairnState, dirname(paths.credentialPath), dirname(paths.keyPath)]) assert.ok(script.includes(path.replaceAll("\\", "\\\\")) || script.includes(path), path);
});

void test("Windows publication keeps the moved file when strict readback fails", async context => {
  const {root, target, temporary} = await publicationPaths(context);
  await writeFile(target, "prior");
  const writer = createWindowsConfigWriteOperations(privateFileRunner({ refuseMoveReadback: true }));
  await writer.writeNewFile(temporary, "new");
  const staged = await stat(temporary, { bigint: true });
  await assert.rejects(writer.commitReplacing(temporary, target), { outcome: "unconfirmed", message: /Strict ACL/u });
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal((await stat(target, { bigint: true })).ino, staged.ino);
  assert.deepEqual(await readdir(root), ["config.json"]);
});

void test("a create-only Windows publication can discard its destination and retry after unconfirmed readback", async context => {
  const { root, temporary } = await publicationPaths(context);
  const target = join(root, "kept.json");
  let movedIdentity = "1:0:2";
  const writer = createWindowsConfigWriteOperations(privateFileRunner({ refuseMoveReadback: true, movedIdentity: () => movedIdentity }));
  const text = '{"version":1}\n';
  await writer.writeNewFile(temporary, text);
  await assert.rejects(writer.commitWithoutReplacing(temporary, target), { outcome: "unconfirmed", message: /Strict ACL/u });
  assert.equal(await readFile(target, "utf8"), text);
  movedIdentity = "1:0:3";
  await assert.rejects(writer.removeFile(target), /identity or link count changed/u);
  assert.equal(await readFile(target, "utf8"), text);
  movedIdentity = "1:0:2";
  await writeFile(target, "changed");
  await assert.rejects(writer.removeFile(target), /file bytes changed/u);
  assert.equal(await readFile(target, "utf8"), "changed");
  await writeFile(target, text);
  await writer.removeFile(target);
  assert.deepEqual(await readdir(root), []);
  const retry = createWindowsConfigWriteOperations(privateFileRunner());
  await writeConfigFileAtomically(target, text, { replaceExisting: false }, retry);
  assert.equal(await readFile(target, "utf8"), text);
});

void test("a held replace retries, then publishes with no .rollback file", async () => {
  await checkReplacementRetries(2, "replacement config\n");
});

void test("an exhausted Windows hold reports Win32 error 32 and the holder", async () => {
  await checkReplacementRetries(Infinity, "prior config\n");
});

for (const holderLookup of ["empty", "failed", "cleanup blocked"] as const) {
  void test(`an exhausted Windows hold preserves the last error with ${holderLookup}`, async context => {
    const {root, target} = await publicationPaths(context);
    const cleanupBlocked = holderLookup === "cleanup blocked";
    let cleanupAttempted = false;
    let now = 0;
    let moves = 0;
    const writer = createWindowsConfigWriteOperations(privateFileRunner({
      moveFailure: () => ++moves === 1 ? 5 : 32,
      holders: holderLookup === "empty" ? [] : undefined,
      failHolderLookup: holderLookup === "failed",
      refuseStagedRemoval: cleanupBlocked ? () => { cleanupAttempted = true; } : undefined,
    }), { now: () => now, after: delay => { now += delay; return Promise.resolve(); } });
    await writeFile(target, "prior");
    await assert.rejects(writeConfigFileAtomically(target, "replacement", { replaceExisting: true }, writer), (error: unknown) => {
      assert.ok(error instanceof WindowsPrivatePublicationError);
      assert.equal(error.outcome, "confirmed-refused");
      assert.match(error.message, cleanupBlocked ? /Win32 error 32, holder candidates reader \(PID 42\)/u : /Win32 error 32, holder unknown/u);
      if (cleanupBlocked) assert.match(error.message, /Staging cleanup failed/u);
      return true;
    });
    assert.equal(moves, 8);
    assert.equal(cleanupAttempted, cleanupBlocked);
    assert.equal(await readFile(target, "utf8"), "prior");
    assert.equal((await readdir(root)).length, cleanupBlocked ? 2 : 1);
  });
}

async function checkReplacementRetries(blockedMoves: number, expectedText: string) {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-retry-"));
  const target = join(root, "install-record.json");
  const temporary = join(root, "record.tmp");
  const delays: number[] = [];
  let moves = 0;
  let now = 0;
  const advance = (delay: number) => { now += delay; delays.push(delay); return Promise.resolve(); };
  const writer = createWindowsConfigWriteOperations(privateFileRunner({
    moveFailure: () => {
      moves++;
      return moves <= blockedMoves ? 32 : undefined;
    },
    beforeMove: async () => assert.ok((await readdir(root)).every(name => !name.endsWith(".rollback"))),
  }), { after: advance, now: () => now });
  try {
    await writeFile(target, "prior config\n");
    const prior = await stat(target, { bigint: true });
    await writer.writeNewFile(temporary, "replacement config\n");
    if (blockedMoves === Infinity) {
      await assert.rejects(writer.commitReplacing(temporary, target), { message: /Win32 error 32, holder candidates reader \(PID 42\)/u });
      assert.equal((await stat(target, { bigint: true })).ino, prior.ino);
      await writer.removeFile(temporary);
    } else {
      await writer.commitReplacing(temporary, target);
    }
    assert.deepEqual(delays, blockedMoves === Infinity ? [100, 200, 400, 800, 1600, 2000, 2000] : [100, 200]);
    assert.equal(moves, delays.length + 1);
    assert.equal(await readFile(target, "utf8"), expectedText);
    assert.deepEqual(await readdir(root), ["install-record.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
}


void test("a held snapshot read retries inside publication", async context => {
  const {root, target, temporary} = await publicationPaths(context);
  let reads = 0;
  let now = 0;
  const writer = createWindowsConfigWriteOperations(privateFileRunner({
    snapshotFailure: () => ++reads === 1 ? 32 : undefined,
  }), { now: () => now, after: (delay: number) => { now += delay; return Promise.resolve(); } });
  await writeFile(target, "prior");
  await writer.writeNewFile(temporary, "new");
  await writer.commitReplacing(temporary, target);
  assert.equal(reads, 2);
  assert.equal(now, 100);
  assert.equal(await readFile(target, "utf8"), "new");
  assert.deepEqual(await readdir(root), ["config.json"]);
});

for (const occupied of [false, true]) {
  void test(`a missing snapshot publishes create-only with collision ${occupied}`, async context => {
    const {root, target, temporary} = await publicationPaths(context);
    let createOnly: boolean | undefined;
    const writer = createWindowsConfigWriteOperations(privateFileRunner({
      beforeMove: async (replace) => {
        createOnly = !replace;
        if (occupied) await writeFile(target, "outside");
      },
    }));
    await writer.writeNewFile(temporary, "new");
    if (occupied) {
      await assert.rejects(writer.commitReplacing(temporary, target), { outcome: "confirmed-refused", code: "EEXIST" });
      await writer.removeFile(temporary);
    } else await writer.commitReplacing(temporary, target);
    assert.equal(createOnly, true);
    assert.equal(await readFile(target, "utf8"), occupied ? "outside" : "new");
    assert.deepEqual(await readdir(root), ["config.json"]);
  });
}

for (const dispatched of [false, true]) {
  void test(`a private move preserves dispatch evidence at deadline with dispatch ${dispatched}`, async context => {
    const {target, temporary} = await publicationPaths(context);
    const deadline = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const writer = createWindowsConfigWriteOperations(privateFileRunner({
      moveReply: async (signal) => {
        receivedSignal = signal;
        if (dispatched) await rename(temporary, target);
        started.resolve();
        await release.promise;
        return { exitCode: 1, stdout: "", stderr: "", beforeDispatch: !dispatched && signal?.aborted === true };
      },
    }), { now: () => 0, timeoutSignal: () => deadline.signal });
    await writer.writeNewFile(temporary, "new");
    const result = writer.commitWithoutReplacing(temporary, target).catch((error: unknown) => error);
    try {
      assert.equal(await Promise.race([started.promise.then(() => "runner ready"), result]), "runner ready");
      deadline.abort();
      assert.equal(receivedSignal?.aborted, true);
      if (dispatched) {
        const event = new Promise(resolve => setImmediate(resolve, "helper draining"));
        assert.equal(await Promise.race([result, event]), "helper draining");
      }
    } finally {
      release.resolve();
      await result;
    }
    const failure = await result;
    assert.ok(failure instanceof WindowsPrivatePublicationError);
    assert.equal(failure.outcome, dispatched ? "unconfirmed" : "confirmed-refused");
    assert.equal(await readFile(dispatched ? target : temporary, "utf8"), "new");
  });
}

async function publicationPaths(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-publish-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return {root, target: join(root, "config.json"), temporary: join(root, "config.tmp")};
}

void test("Windows private publication refuses a missing result and reports the PowerShell failure", async () => {
  await assert.rejects(
    secureWindowsPrivateDirectories(paths, () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "Set-Acl failed" })),
    /private directory ACL was not secured: Set-Acl failed/u,
  );
});

for (const operation of ["writeNewFile", "removeFile"] as const) {
  void test(`Windows private ${operation} preserves the staging refusal reason`, async context => {
    const {temporary} = await publicationPaths(context);
    const writer = createWindowsConfigWriteOperations(privateFileRunner(
      operation === "writeNewFile" ? { refuseWrite: true } : { refuseRemovalPath: temporary }));
    if (operation === "removeFile") await writer.writeNewFile(temporary, "replacement");
    const refusal = operation === "writeNewFile" ? writer.writeNewFile(temporary, "replacement") : writer.removeFile(temporary);
    await assert.rejects(refusal, (error: unknown) => {
      assert.ok(error instanceof WindowsPrivatePublicationError);
      assert.match(error.message, /(?:write staging|created file removal) refused/u);
      return true;
    });
  });
}

type MoveReply = { exitCode: number; stdout: string; stderr: string; beforeDispatch?: boolean };

function privateFileRunner(options: Readonly<{
  refuseRemovalPath?: string;
  refuseStagedRemoval?: (() => void) | undefined;
  refuseWrite?: boolean;
  holders?: readonly string[] | undefined;
  failHolderLookup?: boolean;
  refuseMoveReadback?: boolean;
  movedIdentity?: () => string;
  moveFailure?: () => number | undefined;
  snapshotFailure?: () => number | undefined;
  beforeMove?: (replace: boolean) => Promise<void>;
  moveReply?: (signal?: AbortSignal) => Promise<MoveReply>;
}> = {}) {
  let moved = false;
  const read = async (path: string) => {
    const denied = moved ? undefined : options.snapshotFailure?.();
    if (denied !== undefined) return privatePublicationReply({ status: "failed", message: "sharing violation", nativeErrorCode: denied });
    const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (bytes === undefined) return privatePublicationReply({ status: "absent" });
    return privatePublicationReply({ status: "secured", identity: moved ? options.movedIdentity?.() ?? "1:0:2" : "1:0:1",
      strict: !moved || !options.refuseMoveReadback, links: 1, bytes: bytes.toString("base64"), digest: createHash("sha256").update(bytes).digest("hex") });
  };
  const move = async (script: string) => {
    const paths = /::Move\('([^']+)', '([^']+)', (\$(?:true|false))\)/u.exec(script)!;
    const source = paths[1]!;
    const destination = paths[2]!;
    const replace = paths[3] === "$true";
    await options.beforeMove?.(replace);
    let code = options.moveFailure?.();
    if (code === undefined) {
      if (replace) await rename(source, destination);
      else try { await link(source, destination); await rm(source); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; code = 183; }
    }
    moved = code === undefined;
    const frame = moved ? { status: "moved" }
      : { status: "failed", step: "move-file-replace-write-through", nativeErrorCode: code, message: "move refused" };
    return { exitCode: moved ? 0 : 1, stdout: "cairn-task-result:" + JSON.stringify(frame), stderr: "" };
  };
  return async (argumentsList: readonly string[], input?: string, signal?: AbortSignal) => {
    const script = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    const value = () => /\$path = '([^']+)'/u.exec(script)![1]!.replaceAll("''", "'");
    try {
      if (input !== undefined) {
        if (options.refuseWrite) return privatePublicationReply({ status: "failed", message: "write staging refused", nativeErrorCode: 5 });
        await writeFile(value(), input, { flag: "wx" });
      } else if (script.includes("$holders =")) {
        if (options.failHolderLookup) return privatePublicationReply({ status: "failed", message: "lookup failed" });
        return privatePublicationReply({ status: "holders", holders: options.holders ?? ["reader (PID 42)"] });
      }
      else if (script.includes("$reading = Read-PublicationFile $path")) return await read(value());
      else if (script.includes("# cairn-operation: native-file-replace")) return await (options.moveReply?.(signal) ?? move(script));
      else {
        const match = /::Remove\('([^']+)', '([^']+)', \$true(?:, '([0-9a-f]*)')?\)/u.exec(script)!;
        const [, path, identity, digest] = match;
        if (options.refuseStagedRemoval) options.refuseStagedRemoval();
        if (path === options.refuseRemovalPath || options.refuseStagedRemoval) throw new Error("created file removal refused");
        if (digest) {
          assert.equal(identity, options.movedIdentity?.() ?? "1:0:2", "cleanup refused because identity or link count changed");
          assert.equal(createHash("sha256").update(await readFile(path!)).digest("hex"), digest, "cleanup refused because file bytes changed");
        }
        await rm(path!);
      }
      return privatePublicationReply({ status: "secured", identity: "1:0:2" });
    } catch (error) { return privatePublicationReply({ status: "failed", message: (error as Error).message }); }
  };
}

void test("a deploy-key ACL refusal removes newly written credential and public key bytes through the native ownership gate", async () => {
  const root = await mkdtemp(`${tmpdir()}/cairn-private-publish-`);
  try {
    const testPaths = resolveHostInstallPaths({ HOME: root, XDG_CONFIG_HOME: `${root}/config`, XDG_STATE_HOME: `${root}/state` }, "host");
    await assert.rejects(
      publishHostMaterials(testPaths, "host", { credentialText: undefined, publicKey: "ssh-ed25519 AAAA", keyAction: "recover" }, () => Promise.resolve({ exitCode: 0, stdout: "" }), () => Promise.resolve("ssh-key-acl-grant foreign"), {}, createWindowsConfigWriteOperations(privateFileRunner()), "win32"),
      /ssh-key-acl-grant foreign/u,
    );
    await assert.rejects(stat(testPaths.credentialPath), { code: "ENOENT" });
    await assert.rejects(stat(`${testPaths.keyPath}.pub`), { code: "ENOENT" });
    await assert.rejects(
      publishHostMaterials(testPaths, "host", { credentialText: undefined, publicKey: "ssh-ed25519 AAAA", keyAction: "recover" }, () => Promise.resolve({ exitCode: 0, stdout: "" }), () => Promise.resolve("ssh-key-acl-grant foreign"), {}, createWindowsConfigWriteOperations(privateFileRunner({ refuseRemovalPath: testPaths.credentialPath })), "win32"),
      (error: Error) => {
        assert.match(error.message, /ssh-key-acl-grant foreign/u);
        assert.ok(error.message.includes(testPaths.credentialPath), error.message);
        assert.match(error.message, /created file removal refused/u);
        assert.ok(error.cause instanceof Error);
        assert.match(error.cause.message, /ssh-key-acl-grant foreign/u);
        return true;
      },
    );
    await assert.rejects(stat(`${testPaths.keyPath}.pub`), { code: "ENOENT" });
    assert.ok((await readFile(testPaths.credentialPath, "utf8")).includes('"nodeId":"host"'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a create-only credential conflict retains the existing bytes and reports the original refusal", async () => {
  const root = await mkdtemp(`${tmpdir()}/cairn-private-publish-`);
  try {
    const testPaths = resolveHostInstallPaths({ HOME: root, XDG_CONFIG_HOME: `${root}/config`, XDG_STATE_HOME: `${root}/state` }, "host");
    await mkdir(dirname(testPaths.credentialPath), { recursive: true });
    await writeFile(testPaths.credentialPath, "existing credential\n");
    await assert.rejects(publishHostMaterials(testPaths, "host", { credentialText: undefined, publicKey: "ssh-ed25519 AAAA", keyAction: "recover" }, () => Promise.resolve({ exitCode: 0, stdout: "" }), undefined, {}, createWindowsConfigWriteOperations(privateFileRunner()), "win32"), (error: Error) => {
      assert.ok(error.message.includes(testPaths.credentialPath), error.message);
      assert.match(error.message, /EEXIST/u);
      assert.doesNotMatch(error.message, /cleanup failed/u);
      return true;
    });
    assert.equal(await readFile(testPaths.credentialPath, "utf8"), "existing credential\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

const nativePlatform = process.platform;
const needsPowerShell = nativePlatform === "win32" ? false : "needs Windows PowerShell";
if (needsPowerShell) {
  test.before(() => { Object.defineProperty(process, "platform", { value: "win32" }); });
  test.after(() => { Object.defineProperty(process, "platform", { value: nativePlatform }); });
}

async function writeTwoPrivateFiles(root: string): Promise<readonly string[]> {
  const operations = createWindowsConfigWriteOperations();
  const folder = join(root, "private");
  await operations.createPrivateDirectory(folder);
  for (const name of ["one", "two"]) {
    await operations.writeNewFile(join(folder, `${name}.tmp`), `${name} \u00e9\n`);
    const target = join(folder, `${name}.json`);
    await operations.commitWithoutReplacing(join(folder, `${name}.tmp`), target);
    const published = await inspectNativeFile(target, "file");
    assert.equal(published.kind, "read");
    assert.deepEqual(published.accessList, {
      present: true, protected: true, entries: [{ sid: published.user, type: 0, flags: 0, mask: 2032127 }],
    });
  }
  return Promise.all(["one", "two"].map((name) => readFile(join(folder, `${name}.json`), "utf8")));
}

void test("a PowerShell that exits 0 without reading the private input fails the write and names the input", { skip: process.platform === "win32" ? "needs a POSIX stand-in for powershell.exe" : false }, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-unread-"));
  const path = process.env.PATH;
  try {
    await writeFile(join(root, "powershell.exe"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = `${root}:${path ?? ""}`;
    await assert.rejects(createWindowsConfigWriteOperations().writeNewFile(join(root, "synthetic.txt"), "x".repeat(4 * 1024 * 1024)), /PowerShell did not read its input/u);
  } finally {
    process.env.PATH = path;
    await rm(root, { recursive: true, force: true });
  }
});

void test("inside a shared session, private writes start no PowerShell of their own and compile their C# types once", { skip: needsPowerShell }, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-shared-"));
  let report: SharedPowerShellReport | undefined;
  try {
    const written = await withSharedPowerShell(() => writeTwoPrivateFiles(root), { report: (value) => { report = value; } });
    assert.deepEqual(written, ["one \u00e9\n", "two \u00e9\n"]);
    assert.deepEqual(report && { requests: report.requests, starts: report.starts }, { requests: 9, starts: 1 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("with no shared session open, private writes still land with their exact bytes", { skip: needsPowerShell }, async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-alone-"));
  try { assert.deepEqual(await withIsolatedPowerShell(() => writeTwoPrivateFiles(root)), ["one \u00e9\n", "two \u00e9\n"]); }
  finally { await rm(root, { recursive: true, force: true }); }
});

void test("an exhausted native Windows move names the scratch file holder", { skip: needsPowerShell }, async context => {
  const {target, temporary} = await publicationPaths(context);
  let now = 0;
  const writer = createWindowsConfigWriteOperations(undefined, {
    now: () => now, after: (delay: number) => { now += delay; return Promise.resolve(); },
  });
  await writer.writeNewFile(target, "prior");
  await writer.writeNewFile(temporary, "new");
  const holder = startWindowsScriptProcess(`
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open('${target.replaceAll("'", "''")}', 'Open', 'Read', 'ReadWrite')
try { [Console]::WriteLine('held'); [void][Console]::ReadLine() }
finally { $file.Dispose() }
`);
  const closed = new Promise<void>((settle) => holder.once("close", () => settle()));
  const lines = createInterface({ input: holder.stdout });
  try {
    const ready = new Promise<string>(settle => lines.once("line", settle));
    assert.equal(await Promise.race([ready, closed.then(() => "holder exited")]), "held");
    assert.ok(holder.pid);
    await assert.rejects(writer.commitReplacing(temporary, target), (failure: unknown) => {
      assert.ok(failure instanceof WindowsPrivatePublicationError);
      const receipt = /Win32 error (?:5|32), holder candidates .+ \(PID \d+\)/u.exec(failure.message)?.[0];
      assert.ok(receipt !== undefined && receipt.includes(`(PID ${holder.pid})`), failure.message);
      context.diagnostic(receipt);
      return true;
    });
    assert.equal(await readFile(target, "utf8"), "prior");
  } finally {
    lines.close();
    holder.stdin.on("error", () => undefined);
    holder.stdin.end();
    await closed;
  }
});
