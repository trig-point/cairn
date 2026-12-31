import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { resolveCorpusSyncPaths } from "@cairn/contract/config";
import { LEGACY_SNAPSHOT_PRODUCER_LABEL, resolveSnapshotProducerPaths, SNAPSHOT_PRODUCER_LABEL } from "@cairn/contract/install-config";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { fixtureNodeProgram, treeBytes, deadSocket, liveSocket, SOCKET_FIXTURE_PARENT } from "./host-install-fixture.mts";
import { GATEWAY_RESTART_SERVICE_NAME, GATEWAY_RESTART_WORKER, launcherArgumentsLine, ROLE_MOVE_SERVICE_NAME, roleMoveServiceSpec, roleMoveServiceTarget, serviceName, type ServiceTarget } from "@cairn/host-service";
import { openProgramRun, resolveProgramRunPath, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { markSnapshotKey } from "../src/snapshot-key-marker.ts";
import * as uninstallServices from "../src/uninstall-services.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/herdr-signing/mac-tools.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-plan.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/uninstall-bootstrap.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { request, type Fixture, sandbox, uninstallContext, uninstall, put, windowsServices, taskReading, herdrSockets, fakeSigningTools } from "./support/uninstall-fixture.mts";

void test("CAI-2433 A1: stop failure disables the owned task, reports running state and permits retry", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  windows.control.failedStop = "cairn.sidecar";
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  assert.match(await readFile(herdrConfig, "utf8"), /resume_agents_on_restore = false/u);
  // The install made Herdr's config to hold the setting off, so putting it back removes both files.
  const otherFiles = async () => Object.fromEntries(Object.entries(await treeBytes(fixture.root)).filter(([path]) => !path.startsWith(join("/config", "herdr", "config.toml"))));
  const before = await otherFiles();
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 1);
  assert.ok(windows.disabled.has("cairn.sidecar"));
  assert.equal(windows.running.size, 3);
  assert.deepEqual(await otherFiles(), before);
  await assert.rejects(readFile(herdrConfig), { code: "ENOENT" });
  const diagnostic = fixture.output.join("\n");
  assert.match(diagnostic, /Could not stop service cairn\.sidecar/u);
  delete windows.control.failedStop;
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0, fixture.output.join("\n"));
  assert.equal(windows.tasks.size, 0);
  assert.equal(windows.running.size, 0);
}));

void test("CAI-2433: recorded Windows tasks stop and disappear with owned files; a second run has nothing to remove", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  await Promise.all([fixture.paths.keyPath, `${fixture.paths.keyPath}.pub`].map((path) => rm(path)));
  await put(join(fixture.paths.corpusHome, "snapshots", "snapshot", "document.md"), "snapshot\n");
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0, fixture.output.join("\n"));
  assert.equal(fixture.output.some((line) => /corpus-sync|corpus-snapshot|deploy key|host line|known_hosts/u.test(line)), false, fixture.output.join("\n"));
  assert.equal(windows.tasks.size, 0);
  assert.equal(windows.running.size, 0);
  for (const path of [fixture.paths.configPath, fixture.paths.credentialPath, fixture.paths.recordPath,
    join(fixture.paths.corpusHome, "snapshots"), ...["herdr", "connector", "sidecar"].map((suffix) => join(fixture.paths.cairnState, "launchers", `cairn.${suffix}.ps1`))]) {
    await assert.rejects(readFile(path), { code: "ENOENT" });
  }
  const before = await treeBytes(fixture.root);
  for (const argumentsList of [["--yes"], []]) {
    fixture.output.length = 0;
    assert.equal(await runUninstallCommand(argumentsList, windows.context), 0, fixture.output.join("\n"));
    assert.deepEqual(await treeBytes(fixture.root), before);
    assert.ok(fixture.output.includes("Nothing to remove."));
    await assert.rejects(lstat(fixture.paths.logDirectory), { code: "ENOENT" });
  }
}));

void test("CAI-2719: a missing record keeps unowned services and config unchanged", async () => {
  for (const state of ["Windows task", "config"] as const) await sandbox(async (fixture) => {
    const windows = state === "Windows task" ? await windowsServices(fixture) : undefined;
    const context = windows?.context ?? uninstallContext(fixture);
    const config = await readFile(fixture.paths.configPath, "utf8");
    assert.equal(await runUninstallCommand(["--yes"], context), 0, state);
    fixture.output.length = 0;
    const diagnostic = "Left service cairn.sidecar:";
    if (windows !== undefined) {
      windows.tasks.set("cairn.sidecar", []);
      windows.running.add("cairn.sidecar");
    } else await put(fixture.paths.configPath, config);
    const before = await treeBytes(fixture.root);
    const loaded = [...fixture.launchctl.loaded];
    assert.equal(await runUninstallCommand(["--yes"], context), state === "config" ? 0 : 1, state);
    assert.deepEqual(await treeBytes(fixture.root), before, state);
    assert.deepEqual([...fixture.launchctl.loaded], loaded, state);
    if (windows !== undefined) {
      assert.deepEqual([...windows.tasks], [["cairn.sidecar", []]]);
      assert.deepEqual([...windows.running], ["cairn.sidecar"]);
    }
    assert.ok(fixture.output.some((line) => state === "config"
      ? line.startsWith(`Kept ${fixture.paths.configPath}:`) && line.includes("Remove it with:")
      : line.startsWith(diagnostic)), state);
    assert.ok(!fixture.output.includes("Nothing to remove."), state);
  });
});

