import { fixtureAgentResolution } from "../../../test-support/agent-cli.mts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, test } from "node:test";

import type { HarnessReading, HarnessVersion } from "@cairn/contract/fleet";

import { classifyHarness, parseConnectorFrame } from "@cairn/contract/fleet";

import { FleetConnector } from "../src/index.ts";
import { GIT_DEADLINE_MS, GIT_KILL_GRACE_MS, createRunGit, readCheckout, systemRunGit } from "../src/harness-git.ts";
import { parseClaudeRoute, parseCodexRoute } from "../src/harness-routing.ts";
import {
  HARNESS_FILE_REFRESH_MS,
  HARNESS_VERSION_REFRESH_MS,
  HarnessProbe,
  PANE_READING_MAX_AGE_MS,
  harnessHomes,
  routeSourcesFrom,
  startHarnessReport,
  type RouteSource,
} from "../src/harness-versions.ts";
import { readAgentVersion } from "../src/launch-models.ts";
import type { PaneHarness } from "../src/pane-harness.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts";

const scratchRoots: string[] = [];
afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "cairn-harness-"));
  scratchRoots.push(root);
  return root;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=lane", "-c", "user.email=lane@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: directory, encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function checkout(directory: string): string {
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "--quiet");
  writeFileSync(join(directory, "AGENTS.md"), "rules\n");
  git(directory, "add", "AGENTS.md");
  git(directory, "commit", "--quiet", "-m", "first");
  return git(directory, "rev-parse", "HEAD");
}

type FakeRun = NonNullable<Parameters<typeof readAgentVersion>[1]>["run"];

function versionOf(run: FakeRun): Promise<HarnessReading<HarnessVersion>> {
  return readAgentVersion("claude", { platform: "darwin", resolveCli: fixtureAgentResolution, ...(run === undefined ? {} : { run }) });
}

void test("an unreadable Claude Code version reports unknown, never a version", async () => {
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "exited", code: 1, stdout: "2.1.296 (Claude Code)" }))), { status: "unknown", reason: "command-failed" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "exited", code: 0, stdout: "TeamClaude: no healthy account" }))), { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "expired" }))), { status: "unknown", reason: "timed-out" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "overflow" }))), { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "spawn-error", code: "ENOENT", message: "spawn claude ENOENT" }))), { status: "unknown", reason: "not-installed" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "spawn-error", code: "EACCES", message: "spawn claude EACCES" }))), { status: "unknown", reason: "command-failed" });
  assert.deepEqual(await versionOf(() => Promise.resolve(({ kind: "exited", code: 0, stdout: "2.1.296 (Claude Code)\n" }))), { status: "read", value: { version: "2.1.296" } });
});

void test("a checkout with local changes reports dirty, and a clean one does not", async () => {
  const directory = join(scratch(), "claude-home");
  const commit = checkout(directory);
  const options = { ownRoot: true, platform: process.platform };
  assert.deepEqual(await readCheckout(directory, systemRunGit, options), { status: "read", value: { commit, generation: 1, dirty: false } });
  writeFileSync(join(directory, "AGENTS.md"), "rules, edited\n");
  assert.deepEqual(await readCheckout(directory, systemRunGit, options), { status: "read", value: { commit, generation: 1, dirty: true } });
});

void test("a directory that is not its own checkout reads not a checkout", async () => {
  const root = scratch();
  const plain = join(root, "plain");
  mkdirSync(plain);
  const options = { ownRoot: true, platform: process.platform };
  assert.deepEqual(await readCheckout(plain, systemRunGit, options), { status: "unknown", reason: "not-a-checkout" });
  checkout(join(root, "home"));
  const nested = join(root, "home", ".claude");
  mkdirSync(nested);
  assert.deepEqual(await readCheckout(nested, systemRunGit, options), { status: "unknown", reason: "not-a-checkout" });
  assert.deepEqual(await readCheckout(join(root, "absent"), systemRunGit, options), { status: "unknown", reason: "not-installed" });
});

void test("a git that cannot run reads git missing, not clean", async () => {
  const directory = scratch();
  assert.deepEqual(await readCheckout(directory, () => Promise.resolve({ kind: "missing" }), { ownRoot: true, platform: "darwin" }), { status: "unknown", reason: "git-missing" });
});

type Interval = { callback: () => void; delayMs: number };

