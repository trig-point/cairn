import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { spawn } from "node:child_process";
import { createMacToolRunner, parseKeychainStatus, preflightLoginKeychain, SIGNING_TOOL_ENVIRONMENT, type ToolClock } from "../src/herdr-signing/mac-tools.ts";
import { readHiddenPassword, securityToken } from "../src/herdr-signing/password.ts";
import { parseKeychainList, parseMatchingIdentities } from "../src/herdr-signing/discovery.ts";
import { requirementMatches } from "../src/herdr-signing/signature.ts";
import { HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";

function steppedClock(): ToolClock & { expire(): void; advance(milliseconds: number): void } {
  let callback: (() => void) | undefined;
  let current = 0;
  let deadline = 0;
  return {
    set: (next, milliseconds) => { callback = next; deadline = current + milliseconds; return "ceiling"; },
    clear: () => { callback = undefined; },
    expire: () => { assert.ok(callback); callback(); },
    advance: (milliseconds) => { current += milliseconds; if (callback !== undefined && current >= deadline) { const expired = callback; callback = undefined; expired(); } },
  };
}
function childFixture() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill(signal: string) { assert.equal(signal, "SIGKILL"); this.killed = true; return true; } });
  const starts: unknown[][] = [];
  const start = ((...argumentsList: unknown[]) => { starts.push(argumentsList); return child; }) as unknown as typeof spawn;
  return { child, starts, start };
}

void test("tool ceilings kill and reap before resolving; no inherited environment or shell", async () => {
  const clock = steppedClock();
  const { child, starts, start } = childFixture();
  let settled = false;
  const pending = createMacToolRunner(clock, start)({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["list-keychains"] });
  const observed = pending.catch((error) => { settled = true; throw error; });
  clock.expire();
  assert.equal(child.killed, true);
  await Promise.resolve();
  assert.equal(settled, false);
  child.emit("close", null);
  await assert.rejects(observed, /tool-hung/);
  assert.deepEqual(starts[0]?.[2], { shell: false, env: SIGNING_TOOL_ENVIRONMENT, stdio: ["pipe", "pipe", "pipe"] });
  assert.equal(child.stdin.writableEnded, true);
});

for (const code of [0, 51, 1]) {
  void test(`secret child streams are discarded on exit ${code}, including partial and encoded echoes`, async () => {
    const clock = steppedClock();
    const { child, starts, start } = childFixture();
    const secret = ["sentinel", " spaces", "'\"\\", "密码"].join("");
    const pending = createMacToolRunner(clock, start)({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["-i"], input: secret, secret: true });
    child.stdout.write(secret.slice(0, 4));
    child.stdout.write(secret.slice(4));
    child.stderr.write(Buffer.from(secret).toString("base64"));
    child.stderr.write(JSON.stringify(secret));
    child.emit("close", code);
    const result = await pending;
    assert.deepEqual(result, { code, stdout: "", stderr: "" });
    assert.equal(JSON.stringify(starts).includes(secret), false);
    assert.throws(() => assert.deepEqual({ ...result, stdout: secret.slice(0, 4) }, { code, stdout: "", stderr: "" }), assert.AssertionError);
  });
}

void test("locked explicit preflight refuses without security or codesign; malformed/missing status is distinct", async () => {
  const calls: string[] = [];
  await assert.rejects(preflightLoginKeychain((request) => { calls.push(request.program); return Promise.resolve({ code: 0, stdout: '{"status":2}', stderr: "" }); }, "/test/login"), /login-keychain-locked/);
  assert.deepEqual(calls, ["/usr/bin/osascript"]);
  assert.throws(() => assert.deepEqual([...calls, "/usr/bin/security"], ["/usr/bin/osascript"]), assert.AssertionError);
  for (const output of ["", "{", "null", "{}", '{"status":"7"}', '{"status":8}', '{"status":-1}', '{"status":1.5}', '{"status":7,"error":0}']) assert.throws(() => parseKeychainStatus(output, "login"), /keychain-status-unavailable/);
  assert.deepEqual(parseKeychainStatus('{"status":7}', "login"), { unlocked: true, readable: true, writable: true });
  assert.deepEqual(parseKeychainStatus('{"status":0}', "login"), { unlocked: false, readable: false, writable: false });
});

void test("Matching section accepts untrusted suffix, normalizes SHA-1 and never counts Valid identities", () => {
  const hash = "80FFAB5504F0E8A89DD04AA11FF2F43F610202DE";
  const output = `Matching identities\n  1) ${hash} "herdr local code signing" (CSSMERR_TP_NOT_TRUSTED)\n  1 identities found\n\nValid identities only\n  1) ${hash} "herdr local code signing"\n  1 valid identities found\n`;
  assert.deepEqual(parseMatchingIdentities(output, "owner"), [{ hash, keychain: "owner" }]);
  assert.equal(requirementMatches(`designated => identifier herdr and certificate leaf = H"${hash.toLowerCase()}"`, hash), true);
  assert.equal(requirementMatches(`designated => identifier herdr and certificate leaf = H"${hash.toLowerCase()}" or true`, hash), false);
  assert.deepEqual(parseMatchingIdentities("Matching identities\n  0 identities found\n", "owner"), []);
  for (const broken of ["", "Matching identities\n", output.replace("1 identities", "2 identities"), output.replace(hash, "broken")]) assert.throws(() => parseMatchingIdentities(broken, "owner"), /identity-query-failed/);
  assert.deepEqual(parseKeychainList('  "/test/with spaces"\n  "/test/other"\n'), ["/test/with spaces", "/test/other"]);
  for (const broken of ["", '"relative"', '"/test/a"\n"/test/a"', "unquoted"]) assert.throws(() => parseKeychainList(broken), /identity-query-failed/);
});

function terminalFixture() {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, changes: [] as boolean[], setRawMode(value: boolean) { this.isRaw = value; this.changes.push(value); return this; } });
  input.pause();
  return input;
}

void test("hidden UTF-8 input restores raw mode and never echoes input", async () => {
  const input = terminalFixture();
  const printed: string[] = [];
  const secret = ["dummy", " 密码", " '\"\\"].join("");
  const pending = readHiddenPassword(input as unknown as NodeJS.ReadStream & import("node:tty").ReadStream, (line) => { printed.push(line); }, steppedClock());
  const encoded = Buffer.from(secret + "\r");
  input.write(encoded.subarray(0, 8));
  input.write(encoded.subarray(8));
  const result = await pending;
  assert.equal(result.toString(), secret);
  result.fill(0);
  assert.deepEqual(input.changes, [true, false]);
  assert.equal(input.isPaused(), true);
  assert.equal(printed.join("").includes(secret), false);
  assert.equal(securityToken(secret), '"' + secret.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"');
});

for (const cancel of ["empty", "interrupt", "eof", "ceiling", "error"]) {
  void test(`hidden terminal ${cancel} restores mode without diagnostics containing input`, async () => {
    const input = terminalFixture();
    const clock = steppedClock();
    const printed: string[] = [];
    const pending = readHiddenPassword(input as unknown as import("node:tty").ReadStream, (line) => { printed.push(line); }, clock);
    if (cancel !== "empty") input.write("dummy-input");
    if (cancel === "empty") input.write("\r");
    if (cancel === "interrupt") input.write("\u0003");
    if (cancel === "eof") input.end();
    if (cancel === "error") input.emit("error", new Error("dummy-input"));
    if (cancel === "ceiling") clock.expire();
    await assert.rejects(pending, /keychain-password-unavailable/);
    assert.deepEqual(input.changes, [true, false]);
    assert.equal(printed.join("").includes("dummy-input"), false);
  });
}
