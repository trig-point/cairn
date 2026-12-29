import { isolatedHome } from "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { HOST_STATE_CHANGED_EXIT_CODE } from "@cairn/contract/config-values";
import type { ServiceDefinition, ServiceInspection, ServiceManager, ServiceTarget } from "@cairn/host-service";
import { serviceName } from "@cairn/host-service";
import { parseInstallArguments } from "../src/cli-main.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import {
  compareHostStateSnapshots, HOST_STATE_INPUTS, HOST_STATE_UNVERIFIED_CODE, readHostStateSnapshot, readSavedHostStateSnapshot, verifyExpectedHostStateSnapshot, writeHostStateSnapshot,
  type HostStateInput,
} from "../src/host-state-snapshot.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SAMPLE_VALUE = "fixture-bytes-never-logged";
const ENABLED_LINE = `Task/Settings/Enabled=${Buffer.from("true", "utf8").toString("base64")}`;
const DISABLED_LINE = `Task/Settings/Enabled=${Buffer.from("false", "utf8").toString("base64")}`;

function fakeManager(tasks: Map<string, { definitions: ServiceDefinition[]; running: boolean; loaded: boolean }>): ServiceManager {
  const unsupported = () => Promise.reject(new Error("unused in snapshot test"));
  return {
    render: unsupported,
    register: unsupported,
    replace: unsupported,
    start: unsupported,
    remove: unsupported,
    inspect(target: ServiceTarget): Promise<ServiceInspection> {
      const name = serviceName(target);
      const entry = tasks.get(name);
      if (entry === undefined) return Promise.resolve({ status: "absent", name });
      return Promise.resolve({ status: "present", name, definitions: entry.definitions, loaded: entry.loaded, running: entry.running });
    },
  };
}