void test("CAI-2719: Windows discovery cannot prove absence after errors or matching tasks", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  const before = await treeBytes(fixture.root);
  for (const outcome of ["error", "unreadable", "passed", "failed"] as const) {
    fixture.output.length = 0;
    const discoverWindowsTasks = () => {
      if (outcome === "error") return Promise.reject(new Error("task listing failed"));
      if (outcome === "passed") return Promise.resolve({ outcome, namePrefix: "cairn.", tasks: [taskReading("cairn.foreign")] });
      if (outcome === "failed") return Promise.resolve({ outcome, namePrefix: "cairn.", offences: [{ name: "cairn.foreign", taskPath: "\\", limit: "PT72H" }], message: "matching tasks" });
      return Promise.resolve({ outcome, namePrefix: "cairn", message: "task listing unreadable" });
    };
    assert.equal(await runUninstallCommand(["--yes"], { ...windows.context, discoverWindowsTasks }), 1, outcome);
    assert.deepEqual(await treeBytes(fixture.root), before, outcome);
    assert.equal(windows.tasks.size, 0, outcome);
    if (outcome === "passed" || outcome === "failed") assert.ok(fixture.output.some((line) => line.includes("cairn.foreign")), outcome);
    assert.ok(!fixture.output.includes("Nothing to remove."), outcome);
  }
}));

void test("CAI-2719 R2 fix: launchd listing parses the captured table and filters corpus-sync labels", async () => {
  const label = "org.example.cairn-corpus-sync.orphan-node";
  const runTool = (executable: string, argumentsList: readonly string[]) => {
    assert.equal(executable, "launchctl");
    assert.deepEqual(argumentsList, ["list"]);
    return Promise.resolve({ exitCode: 0, stdout: `PID\tStatus\tLabel\n-\t0\tcom.apple.SafariHistoryServiceAgent\n-\t-9\tcom.apple.progressd\n412\t0\t${label}\n`, stderr: "" });
  };
  assert.deepEqual(await uninstallServices.discoverLaunchdLabels("org.example.cairn-corpus-sync.", runTool), [label]);
});

for (const kind of ["installer"] as const) void test(`CAI-2719 R2: missing record names Windows ${kind} launcher`, async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  fixture.output.length = 0;
  const path = join(fixture.paths.cairnState, "launchers", "cairn.sidecar.ps1");
  await put(path, "leftover launcher\n");
  const before = await treeBytes(fixture.root);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  assert.ok(fixture.output.some((line) => line.includes(path)));
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.equal(windows.tasks.size, 0);
  assert.ok(!fixture.output.includes("Nothing to remove."));
}));

void test("Windows uninstall removes the recorded holder before deleting its launcher directory and preserves failed removals for retry", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const environment = { ...windows.context.environment, LOCALAPPDATA: join(fixture.root, "local"), SystemRoot: "C:\\Windows", USERPROFILE: "C:\\fixture" };
  const directory = join(environment.LOCALAPPDATA, "Cairn", "setup"), name = "cairn-wsl-holder";
  await windows.add(name, false, directory);
  await recordReceipt(environment, "win32", "setup", { kind: "windows-task", taskName: name }, "created");
  const definitions = windows.tasks.get(name)!, launcher = definitions[1]!.path, manager = windows.context.manager;
  const context = { ...windows.context, environment, manager: { ...manager,
    render: () => Promise.resolve({ status: "rendered" as const, name, definitions }),
    inspect: (target: ServiceTarget) => serviceName(target) === name && windows.tasks.has(name)
      ? readFile(launcher).then(() => manager.inspect(target)) : manager.inspect(target),
  } };
  windows.control.failedRemoval = name;
  assert.equal(await runUninstallCommand(["--yes"], context), 1);
  assert.equal(await readFile(launcher, "utf8"), definitions[1]!.text);
  delete windows.control.failedRemoval;
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.equal(windows.tasks.has(name), false);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
}));

