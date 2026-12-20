import assert from "node:assert/strict";
import * as files from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HERDR_SIGNING_CODESIGN_PROGRAM } from "@cairn/contract/config";
import { createMacToolRunner, type ToolRequest } from "../src/herdr-signing/mac-tools.ts";
import { inspectSignature, checkSignature } from "../src/herdr-signing/signature.ts";
import { snapshotTarget, swapSignedCopy } from "../src/herdr-signing/swap.ts";
import { PRODUCTION_SIGNING_ADMISSION } from "../src/herdr-signing/admission.ts";

void test("macOS real tools: entitlement-bearing ad-hoc copy preserves permissions, rejects leaf claims and invalid signatures, keeps one rollback", { skip: process.platform !== "darwin" ? "requires macOS codesign; Linux skip is not boundary evidence" : false }, async () => {
  const directory = await files.mkdtemp("/private/tmp/cairn-signing-real-");
  const target = join(directory, "herdr fixture");
  const entitlements = join(directory, "entitlements.plist");
  const allowJit = ["com", "apple", "security", "cs", "allow-jit"].join(".");
  const calls: ToolRequest[] = [];
  const realRun = createMacToolRunner();
  const run = async (request: ToolRequest) => { assert.equal(request.program.includes("security"), false); calls.push(request); return realRun(request); };
  const admission = { ...PRODUCTION_SIGNING_ADMISSION, entitlements: true };
  try {
    await files.copyFile("/usr/bin/true", target);
    await files.chmod(target, 0o755);
    await files.writeFile(entitlements, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>${allowJit}</key><true/><key>fixture-number</key><integer>42</integer><key>fixture-list</key><array><string>first</string><string>second</string></array></dict></plist>`, { mode: 0o600 });
    assert.equal((await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--force", "--sign", "-", "--identifier", "herdr", "--timestamp=none", "--entitlements", entitlements, target] })).code, 0);
    const before = await inspectSignature(run, target, admission);
    assert.deepEqual(before.entitlements, { [allowJit]: true, "fixture-number": 42, "fixture-list": ["first", "second"] });
    const original = await files.readFile(target);
    const marker = join(directory, "swap-pending.json");
    const rollback = await swapSignedCopy({ snapshot: await snapshotTarget(target), marker, uid: userInfo().uid, sign: async (copy) => {
      assert.equal((await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--force", "--sign", "-", "--identifier", "herdr", "--timestamp=none", "--preserve-metadata=entitlements", copy] })).code, 0);
      assert.equal((await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", copy] })).code, 0);
      assert.deepEqual((await inspectSignature(run, copy, admission)).entitlements, before.entitlements);
    } });
    assert.deepEqual(await files.readFile(rollback), original);
    assert.equal(await checkSignature(run, target, { hash: "a".repeat(40), keychain: "never used" }), false);
    await assert.rejects(inspectSignature(run, target, { ...admission, entitlements: false }), /preservation proof missing/);
    const damaged = join(directory, "damaged");
    const damagedBytes = await files.readFile(target);
    damagedBytes[4096] = damagedBytes[4096]! ^ 1;
    await files.writeFile(damaged, damagedBytes, { mode: 0o755 });
    assert.notEqual((await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", damaged] })).code, 0);
    await assert.rejects(inspectSignature(run, damaged, admission), /herdr-signature-invalid/);
    assert.equal(await checkSignature(run, damaged, { hash: "a".repeat(40), keychain: "never used" }), false);
    const prior = await files.readFile(target);
    await assert.rejects(swapSignedCopy({ snapshot: await snapshotTarget(target), marker, uid: userInfo().uid, files: { ...files, rename: async (source, destination) => { if (destination === target) throw new Error("controlled rename failure"); await files.rename(source, destination); } }, sign: async (copy) => {
      assert.equal((await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--force", "--sign", "-", "--identifier", "herdr", "--timestamp=none", "--preserve-metadata=entitlements", copy] })).code, 0);
    } }), /binary-swap-failed/);
    assert.deepEqual(await files.readFile(target), prior);
    assert.deepEqual(await files.readFile(rollback), prior);
    const malformed = join(directory, "malformed");
    await files.writeFile(malformed, "not Mach-O", { mode: 0o755 });
    await assert.rejects(inspectSignature(run, malformed, admission), /herdr-signature-unsupported/);
    assert.ok(calls.length > 10);
  } finally { await files.rm(directory, { recursive: true, force: true }); }
});

void test("H2 macOS real tools: compiler-produced Mach-O passes signature inspection", { skip: process.platform !== "darwin" ? "requires macOS compiler and codesign; Linux skip is not boundary evidence" : false }, async (context) => {
  try { await files.access("/usr/bin/cc"); }
  catch { context.skip("H2 compiler inspection gap: /usr/bin/cc is unavailable"); return; }
  const directory = await files.mkdtemp("/private/tmp/cairn-signing-compiler-");
  const source = join(directory, "fixture.c");
  const target = join(directory, "herdr");
  const run = createMacToolRunner();
  try {
    await files.writeFile(source, "int main(void) { return 0; }\n");
    const compiled = await run({ program: "/usr/bin/cc", arguments: [source, "-o", target] });
    assert.equal(compiled.code, 0, compiled.stderr);
    const display = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-dv", target] });
    context.diagnostic(`compiler Mach-O metadata: ${display.stderr.trim()}`);
    const inspected = await inspectSignature(run, target, PRODUCTION_SIGNING_ADMISSION);
    assert.equal(inspected.entitlements, null);
    if (process.arch === "arm64") assert.equal(inspected.unsigned, false);
  } finally { await files.rm(directory, { recursive: true, force: true }); }
});