function probeIn(root: string, overrides: Partial<ConstructorParameters<typeof HarnessProbe>[0]> = {}) {
  const intervals: Interval[] = [];
  const probe = new HarnessProbe({
    moduleDirectory: root,
    releaseBuild: "unknown",
    claudeHome: join(root, ".claude"),
    codexHome: join(root, ".codex"),
    routeSources: () => ({ claude: { kind: "none" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } }),
    readVersion: () => Promise.resolve({ status: "read", value: { version: "1.0.0" } }),
    timer: {
      setInterval: (callback, delayMs) => { intervals.push({ callback, delayMs }); return intervals.length; },
      clearInterval: () => undefined,
    },
    onDiagnostic: () => undefined,
    ...overrides,
  });
  return { probe, intervals };
}

void test("missing config homes report not tracked", async () => {
  const { probe } = probeIn(scratch());
  assert.equal(probe.sample(), undefined);
  await probe.refresh();
  assert.deepEqual(probe.sample()?.codexConfig, { status: "unknown", reason: "not-tracked" });
  assert.deepEqual(probe.sample()?.claudeConfig, { status: "unknown", reason: "not-tracked" });
  assert.deepEqual(probe.sample()?.routing, { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "not-set" } } });
  assert.deepEqual(probe.sample()?.cairn, { status: "unknown", reason: "not-a-release" });
});

void test("an installed release is ordered by the commit count packed with it, only when the file names its build", async () => {
  const build = "a".repeat(40);
  const release = async (commit: string, stamp: object) => {
    const root = scratch();
    writeFileSync(join(root, "pnpm-workspace.yaml"), "");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    writeFileSync(join(root, "BUILD_CAPABILITIES.json"), JSON.stringify(stamp));
    const { probe } = probeIn(root, { releaseBuild: commit });
    await probe.refresh();
    return probe.sample();
  };
  const host = await release(build, { build, commitCount: 20 });
  const drift = async (stamp: object) => classifyHarness(host, await release("b".repeat(40), stamp)).cairn;
  assert.deepEqual(await drift({ build: "b".repeat(40), commitCount: 19 }), { state: "behind" });
  assert.deepEqual(await drift({ build: "b".repeat(40), commitCount: 21 }), { state: "ahead" });
  for (const stamp of [{ build: "c".repeat(40), commitCount: 19 }, { build: "b".repeat(40) }, { build: "b".repeat(40), commitCount: 0 }, { build: "b".repeat(40), commitCount: 1.5 }]) {
    assert.deepEqual(await drift(stamp), { state: "differs" }, JSON.stringify(stamp));
  }
  const root = scratch();
  const head = checkout(root);
  writeFileSync(join(root, "pnpm-workspace.yaml"), "");
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  writeFileSync(join(root, "BUILD_CAPABILITIES.json"), JSON.stringify({ build: head, commitCount: 99 }));
  const { probe } = probeIn(root, { releaseBuild: head });
  await probe.refresh();
  assert.deepEqual(probe.sample()?.cairn, { status: "read", value: { version: "1.0.0", build: head, generation: 1 } });
});

void test("plain config files are not tracked and a restored checkout is read on refresh", async () => {
  const root = scratch();
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "AGENTS.md"), "rules\n");
  const { probe } = probeIn(root);
  await probe.refresh();
  assert.deepEqual(probe.sample()?.claudeConfig, { status: "unknown", reason: "not-tracked" });
  assert.deepEqual(probe.sample()?.codexConfig, { status: "unknown", reason: "not-tracked" });
  const commit = checkout(join(root, ".codex"));
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.codexConfig, { status: "read", value: { commit, generation: 1, dirty: false } });
  rmSync(join(root, ".codex", ".git"), { recursive: true });
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.codexConfig, { status: "unknown", reason: "not-tracked" });
});

void test("a config directory inside an unrelated home checkout is not tracked", async () => {
  const root = scratch();
  checkout(root);
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "AGENTS.md"), "rules\n");
  const { probe } = probeIn(root);
  await probe.refresh();
  assert.deepEqual(probe.sample()?.claudeConfig, { status: "unknown", reason: "not-tracked" });
  assert.deepEqual(probe.sample()?.codexConfig, { status: "unknown", reason: "not-tracked" });
});