void test("CAI-2719 R2: missing record ignores a running WSL holder and unrelated launcher files", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  fixture.output.length = 0;
  windows.inspected.length = 0;
  windows.tasks.set("cairn-wsl-holder", []);
  windows.running.add("cairn-wsl-holder");
  const leftovers = [join(fixture.paths.cairnState, "launchers", "unrecorded.ps1"), join(resolveCorpusSyncPaths(fixture.context.environment).stateDirectory, "services", "unrecorded.ps1")];
  for (const path of leftovers) await put(path, "unrelated\n");
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0, fixture.output.join("\n"));
  // Test contract corrected because: with every service proven absent, files left in Cairn's own launcher folders are now removed by name.
  for (const path of leftovers) await assert.rejects(readFile(path), { code: "ENOENT" });
  fixture.output.length = 0;
  const before = await treeBytes(fixture.root);
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0);
  assert.deepEqual(await treeBytes(fixture.root), before);
  assert.deepEqual([...windows.tasks], [["cairn-wsl-holder", []]]);
  assert.deepEqual([...windows.running], ["cairn-wsl-holder"]);
  assert.ok(fixture.output.includes("Nothing to remove."));
  assert.equal(windows.inspected.map(serviceName).includes("cairn-wsl-holder"), false);
  assert.equal(fixture.output.some((line) => line.includes("cairn-wsl-holder")), false);
}));

for (const state of ["foreign"] as const) void test(`CAI-2433: ${state} Windows task is reported and kept with its dependent files`, async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const name = "cairn.sidecar";
  windows.tasks.set(name, windows.tasks.get(name)!.map((definition) => ({ ...definition, text: "foreign definition" })));
  const kept = [fixture.paths.configPath, fixture.paths.credentialPath, fixture.paths.recordPath, join(fixture.paths.cairnState, "launchers", `${name}.ps1`)];
  const before = await Promise.all(kept.map((path) => readFile(path)));
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 1);
  assert.deepEqual(await Promise.all(kept.map((path) => readFile(path))), before);
  assert.ok(windows.running.has(name));
  assert.ok(windows.tasks.has(name));
  assert.ok(fixture.output.includes(`Left service ${name}: definition ownership unverified.`));
}));

void test("CAI-2433: a recorded Windows corpus sync task is removed while a live unrecorded task stays unchanged", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const sync = await windows.add(`cairn-corpus-sync-${request.nodeId}`, true);
  await windows.add(SNAPSHOT_PRODUCER_LABEL);
  await windows.save();
  const live = [{ path: "windows-task:\\cairn-live.sidecar", text: "live definition" }];
  windows.tasks.set("cairn-live.sidecar", live);
  windows.running.add("cairn-live.sidecar");
  assert.equal(await runUninstallCommand(["--yes"], windows.context), 0, fixture.output.join("\n"));
  assert.equal(windows.tasks.has(serviceName(sync)), false);
  assert.deepEqual([...windows.tasks], [["cairn-live.sidecar", live]]);
  assert.deepEqual([...windows.running], ["cairn-live.sidecar"]);
  assert.ok(fixture.output.includes(`Removed service ${serviceName(sync)}.`));
}));