void test("host-state snapshot covers all eight inputs, ignores stop-only changes, and keeps secrets out of the file", async (context) => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-host-state-snapshot-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const localAppData = join(root, "local-app-data");
  const releases = join(localAppData, "Cairn", "tools", "releases");
  const releaseA = join(releases, `cairn-${SHA_A}`);
  const releaseB = join(releases, `cairn-${SHA_B}`);
  const home = join(root, "home");
  const environment = {
    HOME: home,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    LOCALAPPDATA: localAppData,
  };
  await Promise.all([
    mkdir(releaseA, { recursive: true }),
    mkdir(releaseB, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);
  const current = join(releases, "current");
  await symlink(releaseA, current, process.platform === "win32" ? "junction" : "dir");
  const paths = resolveHostInstallPaths(environment, "snap-host");
  const tunnelCredPath = join(root, "tunnel-cred.json");
  const requestedTunnelCredPath = join(root, "requested-tunnel-cred.json");
  const cliBin = process.platform === "win32" ? join(localAppData, "Cairn", "bin") : join(home, ".local", "bin");
  const cliTools = process.platform === "win32" ? join(localAppData, "Cairn", "tools") : join(home, ".local", "share", "cairn", "tools");
  const cliScript = join(cliBin, "cairn.mjs");
  await Promise.all([
    mkdir(join(paths.configPath, ".."), { recursive: true }),
    mkdir(join(paths.publisherConfigPath, ".."), { recursive: true }),
    mkdir(join(paths.credentialPath, ".."), { recursive: true }),
    mkdir(join(paths.keyPath, ".."), { recursive: true }),
    mkdir(join(paths.cairnState, "launchers"), { recursive: true }),
    mkdir(cliBin, { recursive: true }),
    mkdir(cliTools, { recursive: true }),
  ]);
  await writeFile(paths.configPath, JSON.stringify({ tunnel: { credentialsFile: tunnelCredPath } }));
  await writeFile(paths.publisherConfigPath, JSON.stringify({ corpusHome: paths.corpusHome }));
  await writeFile(paths.tunnelConfigPath, "tunnel: abc\n");
  await writeFile(paths.credentialPath, JSON.stringify({ nodeId: "snap-host", secret: SAMPLE_VALUE }));
  await writeFile(paths.keyPath, SAMPLE_VALUE);
  await writeFile(`${paths.keyPath}.pub`, "ssh-ed25519 AAAA snap");
  await writeFile(tunnelCredPath, JSON.stringify({ TunnelSecret: SAMPLE_VALUE }));
  await writeFile(requestedTunnelCredPath, JSON.stringify({ TunnelSecret: `${SAMPLE_VALUE}-requested` }));
  await writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }));
  await writeFile(cliScript, "// launcher v1\n");

  const sidecarName = "cairn.sidecar";
  const sidecarLauncher = join(paths.cairnState, "launchers", `${sidecarName}.ps1`);
  const unclaimedLauncher = join(paths.cairnState, "launchers", "unclaimed.ps1");
  await writeFile(sidecarLauncher, "$program = 'node.exe'\n");
  await writeFile(unclaimedLauncher, "$extra = 'v1'\n");
  const taskDefPath = process.platform === "win32" ? `windows-task:\\${sidecarName}` : `/tmp/${sidecarName}.plist`;
  const tasks = new Map<string, { definitions: ServiceDefinition[]; running: boolean; loaded: boolean }>([
    [sidecarName, {
      running: true,
      loaded: true,
      definitions: process.platform === "win32"
        ? [{ path: taskDefPath, text: `Task/Actions/Exec/Command=node\n${ENABLED_LINE}` }, { path: sidecarLauncher, text: "$program = 'node.exe'\n" }]
        : [{ path: taskDefPath, text: "<plist>v1</plist>" }],
    }],
  ]);
  const manager = fakeManager(tasks);
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const snapshotContext = { environment, platform: process.platform, repositoryRoot: releaseA, servicePrefix: "cairn." };
  const read = () => readHostStateSnapshot({ paths, context: snapshotContext, manager, record, tunnelCredentialsFile: requestedTunnelCredPath });

  const { snapshot: baseline } = await read();
  assert.deepEqual(Object.keys(baseline.inputs).sort(), [...HOST_STATE_INPUTS].sort());

  const file = join(root, "private-snapshot.json");
  await writeHostStateSnapshot(file, baseline);
  const savedText = await readFile(file, "utf8");
  assert.equal(savedText.includes(SAMPLE_VALUE), false, "snapshot file never contains raw key bytes");
  assert.deepEqual(await readSavedHostStateSnapshot(file), baseline);

  // Stopping a service (running=false, loaded=false, Enabled=false) and writing update-notice.json must not drift.
  tasks.set(sidecarName, {
    running: false,
    loaded: false,
    definitions: process.platform === "win32"
      ? [{ path: taskDefPath, text: `Task/Actions/Exec/Command=node\n${DISABLED_LINE}` }, { path: sidecarLauncher, text: "$program = 'node.exe'\n" }]
      : [{ path: taskDefPath, text: "<plist>v1</plist>" }],
  });
  await writeFile(join(paths.cairnState, "update-notice.json"), JSON.stringify({ writtenAt: "2026-12-29T00:00:00Z" }));
  assert.deepEqual(compareHostStateSnapshots(baseline, (await read()).snapshot), []);

  const mutations: readonly (readonly [HostStateInput, () => Promise<void>, () => Promise<void>])[] = [
    ["config",
      () => writeFile(paths.configPath, JSON.stringify({ tunnel: { credentialsFile: tunnelCredPath }, edited: true })),
      () => writeFile(paths.configPath, JSON.stringify({ tunnel: { credentialsFile: tunnelCredPath } }))],
    ["publisher-config",
      () => writeFile(paths.publisherConfigPath, JSON.stringify({ corpusHome: paths.corpusHome, changed: 1 })),
      () => writeFile(paths.publisherConfigPath, JSON.stringify({ corpusHome: paths.corpusHome }))],
    ["tunnel-config",
      () => writeFile(paths.tunnelConfigPath, "tunnel: def\n"),
      () => writeFile(paths.tunnelConfigPath, "tunnel: abc\n")],
    ["keys",
      () => writeFile(paths.keyPath, `${SAMPLE_VALUE}-rotated`),
      () => writeFile(paths.keyPath, SAMPLE_VALUE)],
    ["keys",
      () => writeFile(tunnelCredPath, JSON.stringify({ TunnelSecret: "rotated" })),
      () => writeFile(tunnelCredPath, JSON.stringify({ TunnelSecret: SAMPLE_VALUE }))],
    ["keys",
      () => writeFile(requestedTunnelCredPath, JSON.stringify({ TunnelSecret: "rotated-requested" })),
      () => writeFile(requestedTunnelCredPath, JSON.stringify({ TunnelSecret: `${SAMPLE_VALUE}-requested` }))],
    ["install-record",
      () => writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: ["cairn.sidecar"], tunnelDigest: null })),
      () => writeFile(paths.recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }))],
    ...(process.platform === "win32" ? [["release-link" as const,
      async () => { await unlink(current); await symlink(releaseB, current, "junction"); },
      async () => { await unlink(current); await symlink(releaseA, current, "junction"); }] as const] : []),
    ["task-definitions",
      () => {
        const entry = tasks.get(sidecarName)!;
        tasks.set(sidecarName, {
          ...entry,
          definitions: entry.definitions.map((definition) => definition.path === taskDefPath
            ? { ...definition, text: `${definition.text}\nchanged` } : definition),
        });
        return Promise.resolve();
      },
      () => {
        tasks.set(sidecarName, {
          running: false,
          loaded: false,
          definitions: process.platform === "win32"
            ? [{ path: taskDefPath, text: `Task/Actions/Exec/Command=node\n${DISABLED_LINE}` }, { path: sidecarLauncher, text: "$program = 'node.exe'\n" }]
            : [{ path: taskDefPath, text: "<plist>v1</plist>" }],
        });
        return Promise.resolve();
      }],
    ["launchers",
      () => writeFile(cliScript, "// launcher v2\n"),
      () => writeFile(cliScript, "// launcher v1\n")],
    ...(process.platform === "win32" ? [["launchers" as const,
      () => writeFile(unclaimedLauncher, "$extra = 'v2'\n"),
      () => writeFile(unclaimedLauncher, "$extra = 'v1'\n")] as const] : []),
  ];

  for (const [expectedInput, mutate, restore] of mutations) {
    await mutate();
    try {
      const changed = compareHostStateSnapshots(baseline, (await read()).snapshot);
      assert.deepEqual(changed, [expectedInput], `mutating ${expectedInput} reports only ${expectedInput}`);
    } finally {
      await restore();
    }
  }

  // Malformed snapshot is refused without echoing any content.
  const bad = join(root, "bad-snapshot.json");
  await writeFile(bad, JSON.stringify({ version: 1, inputs: { config: SAMPLE_VALUE } }));
  await assert.rejects(() => readSavedHostStateSnapshot(bad), (error: Error) => {
    assert.equal(error.message.includes(SAMPLE_VALUE), false);
    return /invalid/u.test(error.message);
  });

  // Unreadable install record reports host-state-unverified (exit 6), never host-state-changed.
  const savedRecord = await readFile(paths.recordPath, "utf8");
  await writeFile(paths.recordPath, "{not valid json");
  try {
    const verified = await verifyExpectedHostStateSnapshot(file, { paths, context: snapshotContext, manager });
    assert.ok(verified !== undefined && "refusal" in verified);
    assert.equal(verified.refusal.hostStateUnverified, true);
    assert.equal(verified.refusal.hostStateChanged, undefined);
    const outcome = installCommandResult(verified.refusal, { stdoutIsTerminal: false });
    assert.equal(outcome.exitCode, HOST_STATE_CHANGED_EXIT_CODE);
    assert.match(outcome.stderr, new RegExp(`^${HOST_STATE_UNVERIFIED_CODE}: cairn: .*Cairn's files and tasks are unchanged\\.`, "u"));
  } finally {
    await writeFile(paths.recordPath, savedRecord);
  }

  // Host-state snapshot options are refused on member installs and take-over checks.
  for (const args of [
    ["install", "--role", "member", "--write-host-state", file],
    ["install", "--role", "member", "--expect-host-state", file],
    ["install", "--role", "member", "--take-over-herdr", "--check", "--write-host-state", file],
    ["install", "--role", "member", "--take-over-herdr", "--expect-host-state", file],
  ]) {
    assert.throws(() => parseInstallArguments(args, "member-a"), /requires --role host/u, args.join(" "));
  }
  for (const variable of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[variable] ?? ""));
});

