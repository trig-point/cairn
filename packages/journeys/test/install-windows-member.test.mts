#!/usr/bin/env node
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile, lstat, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { joinArtifactReady, memberCleanup, memberCommandEnvironment, memberKeyPaths, memberLifecycle, memberUninstallReceipt, memberVerify, requireWindowsMemberHandoff, runWindowsMemberBootstrap, verifyWindowsMemberReinstall,
  waitForJoinArtifact, WINDOWS_MEMBER_FINISH_CEILING_MS, windowsMemberFailure, workerFailureText, writeWindowsMemberHandoff } from "../support/install-windows-member.mts";

import { openMemberAdmitLine } from "../support/install-member.mts";
import { prepareWindowsGuestAgents, type GuestCommand } from "../support/install-windows-agents.mts";
import { STAND_IN_TOKEN } from "../support/stand-in-model.mts";

const NEW_CLAUDE = "\\.local\\bin\\claude.exe", NEW_CODEX = "\\Programs\\OpenAI\\Codex\\bin\\codex.exe";
/** These cases move and delete files, so no folder variable may name a real one. */
async function madeUpHome(context: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "windows-guest-"));
  const before = ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR"].map(name => [name, process.env[name]] as const);
  for (const [name] of before) process.env[name] = home;
  context.after(async () => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

async function preparedGuest(context: TestContext, answers: { install?: { code: number | null; output: string; timedOut?: boolean }; writesNothing?: boolean; warning?: string; found?: string; stuck?: boolean; leftover?: boolean; codex?: { path?: string; version?: string; code?: number; writes?: "nothing" | "link"; old?: "link"; stuck?: boolean; leftover?: boolean; answer?: string } }) {
  const home = await madeUpHome(context), pathFile = join(home, "github-path"), steps: string[] = [], signIns: string[] = [];
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude/.credentials.json"), "saved sign-in");
  const claude = join(home, ".local/bin/claude.exe");
  await mkdir(dirname(claude), { recursive: true });
  await writeFile(claude, "old");
  const codexFolder = join(home, "Programs/OpenAI/Codex"), codexBin = join(codexFolder, "bin"), oldRelease = join(home, "old-release");
  const oldBin = answers.codex?.old === "link" ? oldRelease : codexBin;
  await mkdir(oldBin, { recursive: true });
  for (const name of ["codex.exe", "rg.exe"]) await writeFile(join(oldBin, name), "old");
  if (oldBin === oldRelease) { await mkdir(codexFolder, { recursive: true }); await symlink(oldRelease, codexBin, "junction"); }
  if (answers.codex?.leftover) await mkdir(`${codexBin}.before-install`);
  if (answers.leftover) await writeFile(`${claude}.before-install`, "older");
  // Nothing can be moved in a folder without write access, as with a locked file on Windows.
  const locked = answers.stuck ? dirname(claude) : answers.codex?.stuck ? codexFolder : undefined;
  if (locked !== undefined) await chmod(locked, 0o500);
  const unlock = async () => { if (locked !== undefined) await chmod(locked, 0o700); };
  const run: GuestCommand = async source => {
    if (source.includes("CODEX_RELEASE")) {
      steps.push("codex install"); assert.match(source, /^\$env:CODEX_RELEASE='\d+\.\d+\.\d+'; \$env:CODEX_NON_INTERACTIVE='1'; irm https:\/\/\S+\/install\.ps1 \| iex$/u);
      const existing = await lstat(codexBin).catch(() => undefined);
      if (existing?.isDirectory()) return { code: 1, stdout: "", output: "Cannot replace older standalone install without confirmation" };
      const { code = 0, writes = code === 0 ? "link" : "nothing" } = answers.codex ?? {};
      if (writes === "link") {
        await mkdir(join(home, "new-release"));
        await writeFile(join(home, "new-release", "codex.exe"), "new");
        if (existing) await rm(codexBin);
        await symlink(join(home, "new-release"), codexBin, "junction");
      }
      return { code, stdout: "", output: "Release metadata unavailable" };
    }
    if (source.includes("Get-Command codex")) {
      steps.push("codex in a new shell");
      const stdout = JSON.stringify({ path: `${home.toUpperCase().replaceAll("/", "\\")}${NEW_CODEX}`, version: `codex-cli ${MANAGED_CODEX_VERSION}`, ...answers.codex?.path && { path: answers.codex.path }, ...answers.codex?.version && { version: answers.codex.version } });
      return { code: 0, stdout: answers.codex?.answer ?? stdout, output: stdout };
    }
    if (source.includes("| iex")) {
      steps.push("install"); assert.match(source, /irm https:\/\/\S+\/install\.ps1 \| iex$/u);
      await writeFile(join(home, ".claude.json"), JSON.stringify({ installMethod: "native" }));
      if (!answers.install && !answers.writesNothing) await writeFile(claude, "new");
      return { stdout: "", ...answers.install ?? { code: 0, output: "Installation complete!" } };
    }
    if (source.includes("DoNotExpandEnvironmentNames")) { steps.push("path"); return { code: 0, stdout: "", output: "" }; }
    steps.push("new shell");
    const stdout = `${JSON.stringify({ path: answers.found ?? home.toUpperCase().replaceAll("/", "\\") + NEW_CLAUDE, version: "2.1.340 (Claude Code)" })}\r\n`;
    return { code: 0, stdout, output: `${answers.warning ?? ""}${stdout}` };
  };
  const prepare = () => prepareWindowsGuestAgents({ home, localAppData: home, agents: ["claude", "codex"], pathFile }, codex => { steps.push("stand-in"); signIns.push(codex); return Promise.resolve(true); }, run);
  const text = (name: string) => readFile(join(home, name), "utf8").catch(() => undefined);
  return { home, steps, signIns, unlock, prepare, text, codexFolder, codexBin, oldRelease };
}

void test("a Windows guest gets the newest Claude Code and Cairn's Codex before its stand-in model, and keeps its saved sign-in", async context => {
  const log = context.mock.method(console, "log", () => undefined), guest = await preparedGuest(context, { warning: "WARNING: a module is out of date\r\n" });
  await guest.prepare();
  assert.deepEqual(guest.steps, ["install", "path", "new shell", "codex install", "codex in a new shell", "stand-in"]);
  assert.deepEqual(guest.signIns, [`${guest.home.toUpperCase().replaceAll("/", "\\")}${NEW_CODEX}`]);
  assert.equal(await guest.text(".local/bin/claude.exe"), "new");
  assert.deepEqual(await readdir(join(guest.home, ".local/bin")), ["claude.exe"]);
  assert.equal(await readFile(join(guest.codexBin, "codex.exe"), "utf8"), "new");
  assert.deepEqual(await readdir(guest.codexFolder), ["bin"]);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /^Claude Code in a new shell: \S+\\claude\.exe, 2\.1\.340 \(Claude Code\)$/iu);
  assert.equal(String(log.mock.calls[1]?.arguments[0]).endsWith(`codex.exe, codex-cli ${MANAGED_CODEX_VERSION}`), true);
  assert.match((await guest.text("github-path"))!, /\\\.local\\bin\n\S+\\OpenAI\\Codex\\bin\n$/u);
  assert.deepEqual(JSON.parse((await guest.text(".claude.json"))!), { installMethod: "native", hasCompletedOnboarding: true });
  assert.equal((JSON.parse((await guest.text(".claude/settings.json"))!) as { env: Record<string, string> }).env.ANTHROPIC_AUTH_TOKEN, STAND_IN_TOKEN);
  assert.equal(await guest.text(".claude/.credentials.json"), "saved sign-in");
});