void test("CAI-6033: after uninstall stops its Herdr it removes both dead Herdr sockets and keeps a live listener or any other entry", { skip: process.platform === "win32" ? "Unix socket files" : false }, async () => {
  await sandbox(async (fixture) => {
    const sockets = await herdrSockets(fixture.paths.configPath);
    for (const socket of sockets) await deadSocket(socket);
    const manager = fixture.launchctl.manager;
    const atHerdrRemoval: boolean[] = [];
    const remove = (async (target: Parameters<typeof manager.remove>[0], ...rest: unknown[]) => {
      if (target.kind === "launchd" && target.label === "cairn.herdr") for (const socket of sockets) atHerdrRemoval.push((await lstat(socket)).isSocket());
      return (manager.remove as (...args: unknown[]) => ReturnType<typeof manager.remove>)(target, ...rest);
    }) as typeof manager.remove;
    assert.equal(await uninstall(fixture, { manager: { ...manager, remove } }), 0, fixture.output.join("\n"));
    assert.deepEqual(atHerdrRemoval, [true, true]);
    for (const socket of sockets) {
      await assert.rejects(lstat(socket), { code: "ENOENT" });
      assert.ok(fixture.output.includes(`Removed stale Herdr socket ${socket}.`), fixture.output.join("\n"));
    }
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const [feed, client] = await herdrSockets(fixture.paths.configPath);
    const server = await liveSocket(feed);
    await put(client, "not a socket\n");
    try {
      assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
      assert.ok((await lstat(feed)).isSocket());
      assert.equal(await readFile(client, "utf8"), "not a socket\n");
      assert.ok(!fixture.output.some((line) => line.startsWith("Removed stale Herdr socket")), fixture.output.join("\n"));
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    assert.ok(!fixture.output.some((line) => line.includes("Herdr socket")), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
});

void test("CAI-6033: uninstall takes the Herdr sockets from the recorded service, not from config, and keeps any it cannot check", { skip: process.platform === "win32" ? "Unix socket files" : false }, async () => {
  await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    const elsewhere = join(fixture.root, "elsewhere", "herdr.sock");
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { daemon: { stateFeedUrl: string } };
    const edited = new URL(config.daemon.stateFeedUrl);
    edited.pathname = elsewhere;
    config.daemon.stateFeedUrl = edited.href;
    await writeFile(fixture.paths.configPath, JSON.stringify(config));
    for (const socket of [...owned, elsewhere]) await deadSocket(socket);
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    assert.ok((await lstat(elsewhere)).isSocket(), fixture.output.join("\n"));
    for (const socket of owned) await assert.rejects(lstat(socket), { code: "ENOENT" });
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    await rm(fixture.paths.configPath);
    for (const socket of owned) await deadSocket(socket);
    await uninstall(fixture);
    for (const socket of owned) assert.ok(fixture.output.includes(`Removed stale Herdr socket ${socket}.`), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
  // Root reads through a mode-000 folder, so only an ordinary user sees the unreadable socket.
  if (process.getuid?.() !== 0) await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    for (const socket of owned) await deadSocket(socket);
    await chmod(fixture.paths.herdr, 0o000);
    try {
      assert.equal(await runUninstallCommand([], uninstallContext(fixture)), 1);
      for (const socket of owned) assert.ok(fixture.output.includes(`Would keep ${socket}: could not check it.`), fixture.output.join("\n"));
      assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
      for (const socket of owned) assert.ok(fixture.output.includes(`Left ${socket}: could not check it.`), fixture.output.join("\n"));
      assert.ok(fixture.output.includes("Removed service cairn.herdr."), fixture.output.join("\n"));
    } finally { await chmod(fixture.paths.herdr, 0o700); }
    for (const socket of owned) assert.ok((await lstat(socket)).isSocket());
  }, SOCKET_FIXTURE_PARENT);
  if (process.getuid?.() !== 0) await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    for (const socket of owned) await deadSocket(socket);
    const manager = fixture.launchctl.manager;
    const remove = (async (target: Parameters<typeof manager.remove>[0], ...rest: unknown[]) => {
      if (target.kind === "launchd" && target.label === "cairn.herdr") await chmod(fixture.paths.herdr, 0o000);
      return (manager.remove as (...args: unknown[]) => ReturnType<typeof manager.remove>)(target, ...rest);
    }) as typeof manager.remove;
    try {
      assert.equal(await uninstall(fixture, { manager: { ...manager, remove } }), 0, fixture.output.join("\n"));
      for (const socket of owned) assert.ok(fixture.output.includes(`Left ${socket}: could not check it.`), fixture.output.join("\n"));
    } finally { await chmod(fixture.paths.herdr, 0o700); }
    for (const socket of owned) assert.ok((await lstat(socket)).isSocket());
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    const moved = [join(fixture.paths.herdr, "sessions", "moved", "herdr.sock"), join(fixture.paths.herdr, "sessions", "moved", "herdr-client.sock")];
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    const herdr = record.services["cairn.herdr"]!;
    herdr.pending = herdr.recorded;
    herdr.recorded = herdr.recorded!.map((definition) => ({ ...definition, text: definition.text.replace("<string>server</string>", "<string>--session</string><string>moved</string><string>server</string>") }));
    assert.notDeepEqual(herdr.recorded, herdr.pending);
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    for (const socket of [...owned, ...moved]) await deadSocket(socket);
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    for (const socket of owned) await assert.rejects(lstat(socket), { code: "ENOENT" });
    for (const socket of moved) assert.ok((await lstat(socket)).isSocket(), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
  for (const [words, sessionFolder] of [[["--session", "../escape"], "../escape"], [["--session", "default"], "default"], [["--session=moved"], undefined]] as const) await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    const folder = sessionFolder === undefined ? fixture.paths.herdr : join(fixture.paths.herdr, "sessions", sessionFolder);
    const selected = [join(folder, "herdr.sock"), join(folder, "herdr-client.sock")];
    const plistPath = join(fixture.agents, "cairn.herdr.plist");
    const text = (await readFile(plistPath, "utf8")).replace("<string>server</string>", `${words.map((word) => `<string>${word}</string>`).join("")}<string>server</string>`);
    await writeFile(plistPath, text);
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    record.services["cairn.herdr"]!.recorded = record.services["cairn.herdr"]!.recorded!.map((definition) => ({ ...definition, text }));
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    for (const socket of new Set([...owned, ...selected])) await deadSocket(socket);
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    for (const socket of new Set([...owned, ...selected])) assert.ok((await lstat(socket)).isSocket(), `${words.join(" ")}: ${socket}\n${fixture.output.join("\n")}`);
    assert.ok(fixture.output.includes("Left Herdr sockets of cairn.herdr: its definition does not name this install's Herdr session."), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const environment = { ...fixture.context.environment, XDG_CONFIG_HOME: join(fixture.root, "other-config") };
    const foreign = [join(fixture.root, "other-config", "herdr", "herdr.sock"), join(fixture.root, "other-config", "herdr", "herdr-client.sock")];
    for (const socket of foreign) await deadSocket(socket);
    await uninstall(fixture, { environment }).catch(() => 1);
    for (const socket of foreign) assert.ok((await lstat(socket)).isSocket(), fixture.output.join("\n"));
    assert.ok(fixture.output.includes("Left Herdr sockets of cairn.herdr: its definition does not name this install's Herdr session."), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const owned = await herdrSockets(fixture.paths.configPath);
    for (const socket of owned) await deadSocket(socket);
    await mkdir(join(fixture.paths.herdr, ".git"));
    const loaded = [...fixture.launchctl.loaded];
    assert.equal(await uninstall(fixture), 1, fixture.output.join("\n"));
    assert.ok(!fixture.output.some((line) => line.startsWith("Removed service")), fixture.output.join("\n"));
    assert.deepEqual([...fixture.launchctl.loaded], loaded);
    for (const socket of owned) assert.ok((await lstat(socket)).isSocket(), fixture.output.join("\n"));
  }, SOCKET_FIXTURE_PARENT);
});

void test("T5: adopted and unrecorded Cairn-like jobs remain registered and named with dependent files retained", async () => sandbox(async (fixture) => {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.services["cairn.sidecar"]!.adopted = true;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const foreign = { target: { kind: "launchd" as const, label: "cairn.foreign" }, program: fixtureNodeProgram, arguments: [], workingDirectory: fixture.root, environment: {}, agentCommands: [], run: { kind: "always" as const } };
  assert.equal((await fixture.launchctl.manager.register(foreign)).outcome, "registered");
  const config = await readFile(fixture.paths.configPath);
  assert.equal(await uninstall(fixture), 1);
  assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.foreign", "cairn.sidecar"]);
  assert.equal((await fixture.launchctl.manager.inspect(foreign.target)).status, "present");
  assert.deepEqual(await readFile(fixture.paths.configPath), config);
  assert.match(fixture.output.join("\n"), /Left service cairn\.sidecar: adopted\./u);
  assert.match(fixture.output.join("\n"), /Left service cairn\.foreign: unrecorded\./u);
  assert.ok(await readFile(fixture.paths.credentialPath));
  assert.ok(await readFile(fixture.paths.recordPath));
}));

void test("T6 partial: matching pending definitions remain removable after interrupted registration", async () => sandbox(async (fixture) => {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const connector = record.services["cairn.connector"]!;
  connector.pending = connector.recorded;
  connector.recorded = null;
  connector.appliedDigest = null;
  record.pendingRestarts = ["cairn.connector"];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.deepEqual([...fixture.launchctl.loaded], []);
}));

async function writeSetupProducerPlist(fixture: Fixture, label: string): Promise<string> {
  const text = (value: string) => `<string>${value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;
  const rendered = `<plist version="1.0"><dict><key>Label</key>${text(label)}<key>ProgramArguments</key><array>${text("/opt/node/bin/node")}${text(resolveSnapshotProducerPaths(fixture.paths, "darwin").installer)}</array>`
    + `<key>EnvironmentVariables</key><dict><key>PATH</key>${text("/opt/node/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin")}<key>HOME</key>${text(fixture.paths.home)}</dict>`
    + `<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer><key>StandardOutPath</key>${text(join(fixture.paths.corpusHome, "logs", "install.out.log"))}<key>StandardErrorPath</key>${text(join(fixture.paths.corpusHome, "logs", "install.err.log"))}</dict></plist>`;
  const plist = join(fixture.agents, `${label}.plist`);
  await put(plist, rendered);
  fixture.launchctl.loaded.add(label);
  return plist;
}

const printsProducerRemedy = (fixture: Fixture) => fixture.output.some((line) => line.includes("launchctl bootout"));

void test(`CAI-3251: setup's ${SNAPSHOT_PRODUCER_LABEL} job is removed in one uninstall with no remedy, and a rerun has nothing to remove`, { skip: process.platform === "win32" ? "Simulates macOS paths, which a Windows host cannot provide" : false }, async () => sandbox(async (fixture) => {
  const plist = await writeSetupProducerPlist(fixture, SNAPSHOT_PRODUCER_LABEL);
  const signingTools = fakeSigningTools().run;
  assert.equal(await uninstall(fixture, { signingTools }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes(`Removed service ${SNAPSHOT_PRODUCER_LABEL}.`), fixture.output.join("\n"));
  assert.equal(printsProducerRemedy(fixture), false, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall completed."), fixture.output.join("\n"));
  await assert.rejects(readFile(plist), { code: "ENOENT" });
  assert.equal(fixture.launchctl.loaded.has(SNAPSHOT_PRODUCER_LABEL), false);
  for (const path of [fixture.paths.recordPath, fixture.paths.configPath, fixture.paths.publisherConfigPath]) await assert.rejects(readFile(path), { code: "ENOENT" }, path);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { signingTools }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
}));

void test("CAI-3950: an unowned producer is kept with its native removal command", async () => {
  for (const [platform, label] of [["darwin", SNAPSHOT_PRODUCER_LABEL], ["darwin", LEGACY_SNAPSHOT_PRODUCER_LABEL], ["win32", SNAPSHOT_PRODUCER_LABEL]] as const) await sandbox(async (fixture) => {
    const windows = platform === "win32" ? await windowsServices(fixture) : undefined;
    if (windows === undefined) await writeSetupProducerPlist(fixture, label);
    else { windows.tasks.set(SNAPSHOT_PRODUCER_LABEL, []); windows.running.add(SNAPSHOT_PRODUCER_LABEL); await rm(fixture.paths.recordPath); }
    assert.equal(await runUninstallCommand(["--yes"], windows?.context ?? uninstallContext(fixture)), 1);
    const command = platform === "win32" ? 'schtasks /Change /TN "\\cairn.corpus-snapshot" /DISABLE; schtasks /End /TN "\\cairn.corpus-snapshot"; schtasks /Delete /TN "\\cairn.corpus-snapshot" /F'
      : `launchctl bootout "gui/$(id -u)/${label}"; rm -- '${join(fixture.agents, `${label}.plist`)}'`;
    assert.ok(fixture.output.some((line) => line.includes(command)), fixture.output.join("\n"));
    assert.equal(windows?.tasks.has(label) ?? fixture.launchctl.loaded.has(label), true);
    if (windows === undefined) {
      fixture.launchctl.loaded.delete(label);
      assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 1);
      await rm(join(fixture.agents, `${label}.plist`));
      assert.equal(await runUninstallCommand(["--yes"], uninstallContext(fixture)), 0, fixture.output.join("\n"));
      await assert.rejects(lstat(fixture.paths.publisherConfigPath), { code: "ENOENT" });
    }
  });
});

void test("CAI-2433 A6 preservation: darwin removes the recorded plist with no loaded job", async () => sandbox(async (fixture) => {
  const name = "cairn.sidecar";
  const target = { kind: "launchd" as const, label: name };
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const definition = record.services[name]!.recorded![0]!;
  fixture.launchctl.loaded.delete(name);
  const inspection = await fixture.launchctl.manager.inspect(target);
  assert.equal(inspection.status, "present");
  if (inspection.status === "present") assert.equal(inspection.loaded, false);
  assert.equal(await readFile(definition.path, "utf8"), definition.text);
  const result = await uninstall(fixture);
  const survivor = await readFile(definition.path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  assert.equal(result, 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall completed."));
  await assert.rejects(readFile(fixture.paths.recordPath), { code: "ENOENT" });
  assert.equal(survivor, undefined, "confirmed uninstall must remove an owned unloaded plist");
}));

// The Windows replica's tunnel and the cloudflared the pre-CAI-2764 launcher orphaned there.
const REPLICA_TUNNEL_ID = "c7fd9966-f11b-45f6-82f1-69a4c274a168";

const ORPHANED_TUNNEL = { pid: 16708, parentPid: 14256, createdAt: "2026-10-15T16:58:05.5044020Z", executablePath: "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
  commandLine: `"C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" --config C:\\cairn\\cloudflared.yml tunnel run ${REPLICA_TUNNEL_ID}`, ownerSid: "S-1-5-21-1111111111-2222222222-3333333333-1001" };

async function windowsTunnelServices(fixture: Fixture) {
  const windows = await windowsServices(fixture);
  await windows.add("cairn.tunnel");
  await windows.save();
  const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { tunnel: { id?: string; name: string } };
  config.tunnel.id = REPLICA_TUNNEL_ID;
  await writeFile(fixture.paths.configPath, JSON.stringify(config));
  return { windows, tunnelName: config.tunnel.name };
}

void test("CAI-2777: Windows uninstall ends a stray tunnel process once the tunnel task is gone", async () => sandbox(async (fixture) => {
  const { windows, tunnelName } = await windowsTunnelServices(fixture);
  const sweeps: { input: { tunnelIdentifiers: readonly string[]; taskNames: readonly string[]; command: { arguments: readonly string[]; programs: readonly string[]; launchers: readonly string[] } }; tasksLeft: number }[] = [];
  const status = await runUninstallCommand(["--yes"], { ...windows.context, tunnelStrays: (input) => {
    sweeps.push({ input, tasksLeft: windows.tasks.size });
    return Promise.resolve({ outcomes: [{ process: ORPHANED_TUNNEL, outcome: "ended" as const }], reported: [] });
  } });
  assert.equal(status, 0, fixture.output.join("\n"));
  assert.equal(sweeps.length, 1);
  assert.equal(sweeps[0]!.tasksLeft, 0);
  assert.deepEqual(sweeps[0]!.input.tunnelIdentifiers, [REPLICA_TUNNEL_ID, tunnelName]);
  assert.equal(sweeps[0]!.input.taskNames[0], "cairn.tunnel");
  assert.deepEqual([...sweeps[0]!.input.taskNames].sort(), ["cairn.connector", "cairn.herdr", "cairn.sidecar", "cairn.tunnel"]);
  assert.deepEqual(sweeps[0]!.input.command, { arguments: ["--config", fixture.paths.tunnelConfigPath, "tunnel", "run", REPLICA_TUNNEL_ID], programs: [], launchers: ["run cairn.tunnel\n"] });
  assert.ok(fixture.output.includes("Ended stray tunnel process 16708 (started 2026-10-15T16:58:05.5044020Z)."), fixture.output.join("\n"));
  await assert.rejects(readFile(fixture.paths.configPath), { code: "ENOENT" });
}));

void test("CAI-2777: a stray another user owns leaves Windows uninstall incomplete with the config kept for a rerun", async () => sandbox(async (fixture) => {
  const { windows } = await windowsTunnelServices(fixture);
  const refusal = `stray tunnel process ${String(ORPHANED_TUNNEL.pid)} started ${ORPHANED_TUNNEL.createdAt}: owned by another user`;
  const status = await runUninstallCommand(["--yes"], { ...windows.context, tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [], refusal }) });
  assert.equal(status, 1);
  assert.match(fixture.output.join("\n"), /16708 started 2026-10-15T16:58:05\.5044020Z: owned by another user/u);
  assert.equal(windows.tasks.size, 0);
  assert.ok((await readFile(fixture.paths.configPath, "utf8")).includes(REPLICA_TUNNEL_ID));
  await readFile(fixture.paths.recordPath, "utf8");
}));

void test("CAI-3712: a host uninstall keeps an unmarked producer pair and removes a marked pair", async () => {
  for (const ownership of ["marked", "changed public", "unmarked deploy key notice"]) await sandbox(async (fixture) => {
    const producer = resolveSnapshotProducerPaths(fixture.paths, process.platform);
    await put(producer.key, "pre-existing private key\n");
    await put(producer.publicKey, "ssh-ed25519 AAAA pre-existing\n");
    const marked = ownership === "marked";
    if (marked || ownership === "changed public") await markSnapshotKey(producer.key);
    if (ownership === "changed public") await writeFile(producer.publicKey, "ssh-ed25519 AAAA replacement\n");
    assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
    if (ownership === "unmarked deploy key notice") {
      assert.ok(fixture.output.includes("Kept GitHub snapshot deploy key: Cairn did not make this pair."), fixture.output.join("\n"));
      assert.ok(!fixture.output.some((line) => line.includes("GitHub deploy key to delete manually:") && line.includes(`cairn-${request.nodeId}-snapshot`)), fixture.output.join("\n"));
    }
    for (const [path, bytes] of [[producer.key, "pre-existing private key\n"], [producer.publicKey, ownership === "changed public" ? "ssh-ed25519 AAAA replacement\n" : "ssh-ed25519 AAAA pre-existing\n"]] as const) {
      if (marked) await assert.rejects(lstat(path), { code: "ENOENT" }, path);
      else {
        assert.equal(await readFile(path, "utf8"), bytes);
        assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${path}: install found it and did not make it.`) && line.includes("Remove it with:")), fixture.output.join("\n"));
      }
    }
  });
});

void test("CAI-7385: uninstall removes an owned cairn.role-move service and its journals on macOS and Windows, and refuses a foreign one", async () => {
  // macOS: owned move service + journal removed.
  await sandbox(async (fixture) => {
    const moveSpec = roleMoveServiceSpec({
      target: roleMoveServiceTarget("darwin"),
      nodeProgram: fixtureNodeProgram,
      cliPath: join(fixture.root, "release", "packages", "cli", "dist", "bin.js"),
      role: "host", targetMachine: "next", number: 2, homeDirectory: fixture.paths.home,
      logPath: join(fixture.paths.logDirectory, "role-move.log"),
    });
    assert.equal((await fixture.launchctl.manager.register(moveSpec)).outcome, "registered");
    await openProgramRun({ run: ROLE_MOVE_RUN, id: "host-2", steps: ["open"] }, fixture.context.environment);
    const journalPath = resolveProgramRunPath(ROLE_MOVE_RUN, fixture.context.environment);
    let journalPresentWhenStopped: boolean | undefined;
    const baseContext = uninstallContext(fixture);
    const baseManager = baseContext.manager!;
    const wrappedContext = {
      ...baseContext,
      manager: {
        ...baseManager,
        remove: async (target: ServiceTarget, expected?: readonly import("@cairn/host-service").ServiceDefinition[]) => {
          if (serviceName(target) === ROLE_MOVE_SERVICE_NAME) {
            journalPresentWhenStopped = await lstat(journalPath).then(() => true, () => false);
          }
          return baseManager.remove(target, expected);
        },
      },
    };
    assert.equal(await runUninstallCommand(["--yes"], wrappedContext), 0, fixture.output.join("\n"));
    assert.equal(journalPresentWhenStopped, true, "journal must still be on disk when uninstall stops the move job");
    assert.equal(fixture.launchctl.loaded.has(ROLE_MOVE_SERVICE_NAME), false);
    await assert.rejects(lstat(join(fixture.agents, `${ROLE_MOVE_SERVICE_NAME}.plist`)), { code: "ENOENT" });
    await assert.rejects(lstat(journalPath), { code: "ENOENT" });
  });

  // macOS: foreign unrecorded cairn.role-move service is refused and kept.
  await sandbox(async (fixture) => {
    const foreignSpec = {
      target: roleMoveServiceTarget("darwin"),
      program: fixtureNodeProgram,
      arguments: [join(fixture.root, "foreign.js")],
      workingDirectory: fixture.paths.home,
      environment: { HOME: fixture.paths.home },
      agentCommands: [],
      run: { kind: "every" as const, intervalSeconds: 60 },
    };
    assert.equal((await fixture.launchctl.manager.register(foreignSpec)).outcome, "registered");
    assert.equal(await uninstall(fixture), 1);
    assert.equal(fixture.launchctl.loaded.has(ROLE_MOVE_SERVICE_NAME), true);
    assert.ok(fixture.output.some((line) => line.startsWith(`Left service ${ROLE_MOVE_SERVICE_NAME}: unrecorded.`)), fixture.output.join("\n"));
  });

  // Windows: owned move task + journal removed.
  await sandbox(async (fixture) => {
    const windows = await windowsServices(fixture);
    const launcherPath = join(fixture.paths.cairnState, "launchers", `${ROLE_MOVE_SERVICE_NAME}.ps1`);
    const winArgs = ["C:\\Cairn\\cli.js", "role-move", "run", "--role", "gateways", "--to", "gw-2", "--number", "3"];
    const definitions = [
      { path: `windows-task:\\${ROLE_MOVE_SERVICE_NAME}`, text: `Task/Actions/Exec/Command=${Buffer.from("powershell.exe").toString("base64")}\nTask/Actions/Exec/Arguments=${Buffer.from(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}"`).toString("base64")}\nTask/Settings/Enabled=dHJ1ZQ==` },
      { path: launcherPath, text: ["$program = 'C:\\Cairn\\node.exe'", launcherArgumentsLine(winArgs), ""].join("\r\n") },
    ];
    await put(launcherPath, definitions[1]!.text);
    windows.tasks.set(ROLE_MOVE_SERVICE_NAME, definitions);
    windows.running.add(ROLE_MOVE_SERVICE_NAME);
    const restartLauncher = join(fixture.paths.cairnState, "launchers", `${GATEWAY_RESTART_SERVICE_NAME}.ps1`);
    const restartDefinitions = [
      { path: `windows-task:\\${GATEWAY_RESTART_SERVICE_NAME}`, text: definitions[0]!.text.replace(
        Buffer.from(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}"`).toString("base64"),
        Buffer.from(`-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${restartLauncher}"`).toString("base64")) },
      { path: restartLauncher, text: definitions[1]!.text.replace(launcherArgumentsLine(winArgs),
        launcherArgumentsLine([winArgs[0]!, "role-move", GATEWAY_RESTART_WORKER, "interrupted"])) },
    ];
    await put(restartLauncher, restartDefinitions[1]!.text);
    windows.tasks.set(GATEWAY_RESTART_SERVICE_NAME, restartDefinitions);
    windows.running.add(GATEWAY_RESTART_SERVICE_NAME);
    await openProgramRun({ run: ROLE_MOVE_RUN, id: "gateways-3", steps: ["open"] }, fixture.context.environment);
    const winJournalPath = resolveProgramRunPath(ROLE_MOVE_RUN, fixture.context.environment);
    let winJournalPresentWhenStopped: boolean | undefined;
    const winBaseManager = windows.context.manager;
    const winWrappedContext = {
      ...windows.context,
      manager: {
        ...winBaseManager,
        remove: async (target: ServiceTarget, expected?: readonly import("@cairn/host-service").ServiceDefinition[]) => {
          if (serviceName(target) === ROLE_MOVE_SERVICE_NAME) {
            winJournalPresentWhenStopped = await lstat(winJournalPath).then(() => true, () => false);
          }
          return winBaseManager.remove(target, expected);
        },
      },
    };
    assert.equal(await runUninstallCommand(["--yes"], winWrappedContext), 0, fixture.output.join("\n"));
    assert.equal(winJournalPresentWhenStopped, true, "journal must still be on disk when Windows uninstall stops the move task");
    assert.equal(windows.tasks.has(ROLE_MOVE_SERVICE_NAME), false);
    assert.equal(windows.tasks.has(GATEWAY_RESTART_SERVICE_NAME), false);
    await assert.rejects(lstat(restartLauncher), { code: "ENOENT" });
    await assert.rejects(lstat(launcherPath), { code: "ENOENT" });
    await assert.rejects(lstat(winJournalPath), { code: "ENOENT" });
  });
});

await finishTests();