void test("a directory-linked Codex home reads its containing checkout and prefers its own root", async () => {
  const root = scratch();
  const repository = join(root, "config-repository");
  checkout(repository);
  const configDirectory = join(repository, "codex");
  mkdirSync(configDirectory);
  writeFileSync(join(configDirectory, "AGENTS.md"), "rules\n");
  git(repository, "add", "codex/AGENTS.md");
  git(repository, "commit", "--quiet", "-m", "track Codex instructions");
  const containingCommit = git(repository, "rev-parse", "HEAD");
  const codexHome = join(root, ".codex");
  await linkDirectory(configDirectory, codexHome);
  assert.deepEqual(await readCheckout(codexHome, systemRunGit, { ownRoot: true, platform: process.platform }), { status: "unknown", reason: "not-a-checkout" });
  const suffixes = process.platform === "win32"
    ? ["", "\\", "\\\\", "/", "///", "\\/", "/\\", "\\.", "\\./"]
    : ["", "/", "///", "/.", "/.//"];
  const spellings = [codexHome, relative(process.cwd(), codexHome)].flatMap((home) => suffixes.map((suffix) => `${home}${suffix}`));
  if (process.platform === "win32") spellings.push(`${codexHome.replaceAll("\\", "/")}/`);
  const probes = spellings.map((home) => ({ home, probe: probeIn(root, { codexHome: home }).probe }));
  for (const { home, probe } of probes) {
    await probe.refresh();
    assert.deepEqual(probe.sample()?.codexConfig, { status: "read", value: { commit: containingCommit, generation: 2, dirty: false } }, home);
  }
  const ownCommit = checkout(configDirectory);
  for (const { home, probe } of probes) {
    await probe.refreshFiles();
    assert.deepEqual(probe.sample()?.codexConfig, { status: "read", value: { commit: ownCommit, generation: 1, dirty: false } }, home);
  }
});

void test("git failures in config checkouts remain visible", async () => {
  const root = scratch();
  mkdirSync(join(root, ".claude"));
  mkdirSync(join(root, ".codex"));
  for (const run of [{ kind: "missing" }, { kind: "timed-out" }, { kind: "failed" }, { kind: "output", stdout: "malformed" }] as const) {
    const { probe } = probeIn(root, { runGit: () => Promise.resolve(run) });
    await probe.refresh();
    const reason = run.kind === "missing" ? "git-missing" : run.kind === "timed-out" ? "timed-out" : run.kind === "output" ? "unparsed" : "command-failed";
    assert.deepEqual(probe.sample()?.claudeConfig, { status: "unknown", reason });
    assert.deepEqual(probe.sample()?.codexConfig, { status: "unknown", reason });
  }
});

void test("the Codex config revision is the checkout its AGENTS.md links into", { skip: fileSymlinkSkip }, async () => {
  const root = scratch();
  const commit = checkout(join(root, "agent-config"));
  mkdirSync(join(root, ".codex"));
  symlinkSync(join(root, "agent-config", "AGENTS.md"), join(root, ".codex", "AGENTS.md"));
  const { probe } = probeIn(root);
  await probe.refresh();
  assert.deepEqual(probe.sample()?.codexConfig, { status: "read", value: { commit, generation: 1, dirty: false } });
});

void test("a checkout that moves is re-read on the file tick, without a new connection", async () => {
  const root = scratch();
  const first = checkout(join(root, ".claude"));
  const versionReads: string[] = [];
  const { probe, intervals } = probeIn(root, {
    readVersion: (kind) => { versionReads.push(kind); return Promise.resolve({ status: "read", value: { version: "1.0.0" } }); },
  });
  await probe.refresh();
  probe.start();
  assert.deepEqual(intervals.map((interval) => interval.delayMs), [HARNESS_FILE_REFRESH_MS, HARNESS_VERSION_REFRESH_MS]);
  assert.deepEqual(probe.sample()?.claudeConfig, { status: "read", value: { commit: first, generation: 1, dirty: false } });
  writeFileSync(join(root, ".claude", "settings.json"), "{}\n");
  git(join(root, ".claude"), "add", "settings.json");
  git(join(root, ".claude"), "commit", "--quiet", "-m", "second");
  const second = git(join(root, ".claude"), "rev-parse", "HEAD");
  intervals[0]?.callback();
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.claudeConfig, { status: "read", value: { commit: second, generation: 2, dirty: false } });
  assert.deepEqual(versionReads, ["claude", "codex", "muse", "gemini"]);
  intervals[1]?.callback();
  await probe.refreshVersions();
  assert.deepEqual(versionReads, ["claude", "codex", "muse", "gemini", "claude", "codex", "muse", "gemini"]);
});