void test("a Windows member that chose Codex alone gets Cairn's Codex before its stand-in model, and no Claude Code", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-member-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const identity = { account: "GUEST\\tester", computer: "guest-member", session: 1, runnerId: 123, accountSid: "S-1-5-21-100-1001" };
  await writeFile(join(directory, ".runner"), JSON.stringify({ agentId: identity.runnerId }));
  await writeFile(join(directory, "member.json"), JSON.stringify({ ...identity, machineName: identity.computer, agents: ["codex"] }));
  const preload = `
    import childProcess from "node:child_process";
    import os from "node:os";
    import { EventEmitter } from "node:events";
    import { mkdirSync, writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { PassThrough } from "node:stream";
    let version = "codex-cli 0.167.0";
    const home = ${JSON.stringify(directory)}, identity = ${JSON.stringify(identity)}, { computer } = identity;
    Object.defineProperty(process, "platform", { value: "win32" });
    os.homedir = () => home;
    os.hostname = () => computer;
    childProcess.execFile = (program, args, _options, callback) => {
      if (args.join(" ") !== "/d /c gh auth status") throw new Error("Unexpected fixture command");
      queueMicrotask(() => callback(Object.assign(new Error("signed out"), { code: 1 }), "", "You are not logged into any GitHub hosts."));
    };
    childProcess.spawn = (program, args) => {
      const line = [program, ...args].join(" ");
      let output = "";
      if (line.includes("PID eq")) output = '"node.exe","1","Console","1","1 K"';
      else if (line.includes("IMAGENAME eq")) output = '"explorer.exe","2","Console","1","1 K"';
      else if (line.includes("/user")) output = '"' + identity.account + '","' + identity.accountSid + '"';
      else if (line.includes("Get-ScheduledTask")) output = JSON.stringify({ tasks: [], services: [], processes: [{ pid: 1, ppid: 0, command: "fixture" }] });
      else if (line.includes("CODEX_RELEASE")) { version = "codex-cli " + line.split("'").at(-4); console.log("Codex install"); mkdirSync(join(home, "Programs/OpenAI/Codex/bin"), { recursive: true }); writeFileSync(join(home, "Programs/OpenAI/Codex/bin/codex.exe"), "new"); }
      else if (line.includes("Get-Command codex")) output = JSON.stringify({ path: home.replaceAll("/", "\\\\") + ${JSON.stringify(NEW_CODEX)}, version });
      else if (line === home.replaceAll("/", "\\\\") + ${JSON.stringify(NEW_CODEX)} + " login --with-api-key") console.log("Stand-in sign-in");
      else if (!/gh --version|\\/groups/.test(line)) throw new Error("Unexpected fixture command");
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => { child.stdout.end(output); child.stderr.end(); setImmediate(() => child.emit("close", 0, null)); });
      return child;
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, fileURLToPath(new URL("../support/install-windows-member.mts", import.meta.url)), "preflight"], {
    encoding: "utf8", windowsHide: true, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, LOCALAPPDATA: directory, COMPUTERNAME: identity.computer, RUNNER_TEMP: directory,
      RUNNER_WORKSPACE: join(directory, "work", "repository"), GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_STEP_SUMMARY: join(directory, "summary"), GITHUB_OUTPUT: join(directory, "output"),
      GITHUB_PATH: join(directory, "path"), CAIRN_MEMBER_MACHINE: identity.computer, CAIRN_WINDOWS_MEMBER_INPUT: join(directory, "member.json") },
  });
  assert.equal(await readFile(join(directory, "output"), "utf8").catch(() => undefined), "ready=true\n", result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Claude Code/u);
  assert.match(result.stdout, new RegExp(`Codex install\\nCodex in a new shell: \\S+codex\\.exe, codex-cli ${MANAGED_CODEX_VERSION.replaceAll(".", "\\.")}\\nStand-in sign-in\\n`, "u"));
  assert.match(await readFile(join(directory, ".codex/config.toml"), "utf8"), /127\.0\.0\.1/u);
});

void test("a Windows guest never goes on with an old Claude Code", async context => {
  context.mock.method(console, "log", () => undefined);
  const old = "C:\\Tools\\npm\\claude.cmd";
  for (const [answers, message, steps] of [
    [{ install: { code: 1, output: "Setting up Claude Code...\r\n\u001b[31mInstallation failed (exit code 5)\u001b[0m\r\n" } }, /^Claude Code install failed in the guest: exit 1, Setting up Claude Code\.\.\. Installation failed \(exit code 5\)$/u, ["install"]],
    [{ install: { code: 1, output: `${"Downloading\r\n".repeat(90)}Checksum verification failed\r\n` } }, /^Claude Code install failed in the guest: exit 1, .{0,580}Downloading Checksum verification failed$/u, ["install"]],
    [{ install: { code: null, timedOut: true, output: `${"Downloading\r\n".repeat(90)}Waiting for a lock\r\n` } }, /^Claude Code install failed in the guest: timed out, .{0,580}Downloading Waiting for a lock$/u, ["install"]],
    [{ writesNothing: true }, /^The installer left no Claude Code at \S+claude\.exe$/u, ["install"]],
    [{ stuck: true }, /^The old Claude Code can't be moved aside: \S+claude\.exe, E[A-Z]+$/u, []],
    [{ leftover: true }, /^An earlier old Claude Code is still at \S+claude\.exe\.before-install$/u, []],
    [{ found: old }, /^A new shell finds C:\\Tools\\npm\\claude\.cmd before the installed \S+\\\.local\\bin\\claude\.exe$/u, ["install", "path", "new shell"]],
  ] as const) {
    const guest = await preparedGuest(context, answers);
    await assert.rejects(guest.prepare(), { message }).finally(guest.unlock);
    assert.deepEqual(guest.steps, steps);
    assert.equal(await guest.text("github-path"), undefined);
    assert.equal(await guest.text(".local/bin/claude.exe"), "found" in answers ? "new" : "old");
    assert.deepEqual(await readdir(join(guest.home, ".local/bin")), ["claude.exe", ..."leftover" in answers ? ["claude.exe.before-install"] : []]);
  }
});

void test("join wait: only an unexpired join artifact counts, and an unreadable listing fails instead of waiting", () => {
  assert.equal(joinArtifactReady({ artifacts: [{ name: "macos-guest-join-2", expired: false }] }, "2"), true);
  for (const listing of [{ artifacts: [] }, { artifacts: [{ name: "macos-guest-join-2", expired: true }] }, { artifacts: [{ name: "macos-guest-join-1", expired: false }] }]) {
    assert.equal(joinArtifactReady(listing, "2"), false);
  }
  for (const listing of [null, {}, { message: "Not Found" }, { artifacts: [{}] }]) assert.throws(() => joinArtifactReady(listing, "2"), /Unreadable artifact listing/u);
});

function joinWait(readJobs: () => Promise<unknown>, artifactAt = Infinity) {
  let elapsed = 0;
  const warnings: string[] = [];
  const options = {
    attempt: "2", deadline: 30_000, readJobs, now: () => elapsed,
    pause: (milliseconds: number) => { elapsed += milliseconds; return Promise.resolve(); },
    warn: (message: string) => { warnings.push(message); },
    readArtifacts: () => Promise.resolve({ artifacts: elapsed >= artifactAt ? [{ name: "macos-guest-join-2", expired: false }] : [] }),
  };
  return { options, warnings };
}

const macHostJob = (status: string, conclusion: string | null, attempt = 2) => ({
  name: "Mac host guest install", run_attempt: attempt, status, conclusion,
});

void test("join wait stops on the Mac host result when no join line was published", async () => {
  for (const result of ["failure", "cancelled", "skipped", "success"]) {
    const { options } = joinWait(() => Promise.resolve({ jobs: [macHostJob("completed", result)] }));
    await assert.rejects(waitForJoinArtifact(options), { message: `Mac host guest install finished with result ${result} without publishing a join line` });
    assert.equal(options.now(), 0);
  }
});

void test("join wait keeps polling while the Mac host is running", async () => {
  let reads = 0;
  const { options, warnings } = joinWait(() => {
    reads++;
    return Promise.resolve({ jobs: [...(reads === 1 ? [macHostJob("completed", "failure", 1)] : []), macHostJob("in_progress", null)] });
  }, 30_000);
  await waitForJoinArtifact(options);
  assert.equal(options.now(), 30_000);
  assert.equal(reads, 2);
  assert.deepEqual(warnings, []);
});

void test("join wait logs unreadable Mac host status once and keeps polling", async () => {
  let reads = 0;
  const { options, warnings } = joinWait(() => {
    if (++reads === 1) return Promise.reject(new Error("gh exited 1"));
    return Promise.resolve({ jobs: [macHostJob("completed", null)] });
  }, 30_000);
  await waitForJoinArtifact(options);
  assert.equal(reads, 2);
  assert.equal(options.now(), 30_000);
  assert.deepEqual(warnings, ["Still waiting for the join line (Mac host job status unavailable)."]);
});

void test("member keys: find the admission credential when the Windows runner has no HOME", () => {
  const environment: NodeJS.ProcessEnv = { USERPROFILE: "/member-home" };
  assert.ok(memberKeyPaths("member-node", environment, "/member-home").includes(join("/member-home", ".local", "state", "cairn", "credentials", "member-node.json")));
  assert.equal(environment.HOME, undefined);
});

void test("member commands: only gh receives GitHub tokens and the runner environment stays unchanged", () => {
  const environment = { PATH: "member-bin", GH_TOKEN: "github", github_token: "github-lower", GH_ENTERPRISE_TOKEN: "enterprise", github_enterprise_token: "enterprise-lower", CAIRN_BOOTSTRAP_TOKEN: "bootstrap" };
  assert.deepEqual(memberCommandEnvironment("gh", environment), environment);
  for (const program of ["powershell.exe", "cmd.exe", process.execPath]) {
    assert.deepEqual(memberCommandEnvironment(program, environment), { PATH: "member-bin" });
  }
  assert.equal(environment.GH_TOKEN, "github");
});

void test("Windows member reports a failed bootstrap with its exit code and redacted output", async () => {
  const text = `Install these prerequisites, then rerun:\r\n  - Codex fixture-value ${"f".repeat(40)}\r\n\r\n`;
  await assert.rejects(runWindowsMemberBootstrap(() => Promise.resolve({ code: 1, text }), "build", () => Promise.resolve(["fixture-value"])),
    { message: "Windows member installer exited 1:\nInstall these prerequisites, then rerun:\n- Codex [redacted] [REDACTED]" });
});
void test("Windows member still requires a commit line after a zero exit", async () => {
  await assert.rejects(runWindowsMemberBootstrap(() => Promise.resolve({ code: 0, text: "Setup finished" }), "build"), { message: "Windows member installer did not confirm the published commit" });
});

void test("Windows member writes a sealed admit line bound to its machine and run attempt", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-windows-handoff-"));
  try {
    const handoff = join(folder, "member.enc"), admitFile = join(folder, "admit-line.txt");
    const key = Buffer.alloc(32, 17), run = "77-2", launcher = join(folder, "cairn.cmd");
    const line = "cairn admit --review-research-host 'mac-host' -- 'windows-member' 'join-credential'\r\n";
    assert.equal(await writeWindowsMemberHandoff({ launcher, admitFile, handoff, key, run }, async args => {
      assert.deepEqual(args, [launcher, "setup", "--print-admit-line", "--save-admit-line"]);
      await writeFile(admitFile, line);
      return 0;
    }), true);
    const sealed = await readFile(handoff);
    assert.deepEqual(openMemberAdmitLine(sealed, key, run, "windows-member"), { reviewResearchHost: "mac-host", nodeId: "windows-member", secret: "join-credential" });
    assert.throws(() => openMemberAdmitLine(sealed, key, run, "other-member"), /Invalid member approval handoff/u);
    assert.throws(() => openMemberAdmitLine(sealed, key, "77-1", "windows-member"), /Invalid member approval handoff/u);
    await assert.rejects(readFile(admitFile), { code: "ENOENT" });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

void test("Windows member logs the redacted worker summary when the admit line is missing", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-windows-worker-"));
  try {
    const handoff = join(folder, "member.enc"), summary = join(folder, "summary.md");
    const messages: string[] = [];
    const requireHandoff = () => requireWindowsMemberHandoff(handoff, summary, message => messages.push(message));
    const missingHandoff = { message: "The Windows member finished without publishing an admit line" };
    const failure = "Codex config already names a model or the stand-in provider";
    await writeFile(summary, `${failure}\nKey: ${"f".repeat(32)}\n`);
    await assert.rejects(requireHandoff(), missingHandoff);
    assert.deepEqual(messages.splice(0), [`Windows member: ${failure}\nWindows member: Key: [REDACTED]`]);
    await writeFile(summary, "Codex error: rotated-fixture");
    await assert.rejects(requireWindowsMemberHandoff(handoff, summary, message => messages.push(message),
      () => Promise.resolve(["initial-fixture", "rotated-fixture"])), /ACCESS_OUTPUT_REFUSED/u);
    assert.deepEqual(messages, []);
    for (const emptySummary of ["", undefined]) {
      if (emptySummary === undefined) await rm(summary);
      else await writeFile(summary, emptySummary);
      await assert.rejects(requireHandoff(), missingHandoff);
      assert.deepEqual(messages, []);
    }
    await writeFile(handoff, "sealed");
    await requireHandoff();
    assert.deepEqual(messages, []);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

void test("a paired Windows member reinstall keeps its config and credential with no duplicate scheduled task", () => {
  const before = { config: Buffer.from("{}"), credential: Buffer.from(JSON.stringify({ nodeId: "member", secret: "x".repeat(64) })), tasks: ["\\Cairn\\cairn-connector", "\\Cairn\\cairn-herdr"] };
  verifyWindowsMemberReinstall(before, { ...before, config: Buffer.from("{}") }, "member");
  const empty = { ...before, tasks: [] }, twoFolders = { ...before, tasks: ["\\Cairn\\cairn-connector", "\\cairn-connector"] };
  for (const [previous, after] of [[before, { ...before, tasks: before.tasks.slice(1) }], [empty, empty], [twoFolders, twoFolders]] as const) {
    assert.throws(() => verifyWindowsMemberReinstall(previous, { ...after, tasks: [...after.tasks] }, "member"), /scheduled tasks/u);
  }
});

void test("member lifecycle: run-owned cleanup runs after a partial install, and the worker text keeps every cause of a triple failure", async () => {
  const runs: string[] = [];
  const step = (name: string, failure: string | undefined) => () => { runs.push(name); return failure ? Promise.reject(new Error(failure)) : Promise.resolve(); };
  const lifecycle = (failure: string | undefined, leftInstall: boolean) => memberLifecycle(step("work", failure), () => Promise.resolve(leftInstall), step("cleanup", undefined));
  for (const [failure, leftInstall, expected] of [[undefined, false, ["work", "cleanup"]], ["partial install", true, ["work", "cleanup"]], ["install never started", false, ["work"]]] as const) {
    runs.length = 0;
    if (failure) await assert.rejects(lifecycle(failure, leftInstall), new RegExp(failure, "u")); else await lifecycle(failure, leftInstall);
    assert.deepEqual(runs, expected, failure ?? "success");
  }
  const triple = memberLifecycle(step("install", "install"), () => Promise.resolve(true), () => memberCleanup(step("uninstall", "uninstall"), step("verify", "verify")));
  await assert.rejects(triple, (error: unknown) => workerFailureText(error) === "Windows member install and cleanup failed\ninstall\nWindows member uninstall and verify failed\nuninstall\nverify");
  const build = "a".repeat(40), detail = "Uninstall did not confirm completion";
  const env = { GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", CAIRN_INSTALL_BUILD: build };
  const removal = () => memberCleanup(step("uninstall", detail), step("verify", "later cleanup"));
  await assert.rejects(removal(), (error: unknown) => {
    assert.deepEqual(windowsMemberFailure(error, env), { run: "42", attempt: "1", build, detail });
    assert.equal(windowsMemberFailure(new AggregateError([new Error("earlier private failure"), error]), env), undefined);
    return true;
  });
});

void test("member cleanup: an unadmitted member needs no host revoke, verify runs after a failed uninstall, and the leftover checks run after a failed removal wait", async () => {
  for (const [admitted, failures] of [[false, 0], [true, 1]] as const) {
    let verified = false;
    const cleanup = memberCleanup(() => { memberUninstallReceipt("Cairn uninstalled.\n", "member", admitted); return Promise.resolve(); }, () => { verified = true; return Promise.resolve(); });
    if (failures) await assert.rejects(cleanup, /did not confirm host revocation/u); else await cleanup;
    assert.equal(verified, true, `admitted ${admitted}`);
  }
  await assert.rejects(memberVerify(() => Promise.reject(new Error("removal")), () => Promise.reject(new Error("checks"))),
    (error: unknown) => error instanceof AggregateError && error.errors.map(cause => (cause as Error).message).join() === "removal,checks");
});

void test("member finish waits out the worker's install, reinstall, uninstall and six hang-bounded steps", () => {
  assert.equal(WINDOWS_MEMBER_FINISH_CEILING_MS, 107 * 60_000);
});

void test("a Windows guest never goes on with an old Codex", async context => {
  context.mock.method(console, "log", () => undefined);
  const claude = ["install", "path", "new shell"];
  for (const [codex, message, steps] of [
    [{ code: 1 }, /^Codex \d+\.\d+\.\d+ install failed in the guest: exit 1, Release metadata unavailable$/u, [...claude, "codex install"]],
    [{ code: 1, writes: "link" }, /exit 1, Release metadata unavailable$/u, [...claude, "codex install"]],
    [{ writes: "nothing" }, /^The installer left no Codex at \S+codex\.exe$/u, [...claude, "codex install"]],
    [{ stuck: true }, /^The old Codex can't be moved aside: \S+bin, E[A-Z]+$/u, claude],
    [{ leftover: true }, /^An earlier old Codex is still at \S+bin\.before-install$/u, claude],
    [{ answer: "The system cannot find the file" }, /^Codex in a new shell gave no readable answer: The system cannot find the file$/u, [...claude, "codex install", "codex in a new shell"]],
    [{ path: "C:\\Tools\\npm\\codex.cmd" }, /^A new shell finds C:\\Tools\\npm\\codex\.cmd before the installed \S+\\OpenAI\\Codex\\bin\\codex\.exe$/u, [...claude, "codex install", "codex in a new shell"]],
    [{ version: "codex-cli 0.167.0" }, /^A new shell finds codex-cli 0\.167\.0, not Codex \d+\.\d+\.\d+$/u, [...claude, "codex install", "codex in a new shell"]],
  ] as const) {
    const guest = await preparedGuest(context, { codex });
    await assert.rejects(guest.prepare(), { message }).finally(guest.unlock);
    assert.deepEqual(guest.steps, steps);
    const kept = steps.length < 5;
    assert.equal(await readFile(join(guest.codexBin, "codex.exe"), "utf8"), kept ? "old" : "new");
    assert.equal((await lstat(guest.codexBin)).isSymbolicLink(), !kept);
    assert.deepEqual(await readdir(guest.codexFolder), ["bin", ..."leftover" in codex ? ["bin.before-install"] : []]);
  }
});

void test("a Windows guest's old Codex link is replaced or put back as a link, and the folder behind it keeps its files", async context => {
  context.mock.method(console, "log", () => undefined);
  for (const [code, release] of [[0, "new-release"], [1, "old-release"]] as const) {
    const guest = await preparedGuest(context, { codex: { old: "link", code, writes: "link" } });
    if (code === 0) await guest.prepare(); else await assert.rejects(guest.prepare(), /Release metadata unavailable$/u);
    assert.equal((await lstat(guest.codexBin)).isSymbolicLink(), true);
    assert.equal(await realpath(guest.codexBin), await realpath(join(guest.home, release)));
    assert.deepEqual(await readdir(guest.codexFolder), ["bin"]);
    assert.deepEqual(await readdir(guest.oldRelease), ["codex.exe", "rg.exe"]);
  }
});

void test("an installer that hangs in a Windows guest is ended with everything it started", async context => {
  const stopped: string[][] = [], platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  const spawned = new Promise<void>(started => { context.mock.method(childProcess, "spawn", () => { started(); return child; }); });
  context.mock.method(childProcess, "execFile", (program: string, args: string[]) => { stopped.push([program, ...args]); child.emit("close", 1); });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  syncBuiltinESMExports();
  context.after(() => { Object.defineProperty(process, "platform", platform); context.mock.restoreAll(); syncBuiltinESMExports(); });
  const home = await madeUpHome(context);
  const refused = assert.rejects(prepareWindowsGuestAgents({ home, localAppData: home, agents: ["claude"], pathFile: join(home, "path") }, () => Promise.resolve(true)), { message: "Claude Code install failed in the guest: timed out, Downloading" });
  await spawned;
  child.stdout.emit("data", Buffer.from("Downloading"));
  context.mock.timers.tick(10 * 60_000);
  await refused;
  assert.deepEqual(stopped, [["taskkill", "/pid", "4242", "/T", "/F"]]);
});
