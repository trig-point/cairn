#!/usr/bin/env node
import assert from "node:assert/strict";
import test from "node:test";
import { finishPairedMember, firstMemberUninstallError, installUntilCleanup, memberBootstrap, memberConfig, memberLegPassed, memberUninstallFailureSummary, stopMemberTask, verifyMemberReinstall } from "../support/install-macos-member.mts";

const config = { root: "/tart", image: "example/macos@sha256:abc", namePrefix: "cairn-member-nightly-", home: "/guest-home",
  workDirectory: "/guest-home/cairn-task", stateDirectory: "/state", node: "/usr/local/bin/node", gh: "/opt/homebrew/bin/gh", codex: "/usr/local/bin/codex",
  claude: "/usr/local/bin/claude", vncModule: "/tools/vnc.mts", uvx: "/opt/homebrew/bin/uvx", path: "/usr/bin:/bin", provision: [] };

void test("the member guest takes only the member prefix", () => {
  assert.equal(memberConfig({ ...config }).namePrefix, "cairn-member-nightly-");
  for (const namePrefix of ["cai3840-host-", "cairn-host-member-"]) assert.throws(() => memberConfig({ ...config, namePrefix }), /must start with cairn-member-/u, namePrefix);
});

void test("the Mac member is green only when both checks for a GitHub login said no", context => {
  context.mock.method(console, "log", () => undefined);
  const start = "GitHub login at the start: no", end = "GitHub login at the end: no", stages = ["inventory", "verify"];
  const passed = (answers: { gitHubLogins?: string[] }, verify = 0) => memberLegPassed({
    run: "1", attempt: "1", sha: "a".repeat(40), image: config.image, desktop: true, finished: true, stages: { inventory: 0, verify }, ...answers,
  }, stages, false);
  assert.equal(passed({ gitHubLogins: [start, end] }), true);
  assert.equal(passed({ gitHubLogins: [start, end] }, 1), false);
  for (const answers of [{ gitHubLogins: ["GitHub login at the start: yes", end] }, { gitHubLogins: [start] }, {}]) assert.equal(passed(answers), false);
});

void test("the member installs the published build and refuses previous-release mode", () => {
  const build = "a".repeat(40), downloads = "published-downloads";
  assert.deepEqual(memberBootstrap({ CAIRN_INSTALL_BUILD: build, CAIRN_INSTALL_DOWNLOADS: downloads }), ["--ref", build, "--downloads", downloads]);
  assert.throws(() => memberBootstrap({ CAIRN_INSTALL_MODE: "previous-release", CAIRN_INSTALL_BUILD: build, CAIRN_INSTALL_DOWNLOADS: downloads }), /only a published build/u);
});

void test("the member holds through the joint outcome and cleans up after a failed install or reinstall", async () => {
  for (const [installed, allowed, fail, expected] of [
    [true, true, false, ["reinstall", "cleanup"]], [false, true, false, ["cleanup"]],
    [true, false, false, ["cleanup"]], [true, true, true, ["reinstall", "cleanup"]],
  ] as const) {
    const events: string[] = [];
    const gate = Promise.withResolvers<boolean>();
    const report = finishPairedMember(installed, () => gate.promise,
      () => { events.push("reinstall"); return fail ? Promise.reject(new Error("bootstrap refused")) : Promise.resolve(); },
      () => { events.push("cleanup"); return Promise.resolve(); });
    assert.deepEqual(events, []);
    gate.resolve(allowed);
    if (fail) await assert.rejects(report, /bootstrap refused/u);
    else await report;
    assert.deepEqual(events, expected);
  }
});

void test("an early cleanup release aborts the active member installer", async () => {
  const cleanup = Promise.withResolvers<void>(), active = Promise.withResolvers<AbortSignal>();
  const install = installUntilCleanup(() => cleanup.promise, signal => {
    active.resolve(signal);
    return cleanup.promise.then(() => { signal.throwIfAborted(); });
  });
  const signal = await active.promise;
  assert.equal(signal.aborted, false);
  cleanup.resolve();
  await assert.rejects(install, /install stopped for cleanup/u);
});

void test("member teardown distinguishes a never-started task from an unconfirmed stop", async () => {
  const guest = memberConfig(config);
  for (const [receipt, stopped] of [["", true], ["started.json", false], ["install.json", false]] as const) {
    assert.equal(await stopMemberTask(guest, Infinity, {
      read: (_config, path) => Promise.resolve(receipt && path.endsWith(receipt) ? Buffer.from("{}") : undefined),
      stop: () => Promise.resolve(false),
    }), stopped);
  }
});

void test("the member bootstrap rerun preserves its config credential and connector", () => {
  const before = { config: Buffer.from("{}"), credential: Buffer.from(JSON.stringify({ nodeId: "member", secret: "x".repeat(64) })), services: ["cairn.connector", "cairn.herdr"] };
  verifyMemberReinstall(before, before, "member");
  assert.throws(() => verifyMemberReinstall(before, { ...before, config: Buffer.from('{"changed":true}') }, "member"), /changed config/u);
  assert.throws(() => verifyMemberReinstall(before, { ...before, credential: Buffer.from("{}") }, "member"), /credential/u);
  assert.throws(() => verifyMemberReinstall(before, before, "wrong-member"), /credential/u);
  assert.throws(() => verifyMemberReinstall(before, { ...before, services: [...before.services, "cairn.connector"] }, "member"), /launchd services/u);
});

void test("the Mac member uninstall summary reports the failed check and caps the sanitized first error", () => {
  const detail = "could not disconnect ".repeat(12);
  assert.equal(memberUninstallFailureSummary("CLI exit", 7, `Link from guest-user: ${detail}\nAnother error`, ["guest-user"]),
    `Mac member uninstall failed (CLI exit, exit code 7): ${`Link from [redacted]: ${detail}`.slice(0, 200)}`);
  assert.equal(memberUninstallFailureSummary("receipt check", 0, "Member uninstall did not confirm host revocation", []),
    "Mac member uninstall failed (receipt check, exit code 0): Member uninstall did not confirm host revocation");
  assert.equal(memberUninstallFailureSummary("stage exception", undefined, "The installed launcher is missing", []),
    "Mac member uninstall failed (stage exception, exit code unavailable): The installed launcher is missing");
  const progress = "cairn: Discovering uninstall artifacts\ncairn: Discovering uninstall artifacts: done\n";
  const first = firstMemberUninstallError("Kept files\nCairn uninstall incomplete: install lock is busy.\n", progress, true);
  assert.equal(memberUninstallFailureSummary("CLI exit", null, first, []),
    "Mac member uninstall failed (CLI exit, exit code unavailable): Cairn uninstall incomplete: install lock is busy.");
  assert.equal(firstMemberUninstallError("Registry refused: guest\nHost refusal: lock-held (PID 12, operator command)\n", progress, true), "Host refusal: lock-held");
  for (const output of ["CAIRN_INSTALL_HANDOFF_KEY=short-value", "cairn admit -- 'member' 'short-value'",
    "Install with --join host", `short-payload.${"f".repeat(64)}`, "accountSid: short-value"]) {
    assert.equal(memberUninstallFailureSummary("CLI exit", 1, output, []),
      "Mac member uninstall failed (CLI exit, exit code 1): [withheld]");
  }
  assert.equal(memberUninstallFailureSummary("CLI exit", 1, "", []), "Mac member uninstall failed (CLI exit, exit code 1): No error line");
});