void test("the Codex route is the provider's host and port, read without the rest of config.toml", async () => {
  const configText = [
    'model_provider = "codex-lb"',
    'otel_exporter_note = "private-value"',
    "[model_providers.codex-lb]",
    'base_url = "http://user:private@127.0.0.1:2455/backend-api/codex?key=private"',
    "[model_providers.other]",
    "base_url = 'https://api:443/v1'",
  ].join("\n");
  assert.deepEqual(parseCodexRoute(configText, undefined), { outcome: "endpoint", url: "http://user:private@127.0.0.1:2455/backend-api/codex?key=private" });
  const root = scratch();
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "config.toml"), configText);
  const routes: Record<"claude" | "codex" | "muse" | "gemini", RouteSource> = { claude: { kind: "none" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } };
  const { probe } = probeIn(root, { routeSources: () => routes });
  await probe.refresh();
  assert.deepEqual(probe.sample()?.routing.codex, { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } });
  routes.codex = { kind: "codex-provider", provider: "other" };
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.routing.codex, { status: "read", value: { kind: "endpoint", host: "api", port: 443 } });
  assert.equal(JSON.stringify(probe.sample()).includes("private"), false);
});

void test("the Claude route comes from the gateway, the route's settings file, then settings.json", async () => {
  const root = scratch();
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3456", ANTHROPIC_AUTH_TOKEN: "private" } }));
  writeFileSync(join(root, "route.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://key:private@proxy:8443/anthropic" } }));
  const routes: Record<"claude" | "codex" | "muse" | "gemini", RouteSource> = { claude: { kind: "none" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } };
  const { probe } = probeIn(root, { routeSources: () => routes });
  await probe.refresh();
  assert.deepEqual(probe.sample()?.routing.claude, { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 3456 } });
  routes.claude = { kind: "claude-settings", settingsFile: join(root, "route.json") };
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.routing.claude, { status: "read", value: { kind: "endpoint", host: "proxy", port: 8443 } });
  routes.claude = { kind: "gateway", port: 14455 };
  await probe.refreshFiles();
  assert.deepEqual(probe.sample()?.routing.claude, { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 14455 } });
  assert.equal(JSON.stringify(probe.sample()).includes("private"), false);
});

void test("route sources follow the spawn: the gateway port wins over a configured route", () => {
  const table = { configuredTarget: (kind: "claude" | "codex") => kind === "claude"
    ? { kind: "claude", label: "pool", settingsFile: "/routes/claude.json" } as const
    : "none" as const };
  assert.deepEqual(routeSourcesFrom(table, {}), { claude: { kind: "claude-settings", settingsFile: "/routes/claude.json" }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } });
  assert.deepEqual(routeSourcesFrom(table, { claude: 14455 }), { claude: { kind: "gateway", port: 14455 }, codex: { kind: "none" }, muse: { kind: "none" }, gemini: { kind: "none" } });
});

async function codexRouteFor(configText: string) {
  const root = scratch();
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "config.toml"), configText);
  const { probe } = probeIn(root);
  await probe.refresh();
  return probe.sample()?.routing.codex;
}

async function claudeRouteFor(settingsText: string) {
  const root = scratch();
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude", "settings.json"), settingsText);
  const { probe } = probeIn(root);
  await probe.refresh();
  return probe.sample()?.routing.claude;
}

void test("a config.toml that does not parse reads unknown and echoes none of it", async () => {
  const route = await codexRouteFor('model_provider = "pool"\n[model_providers.pool\nbase_url = "https://private-credential-value"');
  assert.deepEqual(route, { status: "unknown", reason: "unparsed" });
  assert.deepEqual(parseCodexRoute("model_provider = ", undefined), { outcome: "unreadable" });
});

