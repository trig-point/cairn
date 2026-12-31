import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import test from "node:test";
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { GITHUB_MERGE_DEADLINE_ENV, GITHUB_MERGE_EXPIRED_EXIT, GITHUB_MERGE_TIMEOUT_EXIT } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, GITHUB_HOST, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import { withNativeFileHelper } from "@cairn/host-service/native-file";
import { quote } from "@cairn/host-service/windows-powershell";
import { writeFixtureLoginShell } from "../../../test-support/agent-cli.mts";
import { isolatedGitCredentials } from "../../../test-support/isolated-git-credentials.mts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { agentStartEnvironment, configureGitHubWorktree, githubLaneProof, githubLaneSetup, installGitHubLaneCommands, posixAgentStartEnvironment, prepareWindowsGitHubShell, windowsPathToGitBash, writeGitRelayConfig } from "../src/github-lane-environment.ts";
import { quoteForPosixShell } from "../src/environment-probe.ts";
import { runGitHubCli } from "../src/github-lane-command.ts";
import { commandRepositories } from "../src/github-lane-target.ts";
import { deriveLaneStartKey } from "../src/local-socket.ts";
import { startSpawnRelayListener } from "../src/spawn-relay.ts";
import { installWindowsGitHubLauncher, writeWindowsLauncherManifest } from "../src/windows-gh-launcher.ts";
import { makePrivateFixtureDirectory, profileScratchParent, setFixturePrivacy } from "./support/native-private-fixture.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

void test("Git Bash paths require a Windows drive root and preserve spaces and quotes", () => {
  assert.equal(windowsPathToGitBash(String.raw`D:\lane tools\x`), "/d/lane tools/x");
  assert.equal(windowsPathToGitBash("D:/"), "/d/");
  assert.ok(githubLaneSetup(windowsPathToGitBash("C:/a's files")).endsWith(String.raw`export PATH='/c/a'\''s files':"$PATH"`));
  for (const path of ["", "relative", "C:relative", String.raw`\rooted`, String.raw`\\server\share`]) {
    assert.throws(() => windowsPathToGitBash(path), { message: "Expected a drive-absolute Windows path" });
  }
});

