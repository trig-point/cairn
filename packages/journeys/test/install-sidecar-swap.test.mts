#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { serviceLogCommand } from "@cairn/host-service";
import { writeAccessFile } from "../support/install-access.mts";
import { FIXTURE_EMAIL } from "../support/install-fixture-identity.mts";
import { SWAP_RECORD, afterRecord, applyFixtureOperator, configDrift, copyArguments, readSwapLane, forbiddenOutput, launchdDefinition, launchdJobGone, lineCollector, streamLines, matchingProcesses, recoverSwap, recoverSwapAtStageEntry, rejoinedReply, restoreProblems, sidecarProcessNeedles, swapConfig, windowsLauncherDefinition, withStageRecovery, writeSwapRecord, type SwapHost, type SwapRecord } from "../support/install-sidecar-swap.mts";

type Machine = { running: boolean; enabled: boolean; fixture: number[]; markerVisible: boolean; lanes: string[]; rejoinFailures?: number; stopFails?: boolean; startFails?: boolean; processes?: number };

/** A machine where the service and the copy are plain fields; the copy is found by its marker, or by the record's saved PID. */
function fakeHost(state: Machine) {
  const calls: string[] = [];
  const done = (action: () => void) => { action(); return Promise.resolve(); };
  const host: SwapHost = {
    snapshot: () => Promise.resolve({ definitionHash: "same", enabled: state.enabled, running: state.running, ...(state.processes === undefined ? {} : { processes: state.processes }) }),
    stopService: () => state.stopFails ? Promise.reject(new Error("Sidecar task stop failed")) : done(() => { calls.push("stop"); state.running = false; state.enabled = false; if (state.processes !== undefined) state.processes = 0; }),
    startService: () => state.startFails ? Promise.reject(new Error("Sidecar task start failed")) : done(() => { calls.push("start"); if (!state.running && state.processes !== undefined) state.processes = 1; state.running = true; state.enabled = true; }),
    fixtureProcesses: (record: SwapRecord) => Promise.resolve(state.fixture.filter(pid => state.markerVisible || pid === record.fixture?.pid)),
    killTree: (pids) => done(() => { calls.push(`kill ${pids.join(",")}`); state.fixture = state.fixture.filter(pid => !pids.includes(pid)); }),
    rejoined: (port) => {
      if (!state.running || !state.enabled || state.processes === 0) return Promise.reject(new Error("rejoin before the service runs"));
      if ((state.rejoinFailures ?? 0) > 0) { state.rejoinFailures! -= 1; return Promise.reject(new Error("connector did not rejoin")); }
      return done(() => calls.push(`rejoined ${port}`));
    },
    removeLane: (_port, name) => done(() => { calls.push(`remove ${name}`); state.lanes = state.lanes.filter(lane => lane !== name); }),
  };
  return { host, calls };
}

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "swap-test-")), directory = join(root, "swap-private");
  await mkdir(directory);
  return { root, directory, path: join(root, SWAP_RECORD) };
}
const machine = (fields: Partial<Machine>): Machine => ({ running: false, enabled: false, fixture: [], markerVisible: true, lanes: [], ...fields });