void test("the report reads the configured Codex home when CODEX_HOME is unset or empty", () => {
  const homeDirectory = join(tmpdir(), "harness-home");
  const configured = harnessHomes({ codexHome: "/opt/team-codex" }, {}, homeDirectory);
  assert.equal(configured.codexHome, "/opt/team-codex");
  assert.equal(harnessHomes({}, { CODEX_HOME: "" }, homeDirectory).codexHome, join(homeDirectory, ".codex"));
  assert.equal(harnessHomes({}, { CODEX_HOME: "/srv/codex" }, homeDirectory).codexHome, "/srv/codex");
  assert.equal(harnessHomes({ claudeHome: "/opt/team-claude" }, { CLAUDE_CONFIG_DIR: "/srv/claude" }, homeDirectory).claudeHome, "/opt/team-claude");
});

function connectorWith(harness: ReturnType<typeof startHarnessReport>) {
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: "mac", secret: "mac-secret-value-here-long" },
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: {
      defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536,
      reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: "mac", subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    harness,
  });
  return { connector, socket };
}

function helloWith(harness: ReturnType<typeof startHarnessReport>) {
  const { connector, socket } = connectorWith(harness);
  try {
    connector.start();
    socket.open();
    return parseConnectorFrame(socket.sent[0] ?? "");
  } finally {
    void connector.stop();
  }
}

void test("a git run that is aborted is killed and settles only after git has exited", async () => {
  const abort = new AbortController();
  let childPid = 0;
  let gitStarted!: () => void;
  const started = new Promise<void>((resolveStarted) => { gitStarted = resolveStarted; });
  const runGit = createRunGit({
    command: process.execPath,
    prefixArgs: ["-e", "setInterval(() => undefined, 1000);", "--"],
    onSpawned: (pid) => { childPid = pid; gitStarted(); },
  });
  const run = runGit(scratch(), { kind: "status" }, abort.signal);
  await started;
  abort.abort();
  assert.notDeepEqual(await run, { kind: "timed-out" }, "abort ended the run, not the deadline");
  assert.throws(() => process.kill(childPid, 0), "git is gone by the time the run settles");
  assert.deepEqual(await runGit(scratch(), { kind: "status" }, abort.signal), { kind: "failed" }, "an aborted signal starts nothing");
});

void test("a --version run that never settles does not hold back the hello", () => {
  const root = scratch();
  const { probe, intervals } = probeIn(root, { readVersion: (_kind, signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ status: "unknown", reason: "timed-out" }));
  }) });
  const harness = startHarnessReport(probe);
  assert.equal(intervals.length, 2, "the refresh ticks are armed at once");
  const hello = helloWith(harness);
  assert.equal(hello.type, "connector.hello");
  assert.equal(Object.hasOwn(hello, "harness"), false);
});

void test("a git that ignores SIGTERM still settles at the deadline and is killed after the grace", { skip: process.platform === "win32" }, async () => {
  const timer = new ManualTimer();
  const spawnedPids: number[] = [];
  const waiters: Array<() => void> = [];
  const nextSpawn = (): Promise<void> => new Promise((resolveSpawn) => { waiters.push(resolveSpawn); });
  const runGit = createRunGit({
    command: process.execPath,
    prefixArgs: ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);", "--"],
    timer,
    onSpawned: (pid) => { spawnedPids.push(pid); waiters.shift()?.(); },
  });
  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const untilDead = async (pid: number): Promise<void> => {
    while (isAlive(pid)) await new Promise((resolveTick) => setImmediate(resolveTick));
  };
  const root = scratch();
  mkdirSync(join(root, ".claude"));
  const { probe } = probeIn(root, { runGit });

  const firstSpawn = nextSpawn();
  const first = probe.refreshFiles();
  await firstSpawn;
  timer.runDelay(GIT_DEADLINE_MS);
  await first;
  const [firstPid] = spawnedPids;
  assert.ok(firstPid !== undefined);
  assert.equal(isAlive(firstPid), true, "the child outlives its SIGTERM");
  timer.runDelay(GIT_KILL_GRACE_MS);
  await untilDead(firstPid);

  const secondSpawn = nextSpawn();
  const second = probe.refreshFiles();
  assert.notEqual(second, first, "the single flight was released");
  await secondSpawn;
  timer.runDelay(GIT_DEADLINE_MS);
  timer.runDelay(GIT_KILL_GRACE_MS);
  await second;
  await untilDead(spawnedPids[1] ?? firstPid);
});