void test("Windows shell setup sets the Claude env file only for Claude launches with a repository", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await mkdtemp(join(process.cwd(), "cai-claude-shell-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "Claude's launcher");
  // The start environment rides in the same shell so the file starts PowerShell once for both (scripts/powershell-start-allowances.json).
  const env: NodeJS.ProcessEnv = { ...await isolatedGitCredentials(root), PATHEXT: process.env.PATHEXT,
    CAIRN_AGENT_KIND: "stale", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1" };
  await mkdir(directory);
  await Promise.all(["gh.exe", "git.exe"].map(tool => copyFile(process.execPath, join(directory, tool))));
  const readyMarkers: string[] = [];
  const outcomes = await Promise.all((["ps", "cmd"] as const).map(async shell => {
    const cmd = shell === "cmd";
    const launch = `console.log(process.env.CLAUDE_ENV_FILE ?? 'missing')`;
    const child = cmd ? `@"${process.execPath}" -e "${launch}"` : `& ${quote(process.execPath)} -e ${quote(launch)}`;
    const startChild = cmd ? `@"${process.execPath}" -e "${printStartEnvironment}"` : `& ${quote(process.execPath)} -e ${quote(printStartEnvironment)}`;
    const driver = cmd ? "driver.cmd" : "driver.ps1";
    const lines = [cmd ? "@echo off" : "$ErrorActionPreference = 'Stop'"];
    const launches = [["owner/repo", true], [undefined, true], ["owner/repo", true], ["owner/repo", false]] as const;
    for (const [index, [repo, claude]] of launches.entries()) {
      const setup = join(directory, `${shell}-${index}`);
      await mkdir(setup);
      const text = await prepareWindowsGitHubShell(directory, join(setup, "ready"), shell, repo, claude);
      lines.push(cmd ? `call ${text} || exit /b 1` : text, child);
    }
    for (const [index, [start]] of startsInOnePane.entries()) {
      const setup = join(directory, `${shell}-start-${index}`);
      await mkdir(setup);
      const ready = join(setup, "ready");
      readyMarkers.push(ready);
      const repo = index % 2 === 0 ? undefined : "owner/repo";
      const text = await prepareWindowsGitHubShell(directory, ready, shell, repo, start.kind === "claude", false, agentStartEnvironment(start));
      lines.push(cmd ? `call ${text} || exit /b 1` : text, startChild);
    }
    await writeFile(join(root, driver), [...lines, ""].join("\r\n"));
    const executable = cmd ? "cmd.exe" : "WindowsPowerShell/v1.0/powershell.exe";
    const args = cmd ? ["/d", "/c", driver] : ["-NoProfile", "-File", driver];
    const result = await systemGitRunner(env, join(env.SystemRoot!, "System32", executable))(root, args, context.signal);
    assert.ok(result.ok, result.ok ? undefined : result.detail);
    return result.stdout.toString().trim().split(/\r?\n/u).filter(line => line !== "GitHub lane setup skipped");
  }));
  const hook = join(directory, "claude-env");
  const expected = [hook, "missing", hook, "missing", ...expectedLines()];
  assert.deepEqual(outcomes, [expected, expected]);
  for (const ready of readyMarkers) assert.equal(await readFile(ready, "utf8"), "", ready);
});

const printStartEnvironment = "console.log([process.env.CAIRN_AGENT_KIND, "
  + "process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW].map(value => value === undefined ? 'unset' : value === '' ? 'empty' : value).join(' '))";
// One pane shell runs every start in order, so a later start must clear what an earlier one exported.
const startsInOnePane = [
  // First, so it has to clear what the shell inherited.
  [{ kind: "claude", name: "boss-director" }, "unset unset"],
  [{ kind: "claude", name: "night-orch", agentRole: "orchestrator" }, "orchestrator unset"],
  [{ kind: "codex", name: "lane-a", agentRole: "lane" }, "lane unset"],
  [{ kind: "claude", name: "boss", agentRole: "director" }, "director unset"],
  [{ kind: "claude", name: "lane-b" }, "lane unset"],
  [{ kind: "gemini", name: "team-orch" }, "orchestrator unset"],
] as const;
const expectedLines = () => startsInOnePane.map(([, line]) => line);

void test("a start's role reaches the agent's environment, and no start sets a Claude compaction window", () => {
  assert.deepEqual(startsInOnePane.map(([start]) => agentStartEnvironment(start)), [
    { CAIRN_AGENT_KIND: undefined, CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
    { CAIRN_AGENT_KIND: "orchestrator", CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
    { CAIRN_AGENT_KIND: "lane", CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
    { CAIRN_AGENT_KIND: "director", CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
    { CAIRN_AGENT_KIND: "lane", CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
    { CAIRN_AGENT_KIND: "orchestrator", CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined },
  ]);
});

void test("a start with no role exports the role its name implies, directors included, and a given role wins", () => {
  const starts = [
    ["cairn-director", undefined, undefined],
    ["x-director", null, undefined],
    ["orch-director", undefined, undefined],
    ["director-tier-orch", undefined, "orchestrator"],
    ["night-orch-helper", undefined, "orchestrator"],
    ["director-helper", undefined, "lane"],
    ["fix-login", undefined, "lane"],
    ["cairn-director", "lane", "lane"],
  ] as const;
  assert.deepEqual(starts.map(([name, agentRole]) => [name, agentRole, ...Object.values(agentStartEnvironment({ name, agentRole }))]),
    starts.map(start => [...start, undefined]));
});

void test("POSIX start environment text sets and clears the start's values in one shell", {
  skip: process.platform === "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const script = startsInOnePane.flatMap(([start]) => [posixAgentStartEnvironment(agentStartEnvironment(start)),
    `${quoteForPosixShell(process.execPath)} -e ${quoteForPosixShell(printStartEnvironment)}`]).join("\n");
  const result = await systemGitRunner({ PATH: "/usr/bin:/bin", CAIRN_AGENT_KIND: "lane", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1" }, "/bin/sh")(process.cwd(), ["-c", script], context.signal);
  assert.ok(result.ok, result.ok ? undefined : result.detail);
  assert.deepEqual(result.stdout.toString().trim().split("\n"), expectedLines());
});

void test("Windows shell setup for a lane with no repository keeps gh on the user's login despite XDG_CONFIG_HOME", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await mkdtemp(join(process.cwd(), "cai-gh-config-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "launcher");
  const appData = join(root, "appdata");
  await Promise.all([mkdir(directory), mkdir(join(appData, "GitHub CLI"), { recursive: true })]);
  await Promise.all(["gh.exe", "git.exe"].map(tool => copyFile(process.execPath, join(directory, tool))));
  // Without PATHEXT, PowerShell opens node.exe as a document before any repo step sets it, and its output is lost.
  const env: NodeJS.ProcessEnv = { ...await isolatedGitCredentials(root), APPDATA: appData, PATHEXT: process.env.PATHEXT };
  delete env.GH_CONFIG_DIR;
  const readyMarkers: string[] = [];
  const outcomes = await Promise.all((["ps", "cmd"] as const).map(async shell => {
    const cmd = shell === "cmd";
    const print = `console.log(process.env.GH_CONFIG_DIR ?? 'unset')`;
    const child = cmd ? `@"${process.execPath}" -e "${print}"` : `& ${quote(process.execPath)} -e ${quote(print)}`;
    const lines = [cmd ? "@echo off" : "$ErrorActionPreference = 'Stop'"];
    for (const [index, repo] of [undefined, "owner/repo"].entries()) {
      const setup = join(directory, `${shell}-${index}`);
      await mkdir(setup);
      readyMarkers.push(join(setup, "ready"));
      const text = await prepareWindowsGitHubShell(directory, join(setup, "ready"), shell, repo, false);
      lines.push(cmd ? `call ${text} || exit /b 1` : text, child);
      if (cmd) lines.push("@set GH_CONFIG_DIR=");
      else lines.push("Remove-Item Env:GH_CONFIG_DIR -ErrorAction SilentlyContinue");
    }
    const driver = cmd ? "driver.cmd" : "driver.ps1";
    await writeFile(join(root, `${shell}-${driver}`), [...lines, ""].join("\r\n"));
    const executable = cmd ? "cmd.exe" : "WindowsPowerShell/v1.0/powershell.exe";
    const args = cmd ? ["/d", "/c", `${shell}-${driver}`] : ["-NoProfile", "-File", `${shell}-${driver}`];
    const result = await systemGitRunner(env, join(env.SystemRoot!, "System32", executable))(root, args, context.signal);
    assert.ok(result.ok, result.ok ? undefined : result.detail);
    return result.stdout.toString().trim().split(/\r?\n/u).filter(line => line !== "GitHub lane setup skipped");
  }));
  const expected = [join(appData, "GitHub CLI"), "unset"];
  assert.deepEqual(outcomes, [expected, expected]);
  for (const ready of readyMarkers) assert.equal(await readFile(ready, "utf8"), "", ready);
});

void test("Windows install writes and replaces claude-env beside the launchers", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-claude-env-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = join(root, "Claude's files");
  const credential = join(stateRoot, "key.json");
  const directory = await installGitHubLaneCommands(stateRoot, credential, process.env, true);
  assert.ok(directory);
  const hook = join(directory, "claude-env");
  const source = await readFile(hook, "utf8");
  const pathEntry = /export PATH=(.*):"\$PATH"\n$/u.exec(source)?.[1];
  const bashDirectory = `/${directory[0]!.toLowerCase()}${directory.slice(2).split(sep).join("/")}`;
  assert.equal(pathEntry, `'${bashDirectory.replace("Claude's files", String.raw`Claude'\''s files`)}'`);
  const previous = join(root, "previous-env");
  await link(hook, previous);
  await writeFile(previous, "stale\n");
  assert.equal(await installGitHubLaneCommands(stateRoot, credential, process.env, true), directory);
  assert.equal(await readFile(hook, "utf8"), source);
  assert.equal(await readFile(previous, "utf8"), "stale\n");
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith("claude-env")), ["claude-env"]);
});

void test("a Windows upgrade installs new shims while the old launcher is running", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-gh-upgrade-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = await isolatedGitCredentials(root);
  const laneBin = join(root, "lane-bin");
  await mkdir(laneBin);
  await setFixturePrivacy(laneBin, "directory", true);
  const oldLauncher = await installWindowsGitHubLauncher(laneBin);
  const occupied = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = createServer((_request, reply) => {
    occupied.resolve();
    void release.promise.then(() => reply.end("done"));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const driver = `fetch('http://127.0.0.1:${address.port}').then(reply => reply.text()).then(text => console.log(text))`;
  await writeWindowsLauncherManifest(oldLauncher, [process.execPath, "-e", driver]);
  const old = systemGitRunner(env, oldLauncher)(root, [], context.signal);
  try {
    await Promise.race([occupied.promise, old.then(() => assert.fail("The old launcher exited before the upgrade"))]);
    const credential = join(root, "key.json");
    const active = await installGitHubLaneCommands(root, credential, env, true);
    assert.ok(active && active !== laneBin, "The upgrade selected the old launcher image");
    const fresh = await systemGitRunner(env, join(active, "gh.exe"))(root, ["extension", "list"], context.signal);
    assert.ok(!fresh.ok && fresh.detail.includes("GitHub CLI command unavailable."));
    await proveOldLauncherAfterUpgrade(root, oldLauncher, credential, env, context.signal);
  } finally {
    release.resolve();
    const previous = await old;
    server.close();
    assert.ok(previous.ok && previous.stdout.toString().trim() === "done");
  }
});

void test("a lane's gh says GitHub access timed out once the token deadline passed, and a refusal before then keeps its text", context => withNativeFileHelper(async () => {
  const root = await makePrivateFixtureDirectory("cai-gh-deadline-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const secret = "machine-fixture-secret";
  const credentialPath = join(root, "key.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  let asked = Promise.withResolvers<(result: GitHubTokenResult) => void>();
  const socketPath = resolveSpawnRelaySocketPath(root);
  const relay = await startSpawnRelayListener({ socketPath, key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: () => new Promise(resolve => asked.resolve(resolve)),
  });
  context.after(() => relay.close());
  const limit = 10_000;
  const run = async (answer: (reply: (result: GitHubTokenResult) => void, clock: StepClock) => void) => {
    asked = Promise.withResolvers();
    const clock: StepClock = { now: 2 * limit, deadline: new AbortController(), tick: undefined };
    let stderr = "";
    const output = { stdout: new PassThrough(), stderr: new PassThrough().on("data", (chunk: Buffer) => { stderr += chunk.toString(); }) };
    const status = runGitHubCli(["pr", "view"], { executable: process.execPath, stateRoot: root, credentialPath, socketPath },
      { CAIRN_GITHUB_REPO: "first/repo" }, output,
      { signal: milliseconds => { assert.equal(milliseconds, limit); return clock.deadline.signal; }, now: () => clock.now,
        every: (callback, milliseconds) => { assert.equal(milliseconds, 2_000); clock.tick = callback; return () => { clock.tick = undefined; }; } });
    answer(await asked.promise, clock);
    assert.equal(await status, 1);
    assert.equal(clock.tick, undefined, "The progress timer was left running");
    return stderr.trim();
  };
  const timedOut = "GitHub access timed out. Try again.";
  const progress = "Reading GitHub access (2s)";
  assert.equal(await run((_reply, clock) => { clock.now += limit; clock.deadline.abort(); }), timedOut);
  assert.equal(await run((reply, clock) => { clock.now += limit; reply({ kind: "unavailable" }); }), timedOut);
  assert.equal(await run(reply => reply({ kind: "unavailable" })), "GitHub token unavailable.");
  assert.equal(await run((_reply, clock) => { clock.now += 2_000; clock.tick?.(); clock.now += limit - 2_000; clock.deadline.abort(); }), progress + "\n" + timedOut);
  assert.equal(await run((reply, clock) => { clock.now += limit; reply({ kind: "missing", browserOrigin: "https://cairn-host" }); }),
    "No GitHub token for first. Add it at https://cairn-host/settings#github-access.");
}));

// The watching is the same on every system, and each gh run on Windows starts PowerShell several times.
void test("a lane's gh reports the pull request it created, and keeps its output and exit code", { skip: process.platform === "win32" }, async context => {
  const root = await makePrivateFixtureDirectory("cai-gh-report-", profileScratchParent());
  const secret = "machine-fixture-secret";
  const credentialPath = join(root, "key.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_".repeat(5);
  const socketPath = resolveSpawnRelaySocketPath(root);
  const relay = await startSpawnRelayListener({ socketPath, key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: () => Promise.resolve({ kind: "available", token }),
  });
  // The stand-in for gh is node, which runs the file named like gh's first argument.
  const address = `https://${GITHUB_HOST}/First/Repo/pull/7`;
  await writeFile(join(root, "pr"), `console.log("${address}"); process.exitCode = Number(process.argv.includes("--fail"));\n`);
  const folder = process.cwd();
  process.chdir(root);
  context.after(async () => { process.chdir(folder); await relay.close(); await rm(root, { recursive: true, force: true }); });
  const reported: unknown[] = [];
  const run = async (args: string[]) => {
    let stdout = "";
    const output = { stdout: new PassThrough().on("data", (chunk: Buffer) => { stdout += chunk.toString(); }), stderr: new PassThrough() };
    const status = await runGitHubCli(args, { executable: process.execPath, stateRoot: root, credentialPath, socketPath },
      { CAIRN_GITHUB_REPO: "first/repo" }, output, undefined, opened => { reported.push(opened); return Promise.resolve(); });
    return [status, stdout.trim()];
  };
  assert.deepEqual(await run(["pr", "create"]), [0, address]);
  assert.deepEqual(await run(["pr", "new"]), [0, address]);
  assert.deepEqual(await run(["pr", "view"]), [0, address]);
  assert.deepEqual(await run(["pr", "create", "--fail"]), [1, address]);
  assert.deepEqual(reported, [{ repository: "First/Repo", number: 7 }, { repository: "First/Repo", number: 7 }]);
});

type StepClock = { now: number; deadline: AbortController; tick: (() => void) | undefined };

void test("lane gh accepts merge API arguments and refuses an expired decision after token lookup", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-gh-merge-", profileScratchParent());
  const credentialPath = join(root, "key.json");
  const secret = "machine-fixture-secret";
  const socketPath = resolveSpawnRelaySocketPath(root);
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_".repeat(5);
  let now = 1n;
  let expire = false;
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  await writeFile(join(root, "api"), 'if (process.argv.includes("--hold")) { console.log("ready"); process.stdin.resume(); setInterval(() => {}, 1000); } else console.log(JSON.stringify([process.argv.slice(2), process.env.GH_PROMPT_DISABLED]));\n');
  const relay = await startSpawnRelayListener({ socketPath, key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: () => {
      if (expire) now = 30_000_000_000n;
      return Promise.resolve({ kind: "available", token });
    },
  });
  const directory = process.cwd();
  process.chdir(root);
  context.after(async () => { process.chdir(directory); await relay.close(); await rm(root, { recursive: true, force: true }); });
  const run = async (args: string[], deadline?: string, signalOnReady = false) => {
    let stdout = "";
    const output = { stdout: new PassThrough().on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (signalOnReady && stdout === "ready\n") process.emit("SIGTERM", "SIGTERM");
    }), stderr: new PassThrough() };
    const code = await runGitHubCli(args, { executable: process.execPath, stateRoot: root, credentialPath, socketPath },
      { CAIRN_GITHUB_REPO: "first/repo", GH_PROMPT_DISABLED: "1", [GITHUB_MERGE_DEADLINE_ENV]: deadline }, output,
      { signal: () => context.signal, now: () => 0, monotonicNow: () => now, every: () => () => undefined });
    return { code, stdout };
  };
  const get = ["--include", "--method", "GET", "/repos/first/repo/pulls/7"];
  const put = ["--include", "--method", "PUT", "/repos/first/repo/pulls/7/merge", "-f", "sha=" + "a".repeat(40), "-f", "merge_method=squash"];
  assert.deepEqual(await run(["api", ...get]), { code: 0, stdout: JSON.stringify([get, "1"]) + "\n" });
  assert.deepEqual(await run(["api", ...put], "30000000000"), { code: 0, stdout: JSON.stringify([put, "1"]) + "\n" });
  assert.equal((await run(["api", ...put, "--hold"], "10000001")).code, GITHUB_MERGE_TIMEOUT_EXIT);
  assert.deepEqual(await run(["api", ...put, "--hold"], "30000000000", true), { code: GITHUB_MERGE_TIMEOUT_EXIT, stdout: "ready\n" });
  expire = true;
  assert.deepEqual(await run(["api", ...put], "30000000000"), { code: GITHUB_MERGE_EXPIRED_EXIT, stdout: "" });
});

async function proveOldLauncherAfterUpgrade(root: string, oldLauncher: string, credential: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const socketPath = resolveSpawnRelaySocketPath(root);
  const secret = "fixture-machine-credential";
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_".repeat(5);
  await writeFile(credential, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credential, "file", true);
  const entry = new URL("../src/github-lane-entry.ts", import.meta.url);
  await writeFile(join(root, "pr"), "console.log(process.env.GH_REPO, Boolean(process.env.GH_TOKEN));\n");
  await writeWindowsLauncherManifest(oldLauncher, [process.execPath, fileURLToPath(entry), process.execPath, root, credential, socketPath,
    process.execPath, env.SystemRoot!]);
  const lookups: string[] = [];
  const relay = await startSpawnRelayListener({ socketPath, key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: owner => { lookups.push(owner); return Promise.resolve({ kind: "available", token }); },
  });
  try {
    const result = await systemGitRunner({ ...env, CAIRN_GITHUB_REPO: "first/repo" }, oldLauncher)(root, ["pr", "view"], signal);
    assert.ok(result.ok);
    assert.equal(result.stdout.toString().trim(), "first/repo true");
    assert.deepEqual(lookups, ["first"]);
  } finally { await relay.close(); }
}

void test("gh takes its repository from the command's own target, the address before the flag", () => {
  const address = (path: string) => `https://${GITHUB_HOST}/${path}`;
  const cases: readonly (readonly [string, readonly string[], readonly string[]])[] = [
    ["pr", ["view", "-R", "a/one"], ["a/one"]],
    ["pr", ["view", "--repo=a/one"], ["a/one"]],
    ["pr", ["list", `-R=${GITHUB_HOST}/a/one`], ["a/one"]],
    ["run", ["view", "12", "--repo", address("a/one.git")], ["a/one"]],
    ["pr", ["merge", "-s", address("a/one/pull/3"), "-R", "a/two"], ["a/one", "a/two"]],
    ["issue", ["view", address("a/one/issues/3")], ["a/one"]],
    ["pr", ["create", "--body", address("x/y/pull/1"), "--title", address("x/y/pull/2")], []],
    ["pr", ["view", "-c", address("a/one/pull/3")], ["a/one"]],
    ["pr", ["view", "12", "-c", "-R", "a/one"], ["a/one"]],
    ["issue", ["close", "5", "--duplicate-of", address("x/y/issues/1")], []],
    ["repo", ["clone", "--upstream-remote-name", "parent", "a/one"], ["a/one"]],
    ["issue", ["develop", "5", "--branch-repo", "a/one"], []],
    ["issue", ["develop", "5", "--branch-repo", "x/y", "-R", "a/one"], ["a/one"]],
    ["pr", ["close", "42", "-cReview/approved"], []],
    ["pr", ["merge", "3", "-dR", "a/one"], ["a/one"]],
    ["pr", ["-R", "a/one", "view", "-c", address("a/two/pull/1")], ["a/two", "a/one"]],
    ["run", ["ls", "-a", "-R", "a/one"], ["a/one"]],
    ["workflow", ["run", "ci.yml", "--json", "-R", "a/one"], ["a/one"]],
    ["api", ["-iX", "POST", "repos/a/one/pulls"], ["a/one"]],
    ["pr", ["create", "--body", "-R x/y"], []],
    ["pr", ["view", "--", address("a/one/pull/1"), "-R", "x/y"], ["a/one"]],
    ["run", ["view", address("a/one/actions/runs/1")], []],
    ["repo", ["view", "a/one"], ["a/one"]],
    ["repo", ["clone", address("a/one"), "folder"], ["a/one"]],
    ["repo", ["create", "a/one"], []],
    ["api", ["repos/a/one/pulls"], ["a/one"]],
    ["api", ["-X", "POST", `https://api.${GITHUB_HOST}/repos/a/one/pulls`, "-f", "body=repos/x/y"], ["a/one"]],
    ["api", ["repos/{owner}/{repo}/pulls"], []],
    ["api", ["user", "-f", "path=repos/x/y"], []],
  ];
  for (const [command, parameters, expected] of cases) {
    assert.deepEqual(commandRepositories(command, parameters).targets, expected, [command, ...parameters].join(" "));
  }
});

void test("gh accepts the GitHub host as --hostname in both forms", async () => {
  const messages: string[] = [];
  for (const flags of [["--hostname", GITHUB_HOST], [`--hostname=${GITHUB_HOST}`], ["--hostname", `other-${GITHUB_HOST}`]]) {
    const output = { stdout: new PassThrough(), stderr: new PassThrough() };
    // A relative executable ends the run right after the argument check.
    await runGitHubCli(["api", "user", ...flags], { executable: "gh", stateRoot: "", credentialPath: "", socketPath: "" },
      { CAIRN_GITHUB_REPO: "first/repo" }, output);
    messages.push(String(output.stderr.read()).trim());
  }
  assert.deepEqual(messages, ["GitHub CLI unavailable.", "GitHub CLI unavailable.", `Cairn lanes reach ${GITHUB_HOST} only.`]);
});

void test("the lane setup proof needs both gh and git to be Cairn's own", { skip: process.platform === "win32" }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "cai-gh-proof-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const proves = async () => (await systemGitRunner({ PATH: directory + ":/usr/bin:/bin" }, "/bin/sh")(
    directory, ["-c", githubLaneProof(directory)], context.signal)).ok;
  const add = async (name: string) => await writeFile(join(directory, name), "#!/bin/sh\n", { mode: 0o700 });
  const outcomes: boolean[] = [];
  await add("gh");
  outcomes.push(await proves());
  await add("git");
  outcomes.push(await proves());
  await rm(join(directory, "gh"));
  outcomes.push(await proves());
  assert.deepEqual(outcomes, [false, true, false]);
});

void test("Windows shell setup removes Cairn's commands when a pane goes back to the machine's login", {
  skip: process.platform !== "win32",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await mkdtemp(join(process.cwd(), "cai-gh-return-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "launcher");
  await mkdir(directory);
  await Promise.all(["gh.exe", "git.exe"].map(tool => copyFile(process.execPath, join(directory, tool))));
  const env: NodeJS.ProcessEnv = { ...await isolatedGitCredentials(root), PATHEXT: process.env.PATHEXT };
  // A leading separator and a "!" are what the cmd rewrite of PATH can lose.
  const kept = join(root, "kept!folder");
  const print = `const parts = process.env.Path.split(';'); console.log([parts.filter(part => part === process.argv[1]).length, `
    + `parts.includes(process.argv[2]), parts[0] === '', process.env.CAIRN_GITHUB_REPO ?? 'unset', `
    + `process.env.CAIRN_TEST_GIT_DIRECTORY ?? 'unset'].join(' '))`;
  const outcomes = await Promise.all((["ps", "cmd"] as const).map(async shell => {
    const cmd = shell === "cmd";
    const args = `"${directory}" "${kept}"`;
    const child = cmd ? `@"${process.execPath}" -e "${print}" ${args}`
      : `& ${quote(process.execPath)} -e ${quote(print)} ${quote(directory)} ${quote(kept)}`;
    const lines = cmd ? ["@echo off", `@set "PATH=;${kept};%PATH%"`]
      : ["$ErrorActionPreference = 'Stop'", `$env:Path = ${quote(`;${kept};`)} + $env:Path`];
    for (const [index, repo] of ["", "", undefined].entries()) {
      const setup = join(directory, `${shell}-${index}`);
      await mkdir(setup);
      const text = await prepareWindowsGitHubShell(directory, join(setup, "ready"), shell, repo, false);
      lines.push(cmd ? `call ${text} || exit /b 1` : text, child);
    }
    const driver = cmd ? "driver.cmd" : "driver.ps1";
    await writeFile(join(root, driver), [...lines, ""].join("\r\n"));
    const executable = cmd ? "cmd.exe" : "WindowsPowerShell/v1.0/powershell.exe";
    const shellArgs = cmd ? ["/d", "/c", driver] : ["-NoProfile", "-File", driver];
    const result = await systemGitRunner(env, join(env.SystemRoot!, "System32", executable))(root, shellArgs, context.signal);
    assert.ok(result.ok, result.ok ? undefined : result.detail);
    return result.stdout.toString().trim().split(/\r?\n/u).filter(line => line !== "GitHub lane setup skipped");
  }));
  // Two starts leave two copies, and the return takes both, keeping the empty first entry.
  assert.deepEqual(outcomes.map(([first, second, back]) => [first?.split(" ")[0], second?.split(" ")[0], back]),
    Array.from({ length: 2 }, () => ["1", "2", "0 true true unset unset"]));
});

void test("gh uses only the connector executable and its own environment for allowed commands", async context => {
  const windows = process.platform === "win32";
  const { signal } = context;
  const root = await makePrivateFixtureDirectory("cai-gh-", profileScratchParent());
  context.after(() => rm(root, { recursive: true, force: true }));
  const env = await isolatedGitCredentials(root);
  const secret = "machine-fixture-secret";
  const credentialPath = join(root, "key.json");
  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_value_".repeat(3);
  const trusted = join(root, "trusted"), lane = join(root, "lane"), launches = join(root, "launches");
  let requests = 0;
  const foreign = createServer(({ headers }, reply) => { requests++; reply.writeHead(headers.authorization === `Bearer ${token}` ? 200 : 401).end(); });
  await once(foreign.listen(0, "127.0.0.1"), "listening");
  const address = foreign.address();
  assert.ok(address && typeof address !== "string");
  const tenant = `tenant-${address.port}.invalid`, linkUrl = `https://links-${address.port}.invalid`;
  const overrides = ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "COR_ENABLE_PROFILING", "SSH_ASKPASS", "GIT_ASKPASS", "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "HTTPS_PROXY", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  await Promise.all([trusted, lane].map(path => mkdir(path)));
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  const { tool, carriedCache } = await writeFakeGh({ windows, root, trusted, lane, launches, overrides, tenant, linkUrl, port: address.port,
    moduleCache: env.PSModuleAnalysisCachePath });
  const shell = join(root, "login-shell");
  if (!windows) await writeFixtureLoginShell(shell, 'export PATH="$HOME/trusted:$PATH"');
  const system = windows ? { SystemRoot: env.SystemRoot } : { HOME: root, SHELL: shell };
  const directory = (await installGitHubLaneCommands(root, credentialPath, {
    ...system, PATH: [join(root, "lane-bin"), ...(windows ? [trusted, env.PATH ?? ""] : [])].join(delimiter),
  }, true))!;
  if (!windows) assert.equal(await readFile(join(directory, "claude-env"), "utf8"), githubLaneSetup(directory) + "\n");
  await writeGitRelayConfig(join(root, "lane-bin"), 51927);
  const git = systemGitRunner(env);
  await initLaneCheckout(root, git, signal);
  const lookups: string[] = [];
  const relay = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(root), key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: owner => {
      lookups.push(owner);
      return Promise.resolve(owner === "tokenless" ? { kind: "missing" } : { kind: "available", token });
    },
  });
  try {
    const laneEnv = { ...env, LD_PRELOAD: "", DYLD_INSERT_LIBRARIES: "", GIT_ASKPASS: "/bin/false", HTTPS_PROXY: "http://127.0.0.1:1",
      CAIRN_GITHUB_REPO: "first/repo", PATH: [lane, directory, env.PATH].join(delimiter), NODE_OPTIONS: "--no-warnings",
      GH_HOST: tenant, COR_ENABLE_PROFILING: "0", SSH_ASKPASS: "fixture", GH_ENTERPRISE_TOKEN: "fixture", GITHUB_ENTERPRISE_TOKEN: "fixture",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "fixture" };
    const run = systemGitRunner(laneEnv, join(directory, tool));
    const runFromOrigin = async (origin: string) => {
      assert.ok((await git(root, ["config", "--local", ["remote", "origin", "url"].join("."), origin], signal)).ok);
      const launchEnvironment = await configureGitHubWorktree(root, directory, signal, env);
      assert.equal(launchEnvironment.CAIRN_TEST_GIT_DIRECTORY !== undefined, windows);
      return systemGitRunner({ ...laneEnv, ...launchEnvironment }, join(directory, tool))(root, ["pr", "view"], signal);
    };
    const allowed = await checkLaneOrigins(runFromOrigin, async (...args) => {
      assert.ok((await git(root, ["config", "--local", ...args], signal)).ok);
    }, lookups);
    const quiet = await systemGitRunner({ ...laneEnv, PATH: trusted + delimiter + env.PATH }, join(directory, tool))(
      root, ["pr", "view", `-R${GITHUB_HOST.toUpperCase()}/first/repo`, `https://${GITHUB_HOST}/first/repo/pull/1`], signal);
    const api = await run(root, ["api", `https://api.${GITHUB_HOST}/user`], signal);
    const apiOutput = api.ok ? api.stdout.toString() : "";
    assert.equal(apiOutput.includes(token) || apiOutput.includes(Buffer.from("x-access-token:" + token).toString("base64")), false,
      "GitHub CLI output exposed a fixture credential");
    const body = "see " + linkUrl + "\\" + "\n";
    const prose = await run(root, ["pr", "create", "--body", body], signal);
    const link = await run(root, ["issue", "comment", "1", "--body", linkUrl], signal);
    await requireEmptyModuleCacheAbsent(laneEnv, join(directory, tool), root, signal);
    const refused = await run(root, ["extension", "list"], signal);
    const destinations = [
      ["api", "user", "--hostname", tenant], ["api", "user", `--hostname=${tenant}`],
      ["pr", "view", "-R", `${tenant}/first/repo`], ["pr", "view", `--repo=https://${tenant}/first/repo`],
      ["pr", "create", "--title", "--", `-dR${tenant}/first/repo`],
      ["api", `https://${tenant}/user`], ["api", `//${tenant}/user`],
      ["issue", "view", `https://${tenant}/first/repo/issues/1`], ["repo", "clone", `${tenant}/first/repo`],
      ["run", "view", `https://${tenant}/first/repo`], ["repo", "create", "sample", `--template=https://${tenant}/first/repo`],
      ["api", `https://api.${GITHUB_HOST}:443/user`], ["pr", "view", `https://@${GITHUB_HOST}/first/repo/pull/1`],
      ["pr", "view", `https://api.${GITHUB_HOST}/repos/first/repo/pulls/1`],
      ["api", "user", `--hostname=${GITHUB_HOST}.`],
    ];
    // One refusal crosses the real launcher; the rest are the same argument check, so they run in this process.
    const launched = ["api", `https://${tenant}/user`];
    const launchedResult = await run(root, launched, signal);
    assert.ok(!launchedResult.ok && launchedResult.detail.includes(`Cairn lanes reach ${GITHUB_HOST} only.`),
      launchedResult.ok ? "destination returned success" : launchedResult.detail);
    await requireRefusedInProcess(destinations.filter(args => args.join(" ") !== launched.join(" ")),
      { executable: process.execPath, stateRoot: root, credentialPath, socketPath: resolveSpawnRelaySocketPath(root) });
    const repoRefusals = await Promise.all([undefined, "bad/repo/extra"].map(repo =>
      systemGitRunner({ ...laneEnv, CAIRN_GITHUB_REPO: repo }, join(directory, tool))(root, ["pr", "view"], signal)));
    // With none recorded, gh reads the checkout, whose origin here is not a GitHub address.
    assert.deepEqual(repoRefusals.map(result => !result.ok && result.detail.trim().split("\n").at(-1)!.replace(/^: /u, "")), [
      "Use an HTTPS GitHub or GitHub relay origin.",
      'Use an HTTPS GitHub or GitHub relay origin. CAIRN_GITHUB_REPO is "bad/repo/extra".',
    ]);
    const started = (await readFile(launches, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length - 6;
    assert.deepEqual({ started, requests }, { started: 0, requests: 0 });
    await requireUnrecordedRepository({ launcher: join(directory, tool), checkout: root, environment: laneEnv, git, lookups, launches, signal, context });
    if (!windows) await writeFixtureLoginShell(shell);
    const diagnostics: string[] = [];
    await installGitHubLaneCommands(root, credentialPath, { ...system, PATH: directory }, true, message => diagnostics.push(message));
    const missing = await run(root, ["pr", "view"], signal);
    const disabled = windows ? "false.exe" : "/usr/bin/false";
    const expected = [GITHUB_HOST, "first/repo", true, [], true, true, "1", "1", "cat", "cat", ...Array<string>(3).fill(disabled), carriedCache];
    requireOk(allowed, "the first lane gh call failed");
    assert.deepEqual([allowed, quiet, api, prose, link].map(result => result.ok && result.stdout.toString().trim()), [
      expected, expected, expected, [...expected, body], [...expected, "--body=" + linkUrl],
    ].map((value, index) => JSON.stringify(value) + (index === 2 ? "\n[redacted] [redacted]" : "")));
    assert.deepEqual(lookups, Array<string>(6).fill("first"));
    assert.ok(!refused.ok && refused.detail.includes("GitHub CLI command unavailable."));
    const missingMessage = "GitHub CLI not found on this machine";
    // This PATH has neither command; macOS falls back to /usr/bin/git.
    assert.deepEqual(diagnostics, windows ? [missingMessage, "Git not found on this machine"] : [missingMessage]);
    assert.ok(!missing.ok && missing.detail.includes(windows ? "GitHub CLI unavailable." : missingMessage));
    assert.equal(await readFile(launches, "utf8"), "pr\npr\napi\npr\nissue\npr\n");
  } finally {
    await relay.close();
    await new Promise<void>(resolve => foreign.close(() => resolve()));
  }
});

async function initLaneCheckout(root: string, git: ReturnType<typeof systemGitRunner>, signal: AbortSignal): Promise<void> {
  assert.ok((await git(root, ["init", "--quiet"], signal)).ok);
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.longpaths", "true"]] as const) {
    assert.ok((await git(root, ["config", "--local", key, value], signal)).ok);
  }
}

/** A lane with no repository takes the command's target, then the checkout gh runs in. Leaves lookups and launches as they were. */
async function requireUnrecordedRepository({ launcher, checkout, environment, git, lookups, launches, signal, context }: {
  launcher: string; checkout: string; environment: NodeJS.ProcessEnv; git: ReturnType<typeof systemGitRunner>;
  lookups: string[]; launches: string; signal: AbortSignal; context: { after(callback: () => Promise<void>): void };
}): Promise<void> {
  const outside = await mkdtemp(join(tmpdir(), "cai-gh-outside-"));
  context.after(() => rm(outside, { recursive: true, force: true }));
  // The Windows fake gh is node.exe, which runs the file named after the gh command in the current folder.
  if (process.platform === "win32") await copyFile(join(checkout, "pr"), join(outside, "pr"));
  const launched = await readFile(launches, "utf8");
  const known = lookups.length;
  const gh = async (cwd: string, args: string[], origin?: string) => {
    if (origin !== undefined) assert.ok((await git(checkout, ["config", "--local", ["remote", "origin", "url"].join("."), origin], signal)).ok);
    const result = await systemGitRunner({ ...environment, CAIRN_GITHUB_REPO: "" }, launcher)(cwd, args, signal);
    const answer = result.ok
      ? String((JSON.parse(result.stdout.toString().trim().split(/\r?\n/u)[0]!) as unknown[])[1])
      : result.detail.trim().split("\n").at(-1)!.replace(/^: /u, "");
    return [answer, ...lookups.splice(known)];
  };
  const hosted = `https://${GITHUB_HOST}/third/repo.git`;
  assert.deepEqual({
    nothing: await gh(outside, ["pr", "view"]),
    flag: await gh(outside, ["pr", "view", "-R", "named/repo"]),
    branchRepository: await gh(checkout, ["issue", "develop", "5", "--branch-repo", "first/fork"], `http://127.0.0.1:${51927}/cairn-github/first/repo.git`),
    otherBranchOwner: await gh(checkout, ["issue", "develop", "5", "--branch-repo", "other/fork"]),
    relayCheckout: await gh(checkout, ["pr", "view"], `http://127.0.0.1:${51927}/cairn-github/first/repo.git`),
    hostedCheckout: await gh(checkout, ["pr", "view"], hosted),
    sshCheckout: await gh(checkout, ["pr", "view"], `git@${GITHUB_HOST}:third/repo.git`),
    twoOwners: await gh(outside, ["pr", "view", `https://${GITHUB_HOST}/one/repo/pull/1`, "-R", "two/repo"]),
    noToken: await gh(outside, ["pr", "view", "-R", "tokenless/repo"]),
    authStatus: await gh(outside, ["auth", "status"]),
  }, {
    nothing: ["No GitHub repository here. Run gh in a checkout, set CAIRN_GITHUB_REPO to <owner>/<name>, "
      + "or add -R <owner>/<name> where the command takes it."],
    // gh gets no repository for a target that it reads from the command itself.
    flag: ["null", "named"],
    branchRepository: ["first/repo", "first"],
    otherBranchOwner: ["This command names two GitHub owners. Name one."],
    relayCheckout: ["first/repo", "first"],
    hostedCheckout: ["third/repo", "third"],
    sshCheckout: ["Use an HTTPS GitHub or GitHub relay origin."],
    twoOwners: ["This command names two GitHub owners. Name one."],
    noToken: ["No GitHub token for tokenless. Add it in Settings. To read a public repository, set CAIRN_GITHUB_REPO to one of your own.", "tokenless"],
    authStatus: ["Check GitHub access with: gh repo view <owner>/<name>"],
  });
  await writeFile(launches, launched);
}

/** A lane gh call whose module cache path is empty passes none to gh (CAI-6381); unset takes the same branch. */
async function requireEmptyModuleCacheAbsent(laneEnv: NodeJS.ProcessEnv, launcher: string, root: string, signal: AbortSignal): Promise<void> {
  const result = await systemGitRunner({ ...laneEnv, PSModuleAnalysisCachePath: "" }, launcher)(root, ["pr", "view", "2"], signal);
  requireOk(result, "a lane gh call with an empty module cache path failed");
  const printed = JSON.parse(result.stdout.toString().trim().split(/\r?\n/u)[0] ?? "[]") as unknown[];
  assert.equal(printed[13], "absent", "empty");
}

async function requireRefusedInProcess(destinations: readonly string[][], options: Parameters<typeof runGitHubCli>[1]): Promise<void> {
  assert.equal(destinations.length, 14);
  let children = 0;
  const started = createHook({ init: (_id, type) => { if (type === "PROCESSWRAP") children++; } }).enable();
  try {
    for (const args of destinations) {
      const output = { stdout: new PassThrough(), stderr: new PassThrough() };
      const status = await runGitHubCli(args, options, { CAIRN_GITHUB_REPO: "first/repo" }, output);
      assert.deepEqual({ status, stdout: String(output.stdout.read() ?? ""), stderr: String(output.stderr.read() ?? ""), children },
        { status: 1, stdout: "", stderr: `Cairn lanes reach ${GITHUB_HOST} only.\n`, children: 0 }, args.join(" "));
    }
  } finally { started.disable(); }
}

type GitResult = Awaited<ReturnType<ReturnType<typeof systemGitRunner>>>;

function requireOk(result: GitResult, label: string): asserts result is Extract<GitResult, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: ${result.detail}`);
}

async function checkLaneOrigins(runFromOrigin: (origin: string) => ReturnType<ReturnType<typeof systemGitRunner>>,
  configure: (...args: string[]) => Promise<void>, lookups: readonly string[]) {
  const relayOrigin = "http://127.0.0.1:51927/cairn-github/";
  const originUrl = relayOrigin + "first/repo.git";
  await configure(["remote", "origin", "pushurl"].join("."), relayOrigin + "other/repo.git");
  try {
    await assert.rejects(runFromOrigin(originUrl), { message: "Remove the conflicting GitHub URL rewrite." });
  } finally {
    await configure("--unset", ["remote", "origin", "pushurl"].join("."));
  }
  const allowed = await runFromOrigin(originUrl);
  const lookupsBefore = lookups.length;
  const refusedOrigins: string[] = [];
  for (const origin of [relayOrigin + "first/..", relayOrigin + "ssh-refused/repo.git", `https://${["example", "invalid"].join(".")}/first/repo.git`]) {
    const result = await runFromOrigin(origin);
    refusedOrigins.push(result.ok ? "unexpected success" : result.detail.trim().split("\n").at(-1)!.replace(/^: /u, ""));
  }
  assert.deepEqual({ refusedOrigins, credentialLookups: lookups.slice(lookupsBefore) },
    { refusedOrigins: Array<string>(3).fill("Use an HTTPS GitHub or GitHub relay origin."), credentialLookups: [] });
  return allowed;
}

async function writeFakeGh(input: {
  windows: boolean; root: string; trusted: string; lane: string; launches: string;
  overrides: string[]; tenant: string; linkUrl: string; port: number; moduleCache: string | undefined;
}): Promise<{ tool: string; carriedCache: string }> {
  const { windows, root, trusted, lane, launches, overrides, tenant, linkUrl, port, moduleCache } = input;
  // gh's Windows environment carries an inherited module cache path (CAI-6381); the POSIX one never does.
  const carriedCache = windows && moduleCache !== undefined && moduleCache !== "" ? moduleCache : "absent";
  const fake = [
    `const env = process.env;`,
    ...(windows ? [`if (process.execPath.toLowerCase() !== ${JSON.stringify(join(trusted, "gh.exe").toLowerCase())}) process.exit(3);`] : []),
    `const argv = process.argv.slice(${windows ? "2" : "3"});`,
    `const leaked = ${JSON.stringify(overrides)}.filter(key => Object.hasOwn(env, key));`,
    `const fs = require('node:fs');`,
    `const command = ${windows ? "require('node:path').basename(process.argv[1])" : "process.argv[2]"};`,
    `fs.appendFileSync(${JSON.stringify(launches)}, command + '\\n');`,
    `if (argv.some(argument => argument.includes(${JSON.stringify(tenant)}))) {`,
    `  fetch('http://127.0.0.1:${port}/', {headers: {authorization: 'Bearer ' + env.GH_TOKEN}})`,
    `    .then(response => { process.exitCode = response.ok ? 0 : 1; }, () => { process.exitCode = 1; });`,
    `  return;`,
    `}`,
    `const token = ${JSON.stringify(GITHUB_FINE_GRAINED_TOKEN_PREFIX)} + "fixture_value_".repeat(3);`,
    `console.log(JSON.stringify([env.GH_HOST, env.GH_REPO, env.GH_TOKEN === token, leaked,`,
    `  env.GH_CONFIG_DIR !== env.HOME && fs.readdirSync(env.GH_CONFIG_DIR).length === 0,`,
    `  ${windows
      ? "env.PATH === require('node:path').join(env.HOME, 'bin') && env.USERPROFILE === env.HOME && env.APPDATA === env.HOME"
      : "env.PATH.endsWith(':/usr/bin:/bin') && env.PATH.split(':').length === 3"},`,
    `  env.GH_PROMPT_DISABLED, env.GH_NO_UPDATE_NOTIFIER, env.GH_PAGER, env.PAGER, env.GH_BROWSER, env.GH_EDITOR, env.GIT_EDITOR,`,
    `  Object.hasOwn(env, 'PSModuleAnalysisCachePath') ? env.PSModuleAnalysisCachePath : 'absent',`,
    `  ...argv.filter(argument => argument.includes(${JSON.stringify(linkUrl)}))]));`,
    `if (command === "api") console.log(env.GH_TOKEN, Buffer.from("x-access-token:" + env.GH_TOKEN).toString("base64"));`,
    ...(windows ? [
      `if (command === "pr" && argv.length === 1) import(${JSON.stringify(new URL("../src/corpus/publication-collector.ts", import.meta.url).href)}).then(async ({ systemGitRunner }) => {`,
      `  const git = await systemGitRunner(env)(process.cwd(), ["--version"], AbortSignal.timeout(15_000));`,
      `  if (!git.ok) { console.error("native gh Git subprocess failed"); process.exitCode = 1; }`,
      `});`,
    ] : []),
  ].join("\n");
  const tool = windows ? "gh.exe" : "gh";
  if (windows) {
    await copyFile(process.execPath, join(trusted, tool));
    await copyFile(process.execPath, join(lane, tool));
    for (const command of ["pr", "issue", "api"]) await writeFile(join(root, command), fake);
  } else {
    await writeFile(join(lane, tool), '#!/bin/sh\nprintf "lane gh (token=%s)\n" "${GH_TOKEN:+present}"\n', { mode: 0o700 });
    await writeFile(join(trusted, tool), `#!${process.execPath}\n` + fake, { mode: 0o700 });
  }
  return { tool, carriedCache };
}

void test("a lane's gh reports the host link is down when the token deadline expires offline", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const root = await makePrivateFixtureDirectory("cai-gh-link-down-", profileScratchParent());
  const secret = "machine-fixture-secret";
  const credentialPath = join(root, "key.json");
  const socketPath = resolveSpawnRelaySocketPath(root);
  const asked = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const clock: StepClock = { now: 0, deadline: new AbortController(), tick: undefined };
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret }), { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  const relay = await startSpawnRelayListener({ socketPath, key: deriveLaneStartKey(secret), privateWindowsPipe: {},
    deadlineSignal: milliseconds => milliseconds === 10_000 ? deadline.signal : context.signal,
    relay: () => Promise.reject(new Error("Unexpected spawn")),
    readGitHubToken: (_owner, signal, reportLinkDown) => {
      reportLinkDown?.(true);
      const pending = new Promise<GitHubTokenResult>(resolve => signal.addEventListener("abort",
        () => resolve({ kind: "unavailable" }), { once: true }));
      asked.resolve();
      return pending;
    },
  });
  context.after(async () => { await relay.close(); await rm(root, { recursive: true, force: true }); });
  let stderr = "";
  const status = runGitHubCli(["pr", "view"], { executable: process.execPath, stateRoot: root, credentialPath, socketPath },
    { CAIRN_GITHUB_REPO: "first/repo" },
    { stdout: new PassThrough(), stderr: new PassThrough().on("data", (chunk: Buffer) => { stderr += chunk.toString(); }) },
    { signal: () => clock.deadline.signal, now: () => clock.now, every: () => () => undefined });
  await asked.promise;
  clock.now += 10_000;
  deadline.abort();
  assert.equal(await status, 1);
  assert.equal(stderr.trim(), "This computer's link to the host is down. Try again.");
});
