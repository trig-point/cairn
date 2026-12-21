import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runScript, withServiceCommandPolicy, withSharedPowerShell, withWindowsScriptSignal, type KeyDescriptorReading, type ToolRun } from "@cairn/host-service";
import { currentWindowsScriptSignal } from "@cairn/host-service/windows-powershell";
import { judgePrivateFile, powershellPrivacy, privateDirectoryScript } from "../src/model-gateway/windows-privacy.ts";
import { SteppedClock } from "./support/gateway-balancers.mts";

const USER = "S-1-5-21-1000-2000-3000-1001";
const OTHER = "S-1-5-21-1000-2000-3000-1002";
const EVERYONE = "S-1-1-0";
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";

function reading(overrides: Partial<Extract<KeyDescriptorReading, { kind: "read" }>["descriptor"]> = {}): Extract<KeyDescriptorReading, { kind: "read" }> {
  return {
    kind: "read",
    descriptor: {
      daclPresent: true,
      daclNull: false,
      owner: USER,
      user: USER,
      groups: [],
      entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }],
      label: [],
      readable: true,
      openFailure: "",
      ...overrides,
    },
  };
}

void test("a key file is private only when its owner counts as this account and no other account outside SYSTEM and Administrators is allowed in", () => {
  assert.equal(judgePrivateFile(reading()), true);
  assert.equal(judgePrivateFile(reading({ entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }, { type: 0, flags: 0, sid: SYSTEM, mask: 2032127 }, { type: 0, flags: 0, sid: ADMINISTRATORS, mask: 2032127 }] })), true);
  assert.equal(judgePrivateFile(reading({ entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }, { type: 1, flags: 0, sid: EVERYONE, mask: 1 }] })), true);
  assert.equal(judgePrivateFile(reading({ entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }, { type: 0, flags: 0, sid: OTHER, mask: 1 }] })), false);
  assert.equal(judgePrivateFile(reading({ entries: [{ type: 0, flags: 0, sid: EVERYONE, mask: 1179785 }] })), false);
  assert.equal(judgePrivateFile(reading({ entries: [{ type: 9, flags: 0, sid: USER, mask: 1 }] })), false);
  assert.equal(judgePrivateFile(reading({ owner: OTHER })), false);
  assert.equal(judgePrivateFile(reading({ owner: ADMINISTRATORS, elevated: true })), true);
  assert.equal(judgePrivateFile(reading({ owner: ADMINISTRATORS, elevated: false })), false);
  assert.equal(judgePrivateFile(reading({ owner: ADMINISTRATORS })), false);
  assert.equal(judgePrivateFile(reading({ owner: OTHER, elevated: true })), false);
  assert.equal(judgePrivateFile(reading({ daclNull: true })), false);
  assert.equal(judgePrivateFile(reading({ daclPresent: false })), false);
  assert.equal(judgePrivateFile(reading({ readable: false })), false);
  assert.equal(judgePrivateFile({ kind: "not-regular", what: "reparse point" }), false);
  assert.equal(judgePrivateFile({ kind: "unreadable", message: "access denied" }), false);
});

function framed(answer: Record<string, unknown>): string {
  return `cairn-task-result:${JSON.stringify(answer)}\n`;
}

function decodedScript(argumentList: readonly string[]): string {
  const encoded = argumentList[argumentList.indexOf("-File") + 1] ?? "";
  return readFileSync(encoded, "utf8").replace(/^\uFEFF/u, "");
}

void test("a Limited connector can secure a fresh route directory and reuse it after restart", async () => {
  const directory = String.raw`D:\cairn\gateway-routes`;
  const paths: string[] = [];
  const scripts: string[] = [];
  const runner = (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    const script = decodedScript(argumentList);
    scripts.push(script);
    assert.ok(script.includes(`$path = '${directory}'`));
    const existing = paths.includes(directory);
    if (!existing) paths.push(directory);
    if (existing && script.includes("Set-Acl -LiteralPath")) {
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: "Set-Acl : The process does not possess the 'SeSecurityPrivilege' privilege which is required for this operation." });
    }
    return Promise.resolve({ exitCode: 0, stdout: framed({ status: "private", private: true }), stderr: "" });
  };
  assert.equal(await powershellPrivacy(runner).makePrivateDirectory(directory), true, "fresh directory");
  assert.equal(await powershellPrivacy(runner).makePrivateDirectory(directory), true, "existing directory after restart");
  assert.equal(scripts.length, 2);
  assert.equal(paths.length, 1);
  for (const script of scripts) {
    assert.ok(script.includes("[IO.Directory]::SetAccessControl($path, $acl)"));
    assert.ok(!script.includes("Set-Acl"));
    assert.ok(script.includes("$user = [Security.Principal.WindowsIdentity]::GetCurrent().User\n"));
    assert.ok(script.includes("[Security.AccessControl.FileSystemAccessRule]::new($user,"));
  }
});