void test("a git run past its deadline reads timed out", { skip: process.platform === "win32" }, async () => {
  const timer = new ManualTimer();
  let spawned!: () => void;
  const started = new Promise<void>((resolveStarted) => { spawned = resolveStarted; });
  let childPid = 0;
  const runGit = createRunGit({
    command: process.execPath,
    prefixArgs: ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000);", "--"],
    timer,
    onSpawned: (pid) => { childPid = pid; spawned(); },
  });
  const directory = scratch();
  const reading = readCheckout(directory, runGit, { ownRoot: true, platform: process.platform });
  await started;
  timer.runDelay(GIT_DEADLINE_MS);
  assert.deepEqual(await reading, { status: "unknown", reason: "timed-out" });
  timer.runDelay(GIT_KILL_GRACE_MS);
  while ((() => { try { process.kill(childPid, 0); return true; } catch { return false; } })()) {
    await new Promise((resolveTick) => setImmediate(resolveTick));
  }
});

void test("a selected provider with no usable base_url reads unreadable, not not-set", async () => {
  assert.deepEqual(await codexRouteFor(['model_provider = "pool"', "[model_providers.pool]", "base_url = 123"].join("\n")),
    { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await codexRouteFor(['model_provider = "pool"', "[model_providers.other]", 'base_url = "https://other"'].join("\n")),
    { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await codexRouteFor(['model_provider = "pool"', "[model_providers.pool]", 'base_url = "not a url"'].join("\n")),
    { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await codexRouteFor('[model_providers.pool]\nbase_url = "https://other"'), { status: "read", value: { kind: "not-set" } });
  assert.deepEqual(await codexRouteFor('model_provider = "openai"'), { status: "read", value: { kind: "not-set" } });
});

void test("after the grace the whole process group is killed, even when the git stand-in itself has exited", { skip: process.platform === "win32" }, async () => {
  const timer = new ManualTimer();
  const root = scratch();
  const pidFile = join(root, "grandchild.pid");
  // The grandchild writes its pid only once its SIGTERM handler is installed.
  const grandchildScript = `process.on('SIGTERM', () => undefined); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => undefined, 1000);`;
  const parentScript = [
    "const { spawn } = require('node:child_process');",
    `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'inherit' });`,
    "process.on('SIGTERM', () => process.exit(0));",
    "setInterval(() => undefined, 1000);",
  ].join("\n");
  let parentPid = 0;
  let spawned!: () => void;
  const started = new Promise<void>((resolveStarted) => { spawned = resolveStarted; });
  const runGit = createRunGit({ command: process.execPath, prefixArgs: ["-e", parentScript, "--"], timer, onSpawned: (pid) => { parentPid = pid; spawned(); } });
  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const tick = (): Promise<void> => new Promise((resolveTick) => setImmediate(resolveTick));
  const run = runGit(root, { kind: "status" });
  await started;
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") await tick();
  const grandchildPid = Number(readFileSync(pidFile, "utf8"));
  timer.runDelay(GIT_DEADLINE_MS);
  assert.deepEqual(await run, { kind: "timed-out" });
  while (isAlive(parentPid)) await tick();
  assert.equal(isAlive(grandchildPid), true, "the grandchild outlives SIGTERM and its parent");
  timer.runDelay(GIT_KILL_GRACE_MS);
  while (isAlive(grandchildPid)) await tick();
});

void test("reading a checkout never starts the fsmonitor hook its config names", { skip: process.platform === "win32" }, async () => {
  const root = scratch();
  const directory = join(root, "claude-home");
  const commit = checkout(directory);
  const marker = join(root, "fsmonitor-ran");
  const hook = join(root, "fsmonitor-hook");
  writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\n`);
  chmodSync(hook, 0o755);
  git(directory, "config", "core.fsmonitor", hook);
  const reading = await readCheckout(directory, systemRunGit, { ownRoot: true, platform: process.platform });
  assert.deepEqual(reading, { status: "read", value: { commit, generation: 1, dirty: false } });
  assert.equal(existsSync(marker), false, "git started the fsmonitor hook");
});

void test("a present routing key with the wrong type reads unreadable, at any level", async () => {
  for (const selector of ["model_provider = 123", "model_provider = false", "model_provider = []"]) {
    assert.deepEqual(await codexRouteFor(`${selector}\n[model_providers.pool]\nbase_url = "https://pool"`), { status: "unknown", reason: "unparsed" }, selector);
  }
  assert.deepEqual(await codexRouteFor('model_provider = "pool"\nmodel_providers = "pool"'), { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await codexRouteFor('model_provider = "pool"\nmodel_providers = { pool = "https://pool" }'), { status: "unknown", reason: "unparsed" });
  assert.deepEqual(await codexRouteFor('[model_providers.pool]\nbase_url = ["https://pool"]'), { status: "unknown", reason: "unparsed" });
  for (const settings of ["[]", '{"env":[]}', "null", '"text"', '{"env":{"ANTHROPIC_BASE_URL":7}}', '{"env":{"ANTHROPIC_BASE_URL":null}}']) {
    assert.deepEqual(parseClaudeRoute(settings), { outcome: "unreadable" }, settings);
    assert.deepEqual(await claudeRouteFor(settings), { status: "unknown", reason: "unparsed" }, settings);
  }
});

void test("a routing key absent at every level reads not set", async () => {
  assert.deepEqual(await codexRouteFor(""), { status: "read", value: { kind: "not-set" } });
  assert.deepEqual(await codexRouteFor('approval_policy = "never"\n[model_providers.pool]\nname = "pool"'), { status: "read", value: { kind: "not-set" } });
  for (const settings of ["{}", '{"env":{}}', '{"env":{"ANTHROPIC_AUTH_TOKEN":"private"}}', '{"permissions":[]}']) {
    assert.deepEqual(await claudeRouteFor(settings), { status: "read", value: { kind: "not-set" } }, settings);
  }
});

const paneHarness: PaneHarness = { path: "/pane/bin:/usr/bin", clis: {
  claude: { primary: { kind: "file", path: "/pane/bin/claude", identity: "/pane/bin/claude", version: { status: "read", value: { version: "2.1.300" } } },
    alternates: { copies: [], total: 0 } },
  codex: { primary: { kind: "absent" } },
  muse: { primary: { kind: "non-file" } },
  agy: { primary: { kind: "absent" } },
} };

void test("the last pane reading is kept by its age, not the Herdr generation, and its path is re-read in the pane's PATH until it expires", async () => {
  let now = 0;
  const reruns: string[] = [];
  let rerun: HarnessReading<HarnessVersion> = { status: "read", value: { version: "2.1.301" } };
  let paneProbes = 0;
  const { probe } = probeIn(scratch(), { now: () => now, requestPaneProbe: () => { paneProbes += 1; },
    readCopyVersion: (path, environment) => { reruns.push(`${path} in ${String(environment.PATH)}`); return Promise.resolve(rerun); } });
  await probe.refresh();
  probe.acceptPaneReading(paneHarness);
  await probe.refreshVersions();
  const pane = { source: "pane", path: "/pane/bin/claude", alternates: [] };
  assert.deepEqual([probe.sample()?.claudeCode, probe.sample()?.codex, probe.sample()?.muse], [
    { status: "read", value: { version: "2.1.300" }, ...pane },
    { status: "unknown", reason: "not-installed", source: "pane" },
    { status: "unknown", reason: "not-a-file", source: "pane" },
  ]);
  now = PANE_READING_MAX_AGE_MS;
  await probe.refreshVersions();
  assert.deepEqual(probe.sample()?.claudeCode, { status: "read", value: { version: "2.1.301" }, ...pane });
  rerun = { status: "unknown", reason: "not-installed" };
  await probe.refreshVersions();
  assert.deepEqual([probe.sample()?.claudeCode, paneProbes], [{ ...rerun, ...pane }, 1], "a vanished path asks for a fresh pane probe");
  assert.deepEqual(reruns, ["/pane/bin/claude in /pane/bin:/usr/bin", "/pane/bin/claude in /pane/bin:/usr/bin"]);
  now = PANE_READING_MAX_AGE_MS + 1;
  await probe.refreshVersions();
  assert.deepEqual(probe.sample()?.claudeCode, { status: "read", value: { version: "1.0.0" } }, "past its expiry the service reading returns");
});

void test("stop() passes its signal into an in-flight --version and waits for it to finish", async () => {
  const root = scratch();
  writeFileSync(join(root, "marker"), "x");
  let finished = false;
  const { probe } = probeIn(root, { readVersion: (_kind, signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      void readFile(join(root, "marker")).then(() => { finished = true; resolve({ status: "unknown", reason: "timed-out" }); });
    });
  }) });
  void probe.refreshVersions();
  await probe.stop();
  assert.equal(finished, true);
});