void test("recovery restores the service from every point the swap record is written, and a second run finds nothing", async () => {
  const points: { name: string; record: Partial<SwapRecord>; machine: Machine; expected: string[] }[] = [
    { name: "marked, service still running", record: { phase: "marked" }, machine: machine({ running: true, enabled: true }), expected: ["rejoined 8420"] },
    { name: "marked, task disabled before its stop", record: { phase: "marked" }, machine: machine({ running: true, enabled: false }), expected: ["start", "rejoined 8420"] },
    { name: "stopped, no copy yet", record: { phase: "stopped" }, machine: machine({}), expected: ["start", "rejoined 8420"] },
    { name: "copy started before its PID was saved", record: { phase: "stopped" }, machine: machine({ fixture: [4100, 4101] }), expected: ["kill 4100,4101", "start", "rejoined 8420"] },
    { name: "copy found only by its saved PID", record: { phase: "launched", fixture: { pid: 4100, started: "t0" } }, machine: machine({ fixture: [4100], markerVisible: false }), expected: ["kill 4100", "start", "rejoined 8420"] },
    { name: "after a lane pane starts", record: { phase: "launched", fixture: { pid: 4100, started: "t0" }, lanes: ["swap-lane-a"] }, machine: machine({ fixture: [4100], lanes: ["swap-lane-a"] }), expected: ["kill 4100", "start", "rejoined 8420", "remove swap-lane-a"] },
    { name: "task left Running with no sidecar process", record: { phase: "launched", fixture: { pid: 4100, started: "t0" } }, machine: machine({ running: true, enabled: true, processes: 0, fixture: [4100] }), expected: ["kill 4100", "stop", "start", "rejoined 8420"] },
  ];
  for (const point of points) {
    const { root, directory, path } = await scratch();
    try {
      await writeSwapRecord(path, { version: 1, marker: "m", phase: "marked", directory, port: 51000, lanes: [], ...point.record });
      const { host, calls } = fakeHost(point.machine);
      assert.equal(await recoverSwap(path, host, 8420), "recovered", point.name);
      assert.deepEqual(calls, point.expected, point.name);
      assert.deepEqual({ running: point.machine.running, enabled: point.machine.enabled, fixture: point.machine.fixture, lanes: point.machine.lanes }, { running: true, enabled: true, fixture: [], lanes: [] }, point.name);
      assert.equal(existsSync(path) || existsSync(directory), false, point.name);
      assert.equal(await recoverSwap(path, host, 8420), "none", point.name);
      assert.deepEqual(calls, point.expected, `${point.name}: second run touched the machine`);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

const SETUP_EMAIL = `setup-${FIXTURE_EMAIL}`;

async function installedOperator(operatorEmail: string, cloudflare: object | undefined) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "swap-operator-"))), configPath = join(root, "config", "config.json"), answersFile = join(root, "answers.json");
  const base = buildInstallConfig({ role: "host", nodeId: "fixture", environment: { HOME: root }, ports: { sidecar: 8420, uplink: 8421 }, browserOrigin: "https://localhost", tunnelName: "fixture" });
  const config = { ...base, sidecar: { ...base.sidecar, authToken: "fixture-only-token", access: { teamDomain: ["fixture", "cloudflareaccess", "com"].join("."), audienceTag: "abcd".repeat(16), operatorEmail } } };
  await writeAccessFile(configPath, config, false);
  await writeFile(answersFile, JSON.stringify({ answers: { cloudflare } }));
  const text = await readFile(configPath, "utf8"), { host, calls } = fakeHost(machine({ running: true, enabled: true }));
  return { root, configPath, text, calls, apply: () => applyFixtureOperator(root, host, { config: config as Parameters<typeof applyFixtureOperator>[2]["config"], text, configPath }, join(root, SWAP_RECORD), answersFile) };
}

void test("the operator email setup wrote from the run's answers is replaced with the test email", async () => {
  const installed = await installedOperator(SETUP_EMAIL, { allowedEmail: ` ${SETUP_EMAIL} ` });
  try {
    await installed.apply();
    const written = JSON.parse(await readFile(installed.configPath, "utf8")) as { sidecar: { access: { operatorEmail: string } } };
    assert.equal(written.sidecar.access.operatorEmail, FIXTURE_EMAIL);
    assert.deepEqual(installed.calls, ["stop", "start", "rejoined 8420"]);
  } finally { await rm(installed.root, { recursive: true, force: true }); }
});

void test("an operator email the run's answers do not name is refused and the config file is unchanged", async () => {
  await Promise.all([{ allowedEmail: SETUP_EMAIL }, {}, undefined].map(async cloudflare => {
    const installed = await installedOperator(`another-${FIXTURE_EMAIL}`, cloudflare);
    try {
      await assert.rejects(installed.apply(), /different operator configured/u, JSON.stringify(cloudflare));
      assert.equal(await readFile(installed.configPath, "utf8"), installed.text);
      assert.deepEqual(installed.calls, []);
    } finally { await rm(installed.root, { recursive: true, force: true }); }
  }));
});

