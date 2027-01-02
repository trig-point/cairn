import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fixtureAgentResolution, loginShellAgent } from "../../../test-support/agent-cli.mts";
import test from "node:test";
import { cliSignInFixtures } from "../../../test-support/agent-sign-in-status.fixture.mts";

import type { LaunchModels } from "@cairn/contract";
import { AGY_PATH_KEY } from "@cairn/host-service";
import { parseConnectorFrame, type ConnectorHelloFrame } from "@cairn/contract/fleet";

import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { parseAgentSignIn } from "../src/agent-sign-in.ts";
import {
  AgentCliPresenceProbe,
  LaunchModelProbe,
  claudeLaunchModels,
  parseCodexCatalog, parseCodexEfforts,
  codexCatalogRunner,
  readAgentSignIn,
  readAgentVersion,
  probeAgentCliPresence,
  type AgentCliPresenceOptions,
  type CodexCatalogRun,
} from "../src/launch-models.ts";
import { awaitWithDeadline, CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

// Projections of real `codex debug models` captures, produced by fixtures/codex-debug-models/project.mts.
function capturedCatalog(machine: "mac" | "mac-efforts" | "windows"): string {
  return readFileSync(new URL(`./fixtures/codex-debug-models/${machine}.json`, import.meta.url), "utf8");
}

const agyIntervalMs = 10 * 60_000;

void test("agy refresh runs at most once per interval and stops with the probe", async () => {
  const timer = new ManualTimer();
  let calls = 0;
  const probe = new LaunchModelProbe({
    agy: { platform: "linux", run: () => {
      calls++;
      return Promise.resolve({ kind: "exited", code: 0, stdout: "gemini-4-neon-low\tNeon (Low)" });
    } },
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: () => undefined,
  });
  await probe.refresh();
  try {
    await probe.refresh();
    assert.equal(calls, 1);
    assert.equal(timer.countDelay(agyIntervalMs), 1);
    timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.equal(calls, 2);
  } finally {
    probe.stop();
  }
  assert.equal(timer.countDelay(agyIntervalMs), 0);
});

void test("a switch reads agy's list again once it is ten minutes old, and gets none where that read fails", async () => {
  let now = 0;
  let calls = 0;
  const probe = new LaunchModelProbe({
    nowMs: () => now,
    agy: { platform: "linux", run: () => {
      calls++;
      return Promise.resolve(calls === 1 ? { kind: "exited", code: 0, stdout: "gemini-4-neon-low\tNeon (Low)" }
        : { kind: "exited", code: 1, stdout: "" });
    } },
    agyRefreshTimer: new ManualTimer(),
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: () => undefined,
  });
  try {
    assert.deepEqual(await probe.freshGeminiModels(), ["gemini-4-neon-low"]);
    now = agyIntervalMs;
    assert.deepEqual([await probe.freshGeminiModels(), calls], [["gemini-4-neon-low"], 1]);
    now = agyIntervalMs + 1;
    assert.deepEqual([await probe.freshGeminiModels(), calls], [undefined, 2]);
    assert.deepEqual(probe.reading().gemini, ["gemini-4-neon-low"]);
  } finally {
    probe.stop();
  }
});

void test("the ten-minute read stays timed when it falls due during a switch's read", async () => {
  let now = 0;
  const reads: (() => void)[] = [];
  const timer = new ManualTimer();
  const probe = new LaunchModelProbe({
    nowMs: () => now,
    agy: { platform: "linux", run: () => new Promise((resolve) => {
      reads.push(() => resolve({ kind: "exited", code: 0, stdout: "gemini-4-neon-low\tNeon (Low)" }));
    }) },
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: () => undefined,
  });
  try {
    const first = probe.refresh();
    reads.shift()!();
    await first;
    now = agyIntervalMs + 1;
    const switching = probe.freshGeminiModels();
    timer.runDelay(agyIntervalMs);
    assert.equal(timer.countDelay(agyIntervalMs), 1);
    reads.shift()!();
    await switching;
  } finally {
    probe.stop();
  }
});

void test("the list goes when agy is no longer installed", async () => {
  let installed = true;
  const timer = new ManualTimer();
  const probe = new LaunchModelProbe({
    agy: { platform: "linux", run: () => Promise.resolve(installed
      ? { kind: "exited", code: 0, stdout: "gemini-4-neon-low\tNeon (Low)" }
      : { kind: "spawn-error", code: "ENOENT", message: "spawn agy ENOENT" }) },
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: () => undefined,
  });
  try {
    await probe.refresh();
    assert.deepEqual(probe.reading().gemini, ["gemini-4-neon-low"]);
    installed = false;
    timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.equal(probe.reading().gemini, undefined);
  } finally {
    probe.stop();
  }
});

void test("unchanged agy unavailability emits one diagnostic across refreshes", async () => {
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const probe = new LaunchModelProbe({
    // Test contract corrected because: a Gemini gateway no longer switches the local agy helper off.
    agy: { run: () => Promise.resolve({ kind: "spawn-error", code: undefined, message: "agy unavailable" }) },
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  if (timer.countDelay(agyIntervalMs) > 0) timer.runDelay(agyIntervalMs);
  await probe.refresh();
  probe.stop();
  assert.equal(diagnostics.filter((message) => message.includes("agy models unavailable")).length, 1);
});

void test("the agy catalog lookup and launch share a Windows deadline", async () => {
  let now = 0;
  const commands: string[] = [];
  const diagnostics: string[] = [];
  const probe = new LaunchModelProbe({
    agy: { platform: "win32", env: {}, now: () => now, deadlineMs: 10, run: (command) => {
      commands.push(command);
      now = 10;
      return Promise.resolve({ kind: "exited", code: 0, stdout: "gemini-4-neon-low\tNeon (Low)" });
    } },
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  probe.stop();
  assert.deepEqual(commands, ["where.exe"]);
  assert.ok(diagnostics.some((message) => message.includes("agy models unavailable") && message.includes("no answer")));
});

const expectedListedCodexModels = [
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
];

void test("the codex catalog captured on each machine yields its listed models in priority order", () => {
  assert.deepEqual(parseCodexCatalog(capturedCatalog("mac")), expectedListedCodexModels);
  assert.deepEqual(parseCodexCatalog(capturedCatalog("windows")), expectedListedCodexModels);
});

void test("the codex catalog sorts by priority, not by the order printed", () => {
  const catalog = JSON.parse(capturedCatalog("windows")) as { models: unknown[] };
  catalog.models.reverse();
  assert.deepEqual(parseCodexCatalog(JSON.stringify(catalog)), expectedListedCodexModels);
});

void test("a codex catalog of an unseen shape is absent, never an empty list", () => {
  const listed = { slug: "gpt-6.2-sol", visibility: "list", priority: 1 };
  for (const stdout of [
    "",
    "not json",
    "[]",
    JSON.stringify({ catalog: [listed] }),
    JSON.stringify({ models: listed }),
    JSON.stringify({ models: [] }),
    JSON.stringify({ models: [{ ...listed, visibility: "hide" }] }),
    JSON.stringify({ models: [listed, { slug: "gpt-5.5", priority: 2 }] }),
    JSON.stringify({ models: [listed, { slug: "", visibility: "list", priority: 2 }] }),
    JSON.stringify({ models: [listed, { slug: "gpt-5.5", visibility: "list", priority: "2" }] }),
    JSON.stringify({ models: [listed, null] }),
  ]) {
    assert.equal(parseCodexCatalog(stdout), undefined, stdout);
  }
});

void test("a failed codex run leaves codex absent and says so", async () => {
  const diagnostics: string[] = [];
  const probe = new LaunchModelProbe({
    runCodex: () => Promise.resolve({ kind: "failed", reason: "spawn codex ENOENT" }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  assert.deepEqual(probe.current(), { claude: claudeLaunchModels() });
  assert.match(diagnostics[0] ?? "", /spawn codex ENOENT/u);
});

void test("agy catalog refresh publishes valid model IDs and clears them on unreadable results", async () => {
  const diagnostics: string[] = [];
  const calls: unknown[] = [];
  const executable = "C:\\Program Files\\Antigravity\\agy.exe";
  const timer = new ManualTimer();
  const capture = readFileSync(new URL("./fixtures/agy-models.tsv", import.meta.url), "utf8");
  const results = [
    { kind: "exited", code: 0, stdout: capture + "\tMissing ID\r\nempty-label\t \r\nextra-tab\tLabel\tExtra\r\ngemini-4-neon-high\tDuplicate" },
    { kind: "exited", code: 1, stdout: "gemini-4-neon-low\tNeon (Low)" },
    { kind: "expired" },
    { kind: "spawn-error", code: "ENOENT", message: "not installed" },
    { kind: "exited", code: 0, stdout: "Fetching available models...\n" },
  ] as const;
  const pending = [...results];
  const probe = new LaunchModelProbe({
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "missing", reason: "test" }),
    agy: {
      platform: "win32",
      env: { [AGY_PATH_KEY]: executable },
      run: (...args) => {
        calls.push(args);
        return Promise.resolve(pending.shift() ?? results[4]);
      },
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  assert.deepEqual(probe.reading().gemini, [
    "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
    "gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low",
    "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
    "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low",
    "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low",
    "gemini-3.7-flash-high", "gemini-3.7-flash-medium", "gemini-3.7-flash-low",
    "gemini-3.6-flash-high", "gemini-3.6-flash-medium", "gemini-3.6-flash-low",
    "gemini-3.1-pro-high", "gemini-3.1-pro-low",
  ]);
  const listed = probe.reading().gemini?.length;
  for (const reason of ["exited with code 1", "no answer within", "not installed", "unrecognised catalog"]) {
    timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.ok(diagnostics.some((message) => message.includes("agy models") && message.includes(reason)), reason);
    // Test contract corrected because: CAI-7663 keeps the last agy list over a failed read; its age refuses a switch.
    assert.equal(probe.reading().gemini?.length, listed, reason);
  }
  probe.stop();
  assert.deepEqual(calls.slice(0, results.length), results.map(() => [executable, ["models"], false]));
});

void test("each refresh replaces the codex list with the catalog codex printed last", async () => {
  const models = ["gpt-6.2-sol", "gpt-6.3-astra"].map((slug, index) => ({ slug, visibility: "list", priority: 2 - index }));
  const runs: CodexCatalogRun[] = [
    { kind: "output", stdout: capturedCatalog("mac") }, { kind: "output", stdout: JSON.stringify({ models }) },
  ];
  const probe = new LaunchModelProbe({
    runCodex: () => Promise.resolve(runs.shift() ?? { kind: "failed", reason: "no more runs" }),
    onDiagnostic: () => undefined,
  });
  await probe.refresh();
  assert.deepEqual(probe.current().codex, expectedListedCodexModels);
  await probe.refresh();
  assert.deepEqual(probe.current().codex, ["gpt-6.3-astra", "gpt-6.2-sol"]);
});

void test("a failed or unrecognised refresh keeps the last good codex list", async () => {
  const diagnostics: string[] = [];
  const listed = ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol",
    "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna"];
  const runs: CodexCatalogRun[] = [
    { kind: "output", stdout: JSON.stringify({ models: listed.map((slug, index) => ({ slug, visibility: "list", priority: index,
      supported_reasoning_levels: [{ effort: "high" }], ...(slug === "gpt-6.2-sol" ? { service_tiers: [{ id: "priority" }] } : {}) })) }) },
    { kind: "failed", reason: "no answer within 10000 ms" },
    { kind: "output", stdout: "not json" },
  ];
  const probe = new LaunchModelProbe({
    runCodex: () => Promise.resolve(runs.shift() ?? { kind: "failed", reason: "no more runs" }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  await probe.refresh();
  assert.deepEqual(probe.current().codex, listed);
  assert.equal(probe.codexOffersFast("gpt-6.2-sol"), true);
  await probe.refresh();
  assert.deepEqual(probe.current().codex, listed);
  assert.equal(probe.codexOffersFast("gpt-6.2-sol"), true);
  assert.deepEqual(diagnostics, [
    "codex debug models failed (no answer within 10000 ms); keeping the last codex launch list",
    "codex debug models printed an unrecognised catalog; keeping the last codex launch list",
  ]);
});

void test("a missing codex clears a list it reported before", async () => {
  const runs: CodexCatalogRun[] = [
    { kind: "output", stdout: capturedCatalog("windows") },
    { kind: "missing", reason: "spawn codex ENOENT" },
  ];
  const probe = new LaunchModelProbe({
    runCodex: () => Promise.resolve(runs.shift() ?? { kind: "failed", reason: "no more runs" }),
    onDiagnostic: () => undefined,
  });
  await probe.refresh();
  assert.deepEqual(probe.current().codex, expectedListedCodexModels);
  await probe.refresh();
  assert.deepEqual(probe.current(), { claude: claudeLaunchModels() });
});

function helloOf(
  launchModels: (() => LaunchModels) | undefined,
  launchStatus: Pick<FleetConnectorOptions, "launchRoutes" | "environmentProbe" | "agentCliPresence"> = {},
): ConnectorHelloFrame {
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: "mac", secret: "mac-secret-value-here-long" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: "mac", subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    ...(launchModels === undefined ? {} : { launchModels }),
    ...launchStatus,
  });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.ok(hello.type === "connector.hello");
    return hello;
  } finally {
    void connector.stop();
  }
}

void test("absent optional muse and agy binaries are left unreported, never missing, beside present claude and codex", async () => {
  const presence = await probeAgentCliPresence({
    platform: "darwin",
    resolveCli: fixtureAgentResolution,
    run: (command) => Promise.resolve(command === "muse" || command === "agy"
      ? { kind: "spawn-error", code: "ENOENT", message: `spawn ${command} ENOENT` }
      : { kind: "exited", code: 0, stdout: `${command} 1.2.3` }),
  });
  assert.deepEqual(presence, { claude: "present", codex: "present" });
  assert.equal(presence === undefined || Object.hasOwn(presence, "muse"), false);
  assert.equal(presence === undefined || Object.hasOwn(presence, "gemini"), false);
});

void test("CAI-8300: a missing CLI is retried at a bounded interval and reported when installed", async () => {
  let now = 0;
  let installed = false;
  let lookups = 0;
  const probe = new AgentCliPresenceProbe({
    platform: "darwin", installedAgentKinds: ["codex"], now: () => now,
    resolveCli: command => {
      if (command !== "codex") return fixtureAgentResolution(command);
      lookups++;
      return installed ? fixtureAgentResolution(command) : Promise.resolve({ found: false, command, absent: true, detail: "missing" });
    },
    run: () => Promise.resolve({ kind: "exited", code: 0, stdout: "1.2.3" }),
  });
  await probe.refresh();
  assert.equal(probe.reading()?.codex, "missing");
  installed = true;
  now = 59_999;
  await probe.refresh();
  assert.equal(lookups, 1);
  now = 60_000;
  await probe.refresh();
  assert.equal(probe.reading()?.codex, "present");
  assert.equal(lookups, 2);
});

void test("CAI-8300: missing optional CLIs outside the installed list are looked up once", async () => {
  let now = 0;
  const lookups: string[] = [];
  const probe = new AgentCliPresenceProbe({
    platform: "darwin", installedAgentKinds: ["codex"], now: () => now,
    resolveCli: fixtureAgentResolution,
    run: command => {
      const name = basename(command);
      lookups.push(name);
      return Promise.resolve(name === "codex" ? { kind: "exited", code: 0, stdout: "1.2.3" }
        : { kind: "spawn-error", code: "ENOENT", message: "missing" });
    },
  });
  await probe.refresh();
  now = 60_000;
  await probe.refresh();
  now = 120_000;
  await probe.refresh();
  assert.deepEqual(lookups.sort(), ["agy", "codex", "muse"]);
  assert.deepEqual(probe.reading(), { codex: "present" });
});

void test("a missing agy is reported by name when it is the only installed agent", async () => {
  const read = (installedAgentKinds: NonNullable<AgentCliPresenceOptions["installedAgentKinds"]>) => probeAgentCliPresence({
    platform: "darwin", installedAgentKinds, resolveCli: fixtureAgentResolution,
    run: (command) => Promise.resolve(basename(command) === "claude" ? { kind: "exited", code: 0, stdout: "1.2.3" }
      : { kind: "spawn-error", code: "ENOENT", message: `spawn ${command} ENOENT` }) });
  assert.deepEqual(await read(["gemini"]), { gemini: "missing" });
  assert.deepEqual(await read(["claude", "gemini"]), { claude: "present" });
});

function failingOptionalCliOptions(fail: (error: Error) => Promise<never>): AgentCliPresenceOptions {
  return {
    platform: "darwin",
    env: {},
    resolveCli: fixtureAgentResolution,
    run: (command) => {
      if (command === "muse" || command === "agy") return fail(new Error(`cannot start ${command}`));
      return Promise.resolve({ kind: "exited", code: 0, stdout: `${command} 1.2.3` });
    },
  };
}

const throwingOptionalCliOptions = failingOptionalCliOptions((error) => { throw error; });

void test("presence refresh leaves optional CLIs unreported when starts throw or reject", async () => {
  const expected = { claude: "present", codex: "present" };
  for (const cliOptions of [throwingOptionalCliOptions, failingOptionalCliOptions((error) => Promise.reject(error))]) {
    const diagnostics: string[] = [];
    const options = { ...cliOptions, onDiagnostic: (message: string) => diagnostics.push(message) };
    const probe = new AgentCliPresenceProbe(options);
    for (const read of [
      () => probeAgentCliPresence(options),
      async () => { await probe.refresh(); return probe.reading(); },
    ]) {
      diagnostics.length = 0;
      assert.deepEqual(await read(), expected);
      assert.deepEqual(diagnostics.sort(), [
        "gemini CLI presence unreported: command-failed",
        "muse CLI presence unreported: command-failed",
      ]);
    }
  }
});

void test("current emits no unhandled rejection when optional CLIs throw on start", async () => {
  const probe = new AgentCliPresenceProbe(throwingOptionalCliOptions);
  const unhandled: unknown[] = [];
  const recordRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", recordRejection);
  try {
    probe.current();
    await Promise.allSettled([probe.refresh()]);
    await setImmediate();
    assert.deepEqual(unhandled, []);
    assert.deepEqual(probe.reading(), { claude: "present", codex: "present" });
  } finally {
    process.off("unhandledRejection", recordRejection);
  }
});

for (const [installed, probed] of [[["claude"], ["claude", "agy", "muse"]], [["codex"], ["codex", "agy", "muse"]], [["gemini"], ["agy", "muse"]]] as const) void test(`presence probes only installed ${installed.join(", ")} and optional Muse and agy`, async () => {
  const commands: string[] = [];
  const options = Object.assign({ installedAgentKinds: installed }, { platform: "darwin" as const, resolveCli: fixtureAgentResolution,
    run: (command: string) => { commands.push(basename(command)); return Promise.resolve(basename(command) === "muse" || basename(command) === "agy" && installed[0] !== "gemini" ? { kind: "spawn-error" as const, code: "ENOENT", message: "missing" } : { kind: "exited" as const, code: 0, stdout: "1.2.3" }); } });
  assert.deepEqual(await probeAgentCliPresence(options), Object.fromEntries(installed.map((kind) => [kind, "present"])));
  assert.deepEqual(commands.sort(), [...probed].sort());
});

void test("the connector reports each CLI lookup as present, missing, or unreported on lookup failure", async () => {
  for (const [missing, failure] of [["claude", { kind: "spawn-error", code: "ENOENT", message: "missing" }],
    ["codex", { kind: "spawn-error", code: "ENOENT", message: "missing" }], ["claude", { kind: "exited", code: 127, stdout: "1.2.3" }], [undefined, undefined]] as const) {
    const presence = await probeAgentCliPresence({ platform: "darwin", resolveCli: command => failure?.kind === "spawn-error" && command === missing
      ? Promise.resolve({ found: false, command, absent: true, detail: "missing" }) : fixtureAgentResolution(command),
    run: (command) => Promise.resolve(basename(command) === missing && failure !== undefined
      ? failure
      : { kind: "exited", code: 0, stdout: `${command} 1.2.3` }) });
    assert.equal(presence?.gemini, "present");
    const expected = { claude: missing === "claude" ? "missing" : "present", codex: missing === "codex" ? "missing" : "present", muse: "present" };
    assert.deepEqual(helloOf(undefined, { agentCliPresence: () => presence }).agentCliPresence, expected);
  }
  const windows = await probeAgentCliPresence({ platform: "win32",
    resolveCli: command => command === "codex" ? Promise.resolve({ found: false, command, absent: true, detail: "missing" }) : fixtureAgentResolution(command),
    run: command => {
      if (command.includes("codex")) assert.fail("a missing Windows CLI must prevent launch");
      return Promise.resolve({ kind: "exited", code: 0, stdout: "1.2.3" });
    },
  });
  assert.equal(windows?.gemini, "present");
  assert.deepEqual(helloOf(undefined, { agentCliPresence: () => windows }).agentCliPresence, { claude: "present", codex: "missing", muse: "present" });
  for (const failure of [{ kind: "spawn-error", code: "EACCES", message: "permission denied" }, { kind: "expired" }, { kind: "overflow" },
    { kind: "exited", code: 78, stdout: "1.2.3" }, { kind: "exited", code: 0, stdout: "unparseable" }] as const) {
    const diagnostics: string[] = [];
    const unreadable = await probeAgentCliPresence({ resolveCli: fixtureAgentResolution, run: () => Promise.resolve(failure), onDiagnostic: (message) => diagnostics.push(message) });
    const hello = helloOf(undefined, unreadable === undefined ? {} : { agentCliPresence: () => unreadable });
    assert.equal(unreadable, undefined);
    assert.equal(Object.hasOwn(hello, "agentCliPresence"), false);
    const reported = diagnostics.map(line => /^(claude|codex|muse|gemini) CLI presence unreported: /u.exec(line)?.[1]).sort();
    assert.deepEqual(reported, ["claude", "codex", "gemini", "muse"]);
  }
  assert.equal(Object.hasOwn(helloOf(undefined), "agentCliPresence"), false);
});

void test("only a clear signed-out answer from an own-login agent refuses; routed, keyed or unread never does", async () => {
  for (const [agent, output, expected] of cliSignInFixtures) assert.equal(parseAgentSignIn(agent, output), expected);
  const { agentSignedOut } = await import("../src/launch-models.ts");
  const signedOut = { kind: "exited", code: 1, stdout: "", stderr: "Not logged in\n" } as const;
  for (const [route, ownSignIn, keyAbsent, answer, refused] of [["configured", true, true, signedOut, false], ["none", false, true, signedOut, false], ["none", true, false, signedOut, false],
    ["none", true, true, signedOut, true], ["none", true, true, { ...signedOut, stderr: "Error: config unreadable\n" }, false], ["none", true, true, { kind: "expired" }, false]] as const) {
    const commands: string[][] = [];
    const observed: string[] = [];
    const run = (command: string, args: readonly string[]) => { commands.push([basename(command), ...args]); return Promise.resolve(answer); };
    assert.equal(await agentSignedOut("codex", 10_000, { platform: "darwin", resolveCli: fixtureAgentResolution, run, ownSignIn: () => ownSignIn,
      route: () => route, paneKeyAbsent: () => keyAbsent, observeSignIn: () => state => { observed.push(state); },
    }), refused, JSON.stringify([route, ownSignIn, keyAbsent, answer]));
    const readsLogin = route === "none" && ownSignIn && keyAbsent;
    assert.deepEqual(commands, readsLogin ? [["codex", "login", "status"]] : []);
    assert.deepEqual(observed, readsLogin ? [refused ? "signed-out" : "unknown"] : []);
  }
  const thrown = () => Promise.reject(new Error("spawn failed"));
  assert.equal(await agentSignedOut("codex", 10_000, { platform: "darwin", resolveCli: fixtureAgentResolution, run: thrown, ownSignIn: () => true, route: () => "none", paneKeyAbsent: () => true }), false);
});

void test("on Windows the connector's own environment says whether a Claude lane has an API key", async () => {
  const { agentSignedOut, claudePaneKeyAbsent } = await import("../src/launch-models.ts");
  for (const [environment, refused] of [[{}, true], [{ ANTHROPIC_API_KEY: "placeholder" }, false]] as const) {
    const commands: string[] = [];
    const run = (command: string) => { commands.push(basename(command)); return Promise.resolve({ kind: "exited", code: 1, stdout: '{"loggedIn":false}' } as const); };
    assert.equal(await agentSignedOut("claude", 10_000, { platform: "win32", resolveCli: fixtureAgentResolution, run, ownSignIn: () => true,
      route: () => "none", paneKeyAbsent: () => claudePaneKeyAbsent("win32", environment, "could-not-check") }), refused);
    assert.equal(commands.length, refused ? 1 : 0);
  }
  assert.equal(claudePaneKeyAbsent("darwin", {}, "could-not-check"), false);
});

void test("only a machine on its own Claude login is asked about the first start", async () => {
  const { claudeStopsAtFirstStart } = await import("../src/launch-models.ts");
  for (const ownSignIn of [true, false]) {
    let reads = 0;
    assert.equal(await claudeStopsAtFirstStart(ownSignIn, () => { reads++; return Promise.resolve(true); }), ownSignIn);
    assert.equal(reads, ownSignIn ? 1 : 0);
  }
});

void test("an unreadable Codex version preserves Claude's confirmed presence", async () => {
  const probes = await import("../src/launch-models.ts");
  const optionsFor = (code: number) => ({ platform: "darwin" as const, resolveCli: fixtureAgentResolution, run: (command: string) => Promise.resolve(basename(command) === "claude"
    ? { kind: "exited" as const, code, stdout: "claude 1.2.3" } : { kind: "expired" as const }) });
  for (const [code, claude] of [[0, "present"], [127, "missing"]] as const) assert.deepEqual(await probeAgentCliPresence(optionsFor(code)), { claude });
  assert.equal(await probes.probeAgentCliKindPresence("claude", optionsFor(0)), "present");
  assert.equal(await probes.probeAgentCliKindPresence("codex", optionsFor(0)), undefined);
});

void test("connector probes run Codex from the login shell PATH", { skip: process.platform === "win32" }, async context => {
  const home = await mkdtemp(join(tmpdir(), "connector-agent-cli-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const responses = { "--version": "codex-cli 0.171.0", "login status": "Logged in using ChatGPT", "debug models": '{"models":[]}' };
  const { environment } = await loginShellAgent(home, "codex",
    `const args = process.argv.slice(2).join(" "); (args === "login status" ? console.error : console.log)(${JSON.stringify(responses)}[args]);`);
  const options = { env: environment, timer: new ManualTimer(), now: () => 0 };
  for (const [name, read, expected] of [
    ["version", () => readAgentVersion("codex", options), { status: "read", value: { version: "0.171.0" } }],
    ["sign-in", () => readAgentSignIn("codex", options), { reading: "signed-in" }],
    ["catalog", codexCatalogRunner(options), { kind: "output", stdout: responses["debug models"] + "\n" }],
  ] as const) {
    await context.test(name, async () => assert.deepEqual(await awaitWithDeadline<unknown>(read(), name, CONNECTOR_TEST_HANG_CEILING_MILLISECONDS), expected));
  }
});

void test("the captured catalog yields each model's effort levels, hidden models too", () => {
  const stdout = capturedCatalog("mac-efforts");
  const efforts = new Map(parseCodexEfforts(stdout)?.map((entry) => [entry.model, entry.efforts]));
  assert.deepEqual(efforts.get("gpt-6-astra"), ["low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(efforts.get("gpt-6-luna"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(efforts.get("gpt-5.5"), ["low", "medium", "high", "xhigh"]);
  const catalog = JSON.parse(stdout) as { models: Array<{ slug: string; supported_reasoning_levels?: unknown }> };
  delete catalog.models.find((model) => model.slug === "gpt-6-luna")?.supported_reasoning_levels;
  const without = parseCodexEfforts(JSON.stringify(catalog))?.map((entry) => entry.model);
  assert.ok(without?.includes("gpt-6-astra") === true && !without.includes("gpt-6-luna"));
});

void test("a catalog with names but no effort levels keeps the last levels and says so", async () => {
  const listed = { slug: "gpt-6-luna", visibility: "list", priority: 1 };
  const outputs = [{ ...listed, supported_reasoning_levels: [{ effort: "low" }] }, listed];
  const diagnostics: string[] = [];
  const probe = new LaunchModelProbe({
    runCodex: () => Promise.resolve({ kind: "output", stdout: JSON.stringify({ models: [outputs.shift()] }) }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  await probe.refresh();
  await probe.refresh();
  assert.deepEqual(probe.codexEfforts(), [{ model: "gpt-6-luna", efforts: ["low"] }]);
  assert.deepEqual(diagnostics, ["codex debug models named no effort levels; keeping the last codex effort levels"]);
});

void test("muse models are listed once the gateway serves them, and absent while it does not", async () => {
  const timer = new ManualTimer();
  const answers = [undefined, new Error("closed"), new Error("closed"), ["muse-spark-1.3"]];
  const diagnostics: string[] = [];
  const probe = new LaunchModelProbe({
    agyRefreshTimer: timer,
    readMuse: () => {
      const answer = answers.shift();
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    runCodex: () => Promise.resolve({ kind: "output", stdout: capturedCatalog("windows") }),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    assert.equal(probe.reading().muse, undefined);
    await setImmediate();
    assert.equal(probe.reading().muse, undefined);
    assert.equal(answers.length, 3);
    for (const left of [2, 1]) {
      timer.runDelay(60_000);
      probe.reading();
      await setImmediate();
      assert.equal(answers.length, left);
    }
    assert.deepEqual(diagnostics, ["Muse models unavailable (closed); Muse launch list absent"]);
    timer.runDelay(60_000);
    probe.reading();
    await setImmediate();
    assert.deepEqual(probe.reading().muse, ["muse-spark-1.3"]);
    assert.equal(timer.countDelay(agyIntervalMs), 1);
  } finally {
    probe.stop();
  }
  assert.equal(timer.countDelay(agyIntervalMs), 0);
});

void test("the Muse skills runner runs muse skills list and returns its output", async () => {
  const { museSkillsRunner } = await import("../src/launch-models.ts");
  const calls: { command: string; args: readonly string[]; shell: boolean }[] = [];
  const run = museSkillsRunner({
    platform: "linux",
    run: (command, args, shell) => {
      calls.push({ command, args, shell });
      return Promise.resolve({ kind: "exited" as const, code: 0, stdout: "{\"skills\":[]}" });
    },
    onDiagnostic: () => undefined,
  });
  assert.deepEqual(await run(), { kind: "output", stdout: "{\"skills\":[]}" });
  assert.deepEqual(calls, [{ command: "muse", args: ["skills", "list", "--source", "all", "--json"], shell: false }]);
});

void test("gemini-helium leads the reported Gemini catalog only when the gateway offers it and agy is present", async () => {
  const timer = new ManualTimer();
  const capture = readFileSync(new URL("./fixtures/agy-models.tsv", import.meta.url), "utf8");
  const expectedAgyCatalog = [
    "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
    "gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-low",
    "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
    "gemini-4-argon-high", "gemini-4-argon-medium", "gemini-4-argon-low",
    "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low",
    "gemini-3.7-flash-high", "gemini-3.7-flash-medium", "gemini-3.7-flash-low",
    "gemini-3.6-flash-high", "gemini-3.6-flash-medium", "gemini-3.6-flash-low",
    "gemini-3.1-pro-high", "gemini-3.1-pro-low",
  ];
  const expectedGatewayCatalog = [
    "gemini-helium",
    "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
    "gemini-4-hydrogen", "gemini-3.8-flash",
  ];
  let offersHelium = true;
  const responses = [
    { kind: "exited", code: 0, stdout: capture },
    { kind: "exited", code: 0, stdout: `${capture}\ngemini-helium\tGemini Helium\n` },
    { kind: "spawn-error", code: "ENOENT", message: "spawn agy ENOENT" },
  ] as const;
  const pending = [...responses];
  const probe = new LaunchModelProbe({
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "missing", reason: "test" }),
    agy: {
      platform: "linux",
      run: () => Promise.resolve(pending.shift() ?? responses[2]),
    },
    geminiOffersHelium: () => offersHelium,
    onDiagnostic: () => undefined,
  });
  try {
    await probe.refresh();
    assert.deepEqual(probe.reading().gemini, expectedGatewayCatalog);
    assert.deepEqual(await probe.freshGeminiModels(), expectedAgyCatalog);

    offersHelium = false;
    assert.deepEqual(probe.reading().gemini, expectedAgyCatalog);
    assert.equal(probe.reading().gemini?.includes("gemini-helium"), false);

    offersHelium = true;
    timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.deepEqual(probe.reading().gemini, expectedGatewayCatalog);

    timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.equal(probe.reading().gemini, undefined);
  } finally {
    probe.stop();
  }
});

void test("geminiGatewayOffersHelium requires both a gateway start route and a configured Gemini gateway report", async () => {
  const { geminiGatewayOffersHelium } = await import("../src/launch-models.ts");
  const configured = { route: "configured", label: "Gemini gateway" } as const;
  const unusable = { route: "unusable", reason: "missing-route-key" } as const;
  assert.equal(geminiGatewayOffersHelium({ route: "gateway" }, configured), true);
  assert.equal(geminiGatewayOffersHelium({ route: "own-sign-in" }, configured), false);
  assert.equal(geminiGatewayOffersHelium({ route: "refused", reason: "record-unreadable" }, configured), false);
  assert.equal(geminiGatewayOffersHelium({ route: "gateway" }, unusable), false);
  assert.equal(geminiGatewayOffersHelium({ route: "gateway" }, undefined), false);
});

async function readGeminiRoutes(probe: LaunchModelProbe) {
  probe.geminiRouteModels();
  await Promise.resolve();
  await Promise.resolve();
  return probe.geminiRouteModels();
}

void test("geminiRouteModels reports both routes separately and leaves only a failed route out", async () => {
  const timer = new ManualTimer();
  const agyCapture = "gemini-4-neon-high\tNeon High\ngemini-4-carbon-high\tCarbon High\n";
  let agyOk = true;
  let gatewayOk = true;
  const probe = new LaunchModelProbe({
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "missing", reason: "test" }),
    agy: {
      platform: "linux",
      run: () => Promise.resolve(agyOk
        ? { kind: "exited", code: 0, stdout: agyCapture }
        : { kind: "spawn-error", code: "ENOENT", message: "spawn agy ENOENT" }),
    },
    readGeminiGateway: () => gatewayOk
      ? Promise.resolve(["gemini-4-neon-high", "gemini-helium"])
      : Promise.reject(new Error("gateway down")),
    geminiOffersHelium: () => false,
    onDiagnostic: () => undefined,
  });
  const expireAll = (): void => {
    const agyCount = timer.countDelay(agyIntervalMs);
    for (let index = 0; index < agyCount; index++) timer.runDelay(agyIntervalMs);
    const retryCount = timer.countDelay(60_000);
    for (let index = 0; index < retryCount; index++) timer.runDelay(60_000);
  };
  try {
    await probe.refresh();
    assert.deepEqual(probe.reading().gemini, ["gemini-4-neon-high", "gemini-4-carbon-high"]);
    assert.deepEqual(await readGeminiRoutes(probe), {
      gateway: ["gemini-helium", "gemini-4-neon-high"],
      "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"],
    });
    gatewayOk = false;
    expireAll();
    await probe.refresh();
    assert.deepEqual(await readGeminiRoutes(probe), { "own-login": ["gemini-4-neon-high", "gemini-4-carbon-high"] });
    gatewayOk = true;
    agyOk = false;
    expireAll();
    await probe.refresh();
    assert.deepEqual(await readGeminiRoutes(probe), { gateway: ["gemini-helium", "gemini-4-neon-high"] });
    gatewayOk = false;
    expireAll();
    await probe.refresh();
    assert.equal(await readGeminiRoutes(probe), undefined);
  } finally {
    probe.stop();
  }
});

void test("geminiRouteModels filters gateway models against agy when read and keeps them whole when agy is unread", async () => {
  const timer = new ManualTimer();
  let agyOk = true;
  const probe = new LaunchModelProbe({
    agyRefreshTimer: timer,
    runCodex: () => Promise.resolve({ kind: "missing", reason: "test" }),
    agy: {
      platform: "linux",
      run: () => Promise.resolve(agyOk
        ? { kind: "exited", code: 0, stdout: "gemini-4-neon-high\tNeon High\ngemini-4-hydrogen-high\tHydrogen High\n" }
        : { kind: "spawn-error", code: "ENOENT", message: "spawn agy ENOENT" }),
    },
    readGeminiGateway: () => Promise.resolve(["gemini-4-neon-high", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-helium"]),
    geminiOffersHelium: () => false,
    onDiagnostic: () => undefined,
  });
  try {
    await probe.refresh();
    assert.deepEqual(await readGeminiRoutes(probe), {
      gateway: ["gemini-helium", "gemini-4-neon-high", "gemini-4-hydrogen"],
      "own-login": ["gemini-4-neon-high", "gemini-4-hydrogen-high"],
    });
    agyOk = false;
    const agyCount = timer.countDelay(agyIntervalMs);
    for (let index = 0; index < agyCount; index++) timer.runDelay(agyIntervalMs);
    await probe.refresh();
    assert.deepEqual(await readGeminiRoutes(probe), {
      gateway: ["gemini-helium", "gemini-4-neon-high", "gemini-4-hydrogen", "gemini-3.8-flash"],
    });
  } finally {
    probe.stop();
  }
});

void test("refresh does not ask the Gemini gateway before reading or geminiRouteModels runs", async () => {
  let gatewayCalls = 0;
  const probe = new LaunchModelProbe({
    agyRefreshTimer: new ManualTimer(),
    runCodex: () => Promise.resolve({ kind: "missing", reason: "test" }),
    readGeminiGateway: () => {
      gatewayCalls++;
      return Promise.resolve(["gemini-helium"]);
    },
    onDiagnostic: () => undefined,
  });
  try {
    await probe.refresh();
    assert.equal(gatewayCalls, 0);
    probe.geminiRouteModels();
    await Promise.resolve();
    assert.equal(gatewayCalls, 1);
  } finally {
    probe.stop();
  }
});