void test("directory verification refuses failed, missing, malformed and contradictory results", async () => {
  const cases: ToolRun[] = [
    { exitCode: 0, stdout: framed({ status: "private", private: false }), stderr: "" },
    { exitCode: 1, stdout: framed({ status: "private", private: true }), stderr: "read-back failed" },
    { exitCode: 0, stdout: "", stderr: "" },
    { exitCode: 0, stdout: "cairn-task-result:{broken\n", stderr: "" },
    { exitCode: 0, stdout: framed({ status: "private", private: "true" }), stderr: "" },
    { exitCode: 0, stdout: framed({ status: "private" }), stderr: "" },
    { exitCode: 0, stdout: framed({ status: "unknown", private: true }), stderr: "" },
    { exitCode: 0, stdout: framed({ status: "failed", private: true }), stderr: "" },
    { exitCode: 0, stdout: framed({ status: "private", private: true }).repeat(2), stderr: "" },
  ];
  for (const answer of cases) {
    const privacy = powershellPrivacy(() => Promise.resolve(answer));
    assert.equal(await privacy.makePrivateDirectory(String.raw`D:\cairn\gateway-routes`), false, JSON.stringify(answer));
  }
  assert.equal(await powershellPrivacy(() => Promise.reject(new Error("runner unavailable"))).makePrivateDirectory(String.raw`D:\cairn\gateway-routes`), false);
});

void test("the route directory is made private by a protected DACL naming this user, and only a verified read-back counts", async () => {
  const runs: { executable: string; script: string }[] = [];
  const answers: ToolRun[] = [
    { exitCode: 0, stdout: framed({ status: "private", private: true }), stderr: "" },
    { exitCode: 0, stdout: framed({ status: "private", private: false }), stderr: "" },
    { exitCode: 1, stdout: framed({ status: "failed", step: "protect", message: "access denied" }), stderr: "" },
    { exitCode: 0, stdout: "", stderr: "" },
  ];
  const privacy = powershellPrivacy((executable, argumentList) => {
    runs.push({ executable, script: decodedScript(argumentList) });
    return Promise.resolve(answers.shift() ?? { exitCode: 1, stdout: "", stderr: "" });
  });
  const directory = String.raw`D:\cairn\agent's\gateway-routes`;
  assert.equal(await privacy.makePrivateDirectory(directory), true);
  assert.equal(await privacy.makePrivateDirectory(directory), false);
  assert.equal(await privacy.makePrivateDirectory(directory), false);
  assert.equal(await privacy.makePrivateDirectory(directory), false);
  assert.match(runs[0]?.executable ?? "", /powershell/iu);
  const script = runs[0]?.script ?? "";
  assert.ok(script.includes(privateDirectoryScript(directory)));
  assert.ok(script.includes("$path = 'D:\\cairn\\agent''s\\gateway-routes'"));
  assert.ok(script.includes("$acl.SetAccessRuleProtection($true, $false)"));
  assert.ok(script.includes("$rules.Count -eq 1"));
});

void test("a key file's ACL is read through the descriptor script and judged; a failed read is not private", async () => {
  const descriptor = { status: "read", reparse: false, directory: false, readable: true, openFailure: "", daclPresent: true, daclNull: false, owner: USER, user: USER, groups: [], label: "none" };
  const answers: ToolRun[] = [
    { exitCode: 0, stdout: framed({ ...descriptor, entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }] }), stderr: "" },
    { exitCode: 0, stdout: framed({ ...descriptor, entries: [{ type: 0, flags: 0, sid: USER, mask: 2032127 }, { type: 0, flags: 0, sid: OTHER, mask: 1179785 }] }), stderr: "" },
    { exitCode: 1, stdout: "", stderr: "powershell is not here" },
  ];
  const privacy = powershellPrivacy(() => Promise.resolve(answers.shift() ?? { exitCode: 1, stdout: "", stderr: "" }));
  assert.equal(await privacy.fileIsPrivate(String.raw`D:\cairn\gateway-client-key`), true);
  assert.equal(await privacy.fileIsPrivate(String.raw`D:\cairn\gateway-client-key`), false);
  assert.equal(await privacy.fileIsPrivate(String.raw`D:\cairn\gateway-client-key`), false);
});