void test("a stage entry with no swap record reads no config", async () => {
  const { root } = await scratch();
  try {
    let built = 0;
    const options = () => { built += 1; throw new Error("Infrastructure skip: missing XDG_CONFIG_HOME"); };
    assert.equal(await recoverSwapAtStageEntry("inventory", root, options), "none");
    assert.equal(built, 0);
    await writeSwapRecord(join(root, SWAP_RECORD), { version: 1, marker: "m", phase: "marked", directory: join(root, "swap-private"), port: 51000, lanes: [] });
    await assert.rejects(recoverSwapAtStageEntry("reinstall", root, options), /missing XDG_CONFIG_HOME/u);
    assert.equal(built, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a recovery cut short keeps the record and its private folder, and the rerun finishes the job", async () => {
  const { root, directory, path } = await scratch();
  try {
    await writeSwapRecord(path, { version: 1, marker: "m", phase: "launched", directory, port: 51000, fixture: { pid: 4100, started: "t0" }, lanes: ["swap-lane-a"] });
    const state = machine({ fixture: [4100], lanes: ["swap-lane-a"], rejoinFailures: 1 });
    const { host, calls } = fakeHost(state);
    await assert.rejects(recoverSwap(path, host, 8420), /connector did not rejoin/u);
    assert.equal(existsSync(path) && existsSync(directory), true);
    assert.equal(await recoverSwap(path, host, 8420), "recovered");
    assert.deepEqual(calls, ["kill 4100", "start", "rejoined 8420", "remove swap-lane-a"]);
    assert.equal(existsSync(path) || existsSync(directory), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a failure after the record is written frees the reserved port and restores the service, keeping every error", async () => {
  for (const startFails of [false, true]) {
    const { root, directory, path } = await scratch();
    const server = createServer();
    try {
      server.listen({ port: 0, host: "127.0.0.1" });
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      const release = () => new Promise<void>(resolve => { if (server.listening) server.close(() => resolve()); else resolve(); });
      const state = machine({ running: true, enabled: true, stopFails: true, startFails });
      state.enabled = false; // the stop got as far as disabling the task
      const { host, calls } = fakeHost(state);
      const swap = afterRecord(path, host, 8420, release, async () => {
        await writeSwapRecord(path, { version: 1, marker: "m", phase: "marked", directory, port, lanes: [] });
        await host.stopService();
      });
      if (startFails) {
        const error = await swap.then(() => undefined, (failure: unknown) => failure);
        assert.ok(error instanceof AggregateError, String(error));
        assert.deepEqual(error.errors.map(item => (item as Error).message), ["Sidecar task stop failed", "Sidecar task start failed"]);
        assert.match(error.message, /Sidecar task stop failed; recovery: Sidecar task start failed/u);
      } else {
        await assert.rejects(swap, /Sidecar task stop failed/u);
        assert.deepEqual(calls, ["start", "rejoined 8420"]);
        assert.equal(existsSync(path), false);
      }
      const probe = createServer();
      probe.listen({ port, host: "127.0.0.1" });
      await once(probe, "listening");
      await new Promise<void>(resolve => probe.close(() => resolve()));
    } finally { if (server.listening) server.close(); await rm(root, { recursive: true, force: true }); }
  }
});

void test("cleanup stages run when stage-entry recovery fails, other stages do not, and the recovery error still fails the stage", async () => {
  const recover = () => Promise.reject(new Error("recovery failed"));
  for (const [stage, ran] of [["restore", true], ["uninstall", true], ["browser", false], ["reinstall", false]] as const) {
    let worked = false;
    await assert.rejects(withStageRecovery(stage, recover, () => { worked = true; return Promise.resolve(); }), /recovery failed/u, stage);
    assert.equal(worked, ran, stage);
  }
  const [reinstall, uninstall] = ["reinstall", "uninstall"] as const;
  assert.equal(await withStageRecovery(reinstall, () => Promise.resolve("none"), () => Promise.resolve("ran")), "ran");
  const failed: unknown = await withStageRecovery(uninstall, recover, () => Promise.reject(new Error("uninstall failed"))).then(() => undefined, (error: unknown) => error);
  assert.ok(failed instanceof AggregateError);
  assert.match(failed.message, /uninstall failed; recovery: recovery failed/u);
});

void test("the restore proof reports a changed definition, a changed config and an unreadable tunnel config", async () => {
  const { root } = await scratch();
  try {
    const configPath = join(root, "config.json"), tunnelPath = join(root, "cloudflared.yml");
    await writeFile(configPath, "{}\n");
    await writeFile(tunnelPath, "ingress:\n  - service: http://127.0.0.1:8420\n");
    const configHash = createHash("sha256").update("{}\n").digest("hex");
    const snapshot = (definitionHash: string) => ({ snapshot: () => Promise.resolve({ definitionHash, enabled: true, running: true }) });
    const before = { snapshot: { definitionHash: "a", enabled: true, running: true }, configHash };
    assert.deepEqual(await restoreProblems({ configPath, tunnelPath }, snapshot("a"), before, [51000]), []);
    assert.deepEqual(await restoreProblems({ configPath, tunnelPath }, snapshot("b"), before, [8420]), ["service cairn.sidecar definition changed", "port 8420 is in tunnel ingress"]);
    await writeFile(configPath, "{\"changed\":true}\n");
    assert.deepEqual(await restoreProblems({ configPath, tunnelPath: join(root, "missing.yml") }, snapshot("a"), before, [51000]),
      ["installed config changed", `tunnel config unreadable at ${join(root, "missing.yml")}`]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("the config copy may differ from the installed config only in the browser port and the pinned roster path", () => {
  const installed = { daemon: { nodeId: "replica" }, sidecar: { port: 8420, allowedOrigins: ["http://127.0.0.1"], authToken: "secret", fleet: { uplink: { port: 8422 } } } };
  const copy = swapConfig(installed, 51000, "/srv/cairn-home/.config/cairn/dispatch-roster.json");
  assert.equal(copy.sidecar.port, 51000);
  assert.equal(copy.fleet?.dispatchRosterPath, "/srv/cairn-home/.config/cairn/dispatch-roster.json");
  assert.equal(copy.sidecar.fleet?.uplink?.port, 8422);
  assert.deepEqual(configDrift(installed, copy, ["sidecar.port", "fleet.dispatchRosterPath"]), []);
  const moved = { ...copy, sidecar: { ...copy.sidecar, fleet: { uplink: { port: 9000 } } }, tunnel: { name: "other" } };
  assert.deepEqual(configDrift(installed, moved, ["sidecar.port", "fleet.dispatchRosterPath"]), ["sidecar.fleet.uplink.port", "tunnel.name"]);
});

void test("the Windows launcher yields its program, folder and variables over the runner's environment without NODE_OPTIONS in any case", () => {
  const launcher = ["# Launcher for the scheduled task cairn.sidecar", "$ErrorActionPreference = 'Continue'", "$env:PATH = 'C:\\Cairn\\tools\\node;C:\\Cairn\\bin;' + $env:PATH",
    "$env:XDG_CONFIG_HOME = 'C:\\Profiles\\runner\\.config'", "$env:CAIRN_NOTE = 'it''s quoted'", "$env:HOME = 'C:\\Profiles\\runner'", "$env:USERPROFILE = 'C:\\Profiles\\runner'",
    "Set-Location -LiteralPath 'C:\\Cairn\\release'", "$program = 'C:\\Cairn\\tools\\node\\node.exe'", "$programArguments = @('C:\\Cairn\\release\\packages\\sidecar\\dist\\bin.js')", "while ($true) {"].join("\r\n");
  const expected = { program: "C:\\Cairn\\tools\\node\\node.exe", arguments: ["C:\\Cairn\\release\\packages\\sidecar\\dist\\bin.js"], workingDirectory: "C:\\Cairn\\release",
    environment: { TEMP: "C:\\Temp", PATH: "C:\\Cairn\\tools\\node;C:\\Cairn\\bin;C:\\Windows", XDG_CONFIG_HOME: "C:\\Profiles\\runner\\.config", CAIRN_NOTE: "it's quoted", HOME: "C:\\Profiles\\runner", USERPROFILE: "C:\\Profiles\\runner" } };
  for (const name of ["NODE_OPTIONS", "Node_Options"]) assert.deepEqual(windowsLauncherDefinition(launcher, { Path: "C:\\Windows", [name]: "--inspect", TEMP: "C:\\Temp" }), expected, name);
  assert.throws(() => windowsLauncherDefinition(launcher.replace(/^\$program = .*$/mu, ""), {}), /no readable program/u);
});

const launchdPlist = (words: readonly unknown[]) => ({ ProgramArguments: words, WorkingDirectory: "/srv/cairn-home", EnvironmentVariables: { HOME: "/srv/cairn-home" } });
const NODE = "/opt/cairn/node/bin/node", ENTRY = "/opt/cairn/release/packages/sidecar/dist/bin.js";
const WRITER_NODE = "/opt/cairn/writer/bin/node";
const logged = (entry: string) => serviceLogCommand(WRITER_NODE, "/srv/cairn-home/logs/sidecar.log", [NODE, entry]);

void test("a launchd definition is read as the sidecar's program and entry, with or without the log writer", () => {
  for (const [name, words] of [["plain", [NODE, ENTRY]], ["logged", logged(ENTRY)]] as const) {
    const { program, arguments: entries } = launchdDefinition(launchdPlist(words));
    assert.deepEqual({ program, entries }, { program: NODE, entries: [ENTRY] }, name);
  }
});

void test("a launchd definition that runs another entry is refused", () => {
  const other = "/opt/cairn/release/other.js", command = logged(ENTRY);
  for (const [name, words] of [["plain", [NODE, other]], ["logged", logged(other)], ["altered log writer", command.with(3, `${command[3]} `)], ["a word that is not a string", [7, ...command.slice(1)]]] as const) {
    assert.throws(() => launchdDefinition(launchdPlist(words)), /no readable program/u, name);
  }
});

void test("copy output split across chunks is checked whole, and reload, revoke and join lines are reported", () => {
  const lines: string[] = [];
  const collector = lineCollector(line => lines.push(line));
  for (const chunk of ["fleet registry reload ", "started\nherdr feed cycle 1 failed\nsec", "ret\n2026-11-25T00:00:01.000Z join recorded requestId=r1 comparisonValue=c nodeId=n\nMember revoke lock-busy"]) collector.push(chunk);
  collector.flush();
  assert.deepEqual(lines, ["fleet registry reload started", "herdr feed cycle 1 failed", "secret", "2026-11-25T00:00:01.000Z join recorded requestId=r1 comparisonValue=c nodeId=n", "Member revoke lock-busy"]);
  assert.deepEqual(forbiddenOutput(lines), ["fleet registry reload started", "2026-11-25T00:00:01.000Z join recorded requestId=r1 comparisonValue=c nodeId=n", "Member revoke lock-busy"]);
});

void test("each stream keeps its own partial line, secrets are redacted, and reload results and refusals are reported", () => {
  const lines: string[] = [];
  const output = streamLines(["tok-1"], line => lines.push(line));
  output.stdout("fleet registry generation 3 applied ");
  output.stderr("fleet registry reload request refused: bad tok-1\n");
  output.stdout("(added 0, removed 0, rotated 0)\nherdr feed cycle 1 failed");
  output.flush();
  assert.deepEqual(forbiddenOutput(lines), ["fleet registry reload request refused: bad [REDACTED]", "fleet registry generation 3 applied (added 0, removed 0, rotated 0)"]);
  assert.deepEqual(lines.at(-1), "herdr feed cycle 1 failed");
});

void test("only launchctl's not-found reply means the sidecar job is gone", () => {
  assert.equal(launchdJobGone({ code: 113, output: "Bad request.\nCould not find service \"cairn.sidecar\" in domain for user gui: 501\n" }), true);
  assert.equal(launchdJobGone({ code: 0, output: "gui/501/cairn.sidecar = {\n\tstate = running\n}" }), false);
  assert.throws(() => launchdJobGone({ code: 1, output: "Operation not permitted" }), /launchctl print failed \(exit 1\): Operation not permitted/u);
});

void test("only a directory probe answered with a path counts as a rejoin", () => {
  const reply = (fields: object) => ({ requestId: "r", nodeId: "n", type: ["directory", "resolved"].join("."), ...fields }) as unknown as ServerMessage;
  assert.equal(rejoinedReply(reply({ relativePath: "." })), true);
  assert.equal(rejoinedReply(reply({ reason: "invalid" })), false);
  assert.equal(rejoinedReply(reply({ type: "error", code: "x", message: "m" })), false);
});

void test("the process search ignores the querying process and case, and skips excluded command lines", () => {
  const rows = ["  700 powershell.exe -Command Get-CimInstance cairn-swap-ABC", "  812 C:\\Cairn\\node.exe --title=cairn-swap-abc C:\\Cairn\\release\\packages\\sidecar\\dist\\bin.js",
    "  813 C:\\Cairn\\node.exe C:\\CAIRN\\release\\packages\\sidecar\\dist\\bin.js", "  900 explorer.exe"].join("\r\n");
  assert.deepEqual(matchingProcesses(rows, "cairn-swap-abc", { self: 700 }), [812]);
  assert.deepEqual(matchingProcesses(rows, "C:\\Cairn\\release\\packages\\sidecar\\dist\\bin.js", { self: 700, except: "cairn-swap-" }), [813]);
});

void test("the process search finds configured and resolved Windows entries and lists each PID once", () => {
  const configured = String.raw`C:\Cairn\tools\releases\current\packages\sidecar\dist\bin.js`;
  const resolved = String.raw`C:\Cairn\tools\releases\cairn-c492dcbae9f0909745ddb412985e0cc765e7fcd2\packages\sidecar\dist\bin.js`;
  const node = String.raw`"C:\Cairn\tools\node\node.exe"`;
  const rows = [
    `8852 ${node} ${resolved}`,
    `8853 ${node} ${configured}`,
    `8854 ${node} ${configured} ${resolved}`,
  ].join("\r\n");
  assert.deepEqual(matchingProcesses(rows, [configured, resolved, configured]), [8852, 8853, 8854]);
});

void test("the Windows sidecar lookup follows a repointed release junction and excludes the swap fixture", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "swap-test-"));
  try {
    const releases = join(root, "releases"), current = join(releases, "current");
    const sidecarDir = join("packages", "sidecar", "dist");
    const entry = join(current, sidecarDir, "bin.js");
    const firstRelease = join(releases, `cairn-${"a".repeat(40)}`);
    const nextRelease = join(releases, `cairn-${"b".repeat(40)}`);
    for (const release of [firstRelease, nextRelease]) {
      await mkdir(join(release, sidecarDir), { recursive: true });
      await writeFile(join(release, sidecarDir, "bin.js"), "");
    }
    await symlink(firstRelease, current, "junction");
    const firstEntry = join(firstRelease, sidecarDir, "bin.js");
    assert.deepEqual(await sidecarProcessNeedles(entry), [entry, firstEntry]);
    assert.deepEqual(await sidecarProcessNeedles(firstEntry), [firstEntry]);

    await rm(current);
    await symlink(nextRelease, current, "junction");
    const nextEntry = join(nextRelease, sidecarDir, "bin.js");
    const rows = [
      `8852 node.exe "${nextEntry}"`,
      `8853 node.exe --title=cairn-swap-fixture "${entry}"`,
      `8854 powershell.exe -Command "${nextEntry}"`,
      `8855 node.exe "${firstEntry}"`,
    ].join("\r\n");
    assert.deepEqual(matchingProcesses(rows, await sidecarProcessNeedles(entry), { self: 8854, except: "cairn-swap-" }), [8852]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a missing sidecar entry keeps its configured process needle", async () => {
  const root = await mkdtemp(join(tmpdir(), "swap-test-"));
  try {
    const entry = join(root, "missing", "bin.js");
    assert.deepEqual(await sidecarProcessNeedles(entry), [entry]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("the copy's Node flags go after the run marker and before the program, which stays last", () => {
  const program = String.raw`C:\Cairn\packages\sidecar\dist\bin.js`;
  assert.deepEqual(copyArguments(["--max-old-space-size=512", program], "m1", ["--import", "file:///C:/swap/fixture-preload.mjs"]),
    ["--title=cairn-swap-m1", "--max-old-space-size=512", "--import", "file:///C:/swap/fixture-preload.mjs", program]);
});

void test("recovery reads a recorded lane from its latest message: gone after starting or after a session is gone, not still starting", () => {
  const state = (sessionId: string | null, occurrenceId = "o1") => ({ type: ["agent", "state"].join("."), nodeId: "n", name: "lane", agentId: "a1", occurrenceId, paneId: "p1", sessionId }) as unknown as ServerMessage;
  const gone = (occurrenceId = "o1") => ({ type: ["agent", "gone"].join("."), nodeId: "n", agentId: "a1", occurrenceId, paneId: "p1", sessionId: null, reason: "pane-closed" }) as unknown as ServerMessage;
  const status = (messages: ServerMessage[]) => readSwapLane(messages, "n", "lane").status;
  // Closed before a session, an older session then a closed restart, and a running lane that closed are all gone.
  assert.deepEqual([[], [state(null)], [state(null), state("s1")], [state(null), gone()], [state("s1"), state(null, "o2"), gone("o2")], [state("s1"), gone()]].map(status),
    ["absent", "starting", "running", "gone", "gone", "gone"]);
});