void test("writeHostStateSnapshot refuses to overwrite an existing config file or folder, while allowing refresh of a saved snapshot", async (context) => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-host-state-protect-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = {
    version: 1 as const,
    inputs: Object.fromEntries(HOST_STATE_INPUTS.map((input, index) => [input, String(index).repeat(64)])) as Record<HostStateInput, string>,
  };
  const updated = {
    version: 1 as const,
    inputs: Object.fromEntries(HOST_STATE_INPUTS.map((input) => [input, "a".repeat(64)])) as Record<HostStateInput, string>,
  };
  const configFile = join(root, "config.json");
  const configBytes = JSON.stringify({ sidecar: { port: 8787 }, keepMe: true }, null, 2);
  await writeFile(configFile, configBytes);
  await assert.rejects(() => writeHostStateSnapshot(configFile, snapshot), /Host state snapshot/u);
  assert.equal(await readFile(configFile, "utf8"), configBytes, "existing config file must remain untouched");

  const folder = join(root, "a-folder");
  await mkdir(folder);
  await assert.rejects(() => writeHostStateSnapshot(folder, snapshot), /not a regular file/u);

  const validFile = join(root, "valid-snapshot.json");
  await writeHostStateSnapshot(validFile, snapshot);
  await writeHostStateSnapshot(validFile, updated);
  assert.deepEqual(await readSavedHostStateSnapshot(validFile), updated, "replacing an existing valid snapshot succeeds");
});