void test("signalled gateway ACL checks and the key write bypass a stalled shared PowerShell request", async () => {
  const privacy = powershellPrivacy();
  const path = String.raw`D:\cairn\gateway-keys`;
  const check = async (signal: AbortSignal) => withWindowsScriptSignal(signal, async () =>
    [await privacy.makePrivateDirectory(path), await privacy.fileIsPrivate(path + "\\keys.json"), await privacy.writePrivateFile(path + "\\gateway-key-temp", "key")]);
  const answer = (script: string): ToolRun => {
    const descriptor = { ...reading().descriptor, status: "read", reparse: false, directory: false, label: "none" };
    if (script.includes("[IO.FileMode]::CreateNew")) return { exitCode: 0, stdout: `cairn-private-publication:${JSON.stringify({ status: "secured", identity: "1:2:3" })}\n`, stderr: "" };
    return { exitCode: 0, stdout: framed(script.includes("# cairn-operation: key-acl") ? descriptor : { status: "private", private: true }), stderr: "" };
  };
  const controller = new AbortController();
  const policySignal = new AbortController().signal;
  const standalone: string[] = [];
  const policy = { capture: (_program: string, args: readonly string[]) => {
    const script = decodedScript(args);
    standalone.push(script);
    return Promise.resolve(answer(script));
  }, session: <Result,>(_args: readonly string[], work: (signal: AbortSignal) => Promise<Result>) => work(policySignal) };
  assert.deepEqual(await withServiceCommandPolicy(policy, () => check(controller.signal)), [true, true, true]);
  assert.equal(standalone.length, 3);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new EventEmitter();
  const entered = Promise.withResolvers<void>();
  let pendingId = 0;
  stdin.on("data", (chunk: Buffer) => {
    const { id, script } = JSON.parse(chunk.toString()) as { id: number; script: string };
    if (script.includes("# cairn-operation: stalled")) {
      pendingId = id;
      entered.resolve();
    } else stdout.write(framed({ id, ...answer(script) }));
  });
  const shared = await withServiceCommandPolicy(policy, () => withSharedPowerShell(async () => {
    const stalled = runScript(undefined, "stalled", "Emit @{}");
    await entered.promise;
    try {
      const result = check(controller.signal);
      const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve("waiting on shared FIFO")))]);
      assert.deepEqual(outcome, [true, true, true]);
      assert.equal(standalone.length, 6);
      controller.abort();
      assert.deepEqual(await check(controller.signal), [false, false, false]);
      return await result;
    } finally {
      stdout.write(framed({ id: pendingId, exitCode: 0, stdout: framed({ status: "done" }), stderr: "" }));
      await stalled;
    }
  }, { platform: "win32", startProcess: () =>
    Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => transport.emit("exit") }) }));
  assert.deepEqual(shared, [true, true, true]);
});

void test("standalone gateway ACL checks without a caller signal cancel at sixty seconds", async context => {
  const clock = new SteppedClock();
  context.mock.method(AbortSignal, "timeout", (remaining: number) => {
    const controller = new AbortController();
    clock.setTimeout(() => controller.abort(), remaining);
    return controller.signal;
  });
  const privacy = powershellPrivacy();
  await withServiceCommandPolicy({
    capture: () => {
      const result = Promise.withResolvers<ToolRun>();
      currentWindowsScriptSignal()?.addEventListener("abort", () => result.resolve({ exitCode: 1, stdout: "", stderr: "" }), { once: true });
      assert.ok(clock.fireNext());
      return result.promise;
    },
    session: () => assert.fail("expected standalone ACL check"),
  }, async () => {
    assert.equal(await privacy.makePrivateDirectory(String.raw`D:\cairn\gateway-keys`), false);
    assert.equal(clock.now(), 60_000);
    assert.equal(await privacy.fileIsPrivate(String.raw`D:\cairn\gateway-keys\keys.json`), false);
    assert.equal(clock.now(), 120_000);
    assert.equal(await privacy.writePrivateFile(String.raw`D:\cairn\gateway-keys\gateway-key-temp`, "key"), false);
    assert.equal(clock.now(), 180_000);
  });
});
