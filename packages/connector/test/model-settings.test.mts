import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import filesystem, { type PathLike } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveModelSettingsPaths } from "@cairn/contract/config";
import { ModelSettingsStore, modelDefaultsVersion } from "../src/model-settings.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

function world() {
  const root = mkdtempSync(join(tmpdir(), "cairn-model-settings-"));
  const paths = resolveModelSettingsPaths(join(root, "state"), { XDG_CONFIG_HOME: root });
  mkdirSync(join(root, "cairn"), { recursive: true });
  const store = new ModelSettingsStore(paths);
  return { root, paths, store, close: () => { store.stop(); rmSync(root, { recursive: true, force: true }); } };
}
function defaults(values: Record<string, string>) { return { family: "models" as const, version: modelDefaultsVersion(values), values }; }
function installed(state: ReturnType<typeof world>, values: Record<string, string>) {
  writeFileSync(state.paths.installedPath, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
  writeFileSync(state.paths.recordPath, JSON.stringify({ version: 1, host: hostname(), template: state.paths.installedPath,
    templateCommit: null, writtenAt: new Date().toISOString(), values }));
}
function gate() {
  let resolveGate!: () => void;
  const promise = new Promise<void>((resolve) => { resolveGate = resolve; });
  return { promise, resolve: resolveGate };
}

void test("adopts installer record, updates defaults, preserves a live pin and removed keys, and survives restart", async (context) => {
  const state = world();
  try {
    installed(state, { MODEL_LANE_X: "gpt-6.2-sol", MODEL_LANE_Y: "gpt-6.2-sol", POOL_LANE_X: "codex-cap" });
    writeFileSync(state.paths.installedPath, "MODEL_LANE_X=gpt-6.2-sol\nMODEL_LANE_Y=claude-opus-5-5\nPOOL_LANE_X=codex-cap\n");
    const next = defaults({ MODEL_LANE_X: "gpt-6.1-sol", MODEL_LANE_Y: "gpt-6.1-sol" });
    state.store.receive(next, () => true); await state.store.settled();
    assert.deepEqual(state.store.sample(), { family: "models", appliedVersion: next.version, pinned: ["MODEL_LANE_Y"], recordState: "present", freshness: "current" });
    assert.match(readFileSync(state.paths.installedPath, "utf8"), /POOL_LANE_X=codex-cap/u);
    await context.test("the record has POSIX owner-only mode bits", { skip: process.platform === "win32" ? "Windows permissions are ACLs, not POSIX mode bits" : false }, () => {
      assert.equal(statSync(state.paths.recordPath).mode & 0o777, 0o600);
    });
    const restart = new ModelSettingsStore(state.paths);
    assert.deepEqual(restart.sample(), state.store.sample());
    await restart.reset("MODEL_LANE_Y");
    assert.deepEqual(restart.sample().pinned, []);
    const original = readFileSync(state.paths.installedPath, "utf8");
    restart.receive(next, () => true); await restart.settled();
    assert.equal(readFileSync(state.paths.installedPath, "utf8"), original);
    writeFileSync(state.paths.installedPath, original.replace("MODEL_LANE_X=gpt-6.1-sol", "MODEL_LANE_X=claude-opus-5-5"));
    assert.deepEqual(restart.sample().pinned, ["MODEL_LANE_X"]);
  } finally { state.close(); }
});

void test("an existing file without a record remains untouched until reset one or all", async () => {
  const state = world();
  try {
    const text = "MODEL_LANE_X=claude-opus-5-5\nMODEL_LANE_Y=gpt-6.2-sol\n";
    writeFileSync(state.paths.installedPath, text);
    state.store.receive(defaults({ MODEL_LANE_X: "gpt-6.1-sol", MODEL_LANE_Y: "gpt-6.1-sol" }), () => true);
    await state.store.settled();
    assert.equal(readFileSync(state.paths.installedPath, "utf8"), text);
    assert.deepEqual(state.store.sample(), { family: "models", appliedVersion: null, pinned: [], recordState: "absent", freshness: "current", error: "apply-failed" });
    await state.store.reset("MODEL_LANE_X");
    assert.deepEqual(state.store.sample().pinned, ["MODEL_LANE_Y"]);
    await state.store.reset("all"); assert.deepEqual(state.store.sample().pinned, []);
  } finally { state.close(); }
});

void test("retired queued work never commits, and repeated deliveries coalesce to the newest snapshot", async () => {
  const state = world(); const entered = gate(); const release = gate();
  let owns = true;
  const store = new ModelSettingsStore(state.paths, { acquire: async () => { entered.resolve(); await release.promise; return () => undefined; } });
  try {
    installed(state, { MODEL_LANE_X: "gpt-6.2-sol" });
    store.receive(defaults({ MODEL_LANE_X: "gpt-6.1-sol" }), () => owns);
    await entered.promise; owns = false;
    const newest = defaults({ MODEL_LANE_X: "claude-opus-5-5" });
    store.receive(newest, () => true); store.receive(newest, () => true);
    release.resolve(); await store.settled();
    assert.equal(store.sample().appliedVersion, newest.version);
    assert.match(readFileSync(state.paths.installedPath, "utf8"), /MODEL_LANE_X=claude-opus-5-5/u);
  } finally { store.stop(); state.close(); }
});

void test("retiring ownership after lock acquisition prevents commit and write failures never claim a new version", async () => {
  const state = world(); const entered = gate(); const release = gate(); let owns = true;
  const store = new ModelSettingsStore(state.paths, { beforeCommit: async () => { entered.resolve(); await release.promise; } });
  try {
    installed(state, { MODEL_LANE_X: "gpt-6.2-sol" });
    const next = defaults({ MODEL_LANE_X: "gpt-6.1-sol" }); store.receive(next, () => owns);
    await entered.promise; owns = false; release.resolve(); await store.settled();
    assert.equal(store.sample().appliedVersion, null);
    store.receive({ ...next, version: "b".repeat(64) }, () => true); await store.settled();
    assert.equal(store.sample().error, "apply-failed");
    assert.equal(store.sample().appliedVersion, null);
  } finally { store.stop(); state.close(); }
});

void test("a failed record commit retains the old version, and a restart repairs the file-record gap", async (context) => {
  const state = world();
  const previous = defaults({ MODEL_LANE_X: "gpt-6.2-sol" });
  const next = defaults({ MODEL_LANE_X: "gpt-6.1-sol" });
  const rename = filesystem.renameSync;
  let restart: ModelSettingsStore | undefined;
  try {
    state.store.receive(previous, () => true); await state.store.settled();
    context.mock.method(filesystem, "renameSync", (from: PathLike, to: PathLike): void => {
      if (to === state.paths.recordPath) throw Object.assign(new Error("record commit denied"), { code: "EACCES" });
      rename(from, to);
    });
    syncBuiltinESMExports();
    state.store.receive(next, () => true); await state.store.settled();
    assert.match(readFileSync(state.paths.installedPath, "utf8"), /MODEL_LANE_X=gpt-6.1-sol/u);
    assert.equal(state.store.sample().appliedVersion, previous.version);
    assert.equal(state.store.sample().error, "apply-failed");
    context.mock.restoreAll(); syncBuiltinESMExports(); state.store.stop();
    restart = new ModelSettingsStore(state.paths);
    assert.equal(restart.sample().appliedVersion, previous.version);
    restart.receive(next, () => true); await restart.settled();
    assert.deepEqual(restart.sample(), { family: "models", appliedVersion: next.version, pinned: [], recordState: "present", freshness: "current" });
  } finally {
    context.mock.restoreAll(); syncBuiltinESMExports(); restart?.stop(); state.close();
  }
});

void test("missing fleet keys invalidate the applied version and retry repairs every family key without changing another pin", async () => {
  for (const missingKey of ["MODEL_LANE_X", "EFFORT_LANE_X", "POOL_LANE_X"]) {
    const state = world();
    const next = defaults({ MODEL_LANE_X: "gpt-6.2-sol", EFFORT_LANE_X: "high", POOL_LANE_X: "codex-cap", MODEL_LANE_Y: "gpt-6-luna" });
    try {
      state.store.receive(next, () => true); await state.store.settled();
      const lines = readFileSync(state.paths.installedPath, "utf8").split("\n")
        .filter((line) => !line.startsWith(`${missingKey}=`))
        .map((line) => line === "MODEL_LANE_Y=gpt-6-luna" ? "MODEL_LANE_Y=claude-opus-5-5" : line);
      writeFileSync(state.paths.installedPath, lines.join("\n"));
      const sample = state.store.sample();
      assert.equal(sample.appliedVersion, null, missingKey);
      assert.equal(sample.freshness, "stale");
      assert.equal(sample.error, "file-incomplete");
      assert.deepEqual(sample.pinned, ["MODEL_LANE_Y"]);
      state.store.receive(next, () => true); await state.store.settled();
      assert.equal(state.store.sample().appliedVersion, next.version);
      assert.equal(state.store.sample().error, undefined);
      assert.match(readFileSync(state.paths.installedPath, "utf8"), /MODEL_LANE_Y=claude-opus-5-5/u);
      assert.match(readFileSync(state.paths.installedPath, "utf8"), new RegExp(`^${missingKey}=`, "mu"));
    } finally { state.close(); }
  }
});

void test("a removed installed file cannot claim its retained version and retry recreates it", async () => {
  const state = world();
  const next = defaults({ MODEL_LANE_X: "gpt-6.2-sol" });
  try {
    state.store.receive(next, () => true); await state.store.settled();
    rmSync(state.paths.installedPath);
    assert.equal(state.store.sample().appliedVersion, null);
    state.store.receive(next, () => true); await state.store.settled();
    assert.equal(readFileSync(state.paths.installedPath, "utf8"), "MODEL_LANE_X=gpt-6.2-sol\n");
    assert.equal(state.store.sample().appliedVersion, next.version);
    writeFileSync(state.paths.installedPath, "not an assignment");
    assert.equal(state.store.sample().appliedVersion, null);
  } finally { state.close(); }
});

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await once(child, "exit");
  assert.ok(child.pid !== undefined);
  return child.pid;
}

void test("a settings lock and break lock both left by exited writers are broken, and the defaults apply", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const state = world();
  try {
    installed(state, { MODEL_LANE_X: "gpt-6.2-sol" });
    writeFileSync(state.paths.lockPath, String(await exitedPid()), { mode: 0o600 });
    writeFileSync(`${state.paths.lockPath}.break`, String(await exitedPid()), { mode: 0o600 });
    const next = defaults({ MODEL_LANE_X: "gpt-6.1-sol" });
    state.store.receive(next, () => true); await state.store.settled();
    assert.equal(state.store.sample().appliedVersion, next.version);
    assert.equal(existsSync(state.paths.lockPath), false);
    assert.equal(existsSync(`${state.paths.lockPath}.break`), false);
  } finally { state.close(); }
});
