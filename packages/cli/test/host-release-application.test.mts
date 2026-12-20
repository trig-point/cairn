import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS } from "@cairn/contract/config-values";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { runHostInstall, type HostInstallRequest } from "./support/isolated-install-commands.mts";
import type { InstallContext } from "../src/install-types.ts";
import type { InstallRecord } from "../src/host-install-record.ts";
import { prepareHostFixture } from "./host-install-fixture.mts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";

const domain = ["example", "test"].join(".");
const request: HostInstallRequest = {
  role: "host", nodeId: "release-host", overwrite: false,
  browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node",
};

type Failure = "unchanged-pid" | "foreign-pid" | "missing-inventory" | "unreadable-inventory" | "mismatched-digest" | "unreadable-runtime";
type Fixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; paths: ReturnType<typeof resolveHostInstallPaths>; clock: SteppedAdmissionClock };

async function withFixture(failure: Failure | undefined, body: (fixture: Fixture, previous: InstallRecord) => Promise<void>): Promise<void> {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-host-release-application-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const clock = new SteppedAdmissionClock();
    const context: InstallContext = { docker: ABSENT_DOCKER,
      platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4",
      environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
      host: { clock },
    };
    const prepared = await prepareHostFixture(context);
    const paths = resolveHostInstallPaths(context.environment, request.nodeId);
    const fixture: Fixture = { ...prepared, root, paths, clock };
    const native = join(repositoryRoot, "node_modules/onnxruntime-node");
    const excluded = join(native, `bin/napi-v6/${process.platform === "win32" ? "darwin" : "win32"}/${process.arch}/onnxruntime_binding.node`);
    const retained = join(native, `bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`);
    for (const file of [excluded, retained]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "original");
    }
    await writeFile(join(native, "package.json"), JSON.stringify({ name: "onnxruntime-node" }));
    await writeFile(join(repositoryRoot, "packages/sidecar/package.json"), JSON.stringify({ name: "@cairn/sidecar", bin: { "cairn-sidecar": "dist/bin.js" }, dependencies: { "onnxruntime-node": "1.30.0" } }));
    await writeFile(join(repositoryRoot, "packages/connector/package.json"), JSON.stringify({ name: "@cairn/connector", dependencies: { "onnxruntime-node": "1.30.0" } }));
    const initialRuntimeDigest = fixture.runtimeDigest();
    const installed = await runHostInstall(request, fixture.context);
    assert.deepEqual(installed, { status: "written", configPath: paths.configPath, role: "host", nodeId: request.nodeId });
    const previous = JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
    const previousSidecar = previous.services["cairn.sidecar"];
    assert.ok(previousSidecar?.appliedDigest, "initial install must record the applied sidecar digest");

    if (failure === undefined) {
      await writeFile(excluded, "other platform changed before rerun");
      assert.equal((await runHostInstall(request, fixture.context)).status, "written");
      assert.deepEqual(JSON.parse(await readFile(paths.recordPath, "utf8")), previous);
    }
    await writeFile(failure === undefined ? retained : fixture.sidecarRuntimeEntry, "fixture sidecar runtime v2\n");
    assert.notEqual(fixture.runtimeDigest(), initialRuntimeDigest, "fixture release digest must reflect its sidecar runtime files");
    if (failure === undefined) fixture.launchctl.control.afterBootstrap = async (name) => {
      if (name === "cairn.sidecar") await writeFile(excluded, "other platform changed during restart");
    };
    if (failure === "unchanged-pid") {
      fixture.launchctl.control.inventorySteps = [
        { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
        { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
      ];
    } else if (failure === "foreign-pid") {
      fixture.launchctl.control.inventorySteps = [
        { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
        { inventory: { code: 0, stdout: "77999\n" }, statusPid: 22231 },
      ];
    } else if (failure === "missing-inventory") {
      fixture.launchctl.control.inventorySteps = [
        { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
        { inventory: { code: 2, stdout: "" }, statusPid: 22231 },
      ];
    } else if (failure === "unreadable-inventory") {
      fixture.launchctl.control.inventorySteps = [
        { inventory: { code: 0, stdout: "22230\n" }, statusPid: 22230 },
        { inventory: { code: 0, stdout: "not-a-pid\n" }, statusPid: 22231 },
      ];
    } else if (failure === "mismatched-digest") {
      fixture.launchctl.control.afterBootstrap = async (name) => {
        if (name === "cairn.sidecar") await writeFile(fixture.sidecarRuntimeEntry, "runtime changed during application\n");
      };
    } else if (failure === "unreadable-runtime") {
      fixture.launchctl.control.afterBootstrap = async (name) => {
        if (name === "cairn.sidecar") {
          await rm(fixture.sidecarRuntimeEntry);
          await mkdir(fixture.sidecarRuntimeEntry);
        }
      };
    }
    await body(fixture, previous);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

void test("a replacement applies only after inventory proves its owned PID changed", async () => {
  await withFixture(undefined, async (fixture, previous) => {
    const result = await runHostInstall(request, fixture.context);
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.deepEqual(fixture.launchctl.inventoryReads, ["22230", "22231"]);
    const current = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.notEqual(current.services["cairn.sidecar"]?.appliedDigest, previous.services["cairn.sidecar"]?.appliedDigest);
    assert.equal(current.services["cairn.sidecar"]?.pending, null);
    assert.equal(current.pendingRestarts.includes("cairn.sidecar"), false);
  });
});

// The log runner starts first, so the first poll after bootstrap can find it with no sidecar child yet.
void test("a replacement keeps polling while the log runner has not spawned the sidecar and applies once the child appears", async () => {
  await withFixture(undefined, async (fixture, previous) => {
    fixture.launchctl.control.unspawnedChildReads = 2;
    const started = fixture.clock.now();
    const result = await runHostInstall(request, fixture.context);
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.ok(fixture.clock.now() > started, "the confirmation waited for the child");
    assert.deepEqual(fixture.launchctl.inventoryReads, ["22230", "22231"]);
    const current = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.notEqual(current.services["cairn.sidecar"]?.appliedDigest, previous.services["cairn.sidecar"]?.appliedDigest);
    assert.equal(current.services["cairn.sidecar"]?.pending, null);
  });
});

void test("a replacement whose log runner never spawns the sidecar refuses at the restart bound", async () => {
  await withFixture(undefined, async (fixture, previous) => {
    fixture.launchctl.control.unspawnedChildReads = Number.POSITIVE_INFINITY;
    const outcome = await runHostInstall(request, fixture.context);
    assert.equal(outcome.status, "refused");
    if (outcome.status === "refused") assert.match(outcome.reason, /release application did not confirm a new owned running process/u);
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.ok(saved.services["cairn.sidecar"]?.pending, "the replacement stays pending");
    assert.equal(saved.services["cairn.sidecar"]?.appliedDigest, previous.services["cairn.sidecar"]?.appliedDigest);
  });
});

for (const state of ["not-running", "previous-pid"] as const) void test(`a ${state} sidecar refuses only at the restart bound and recovers on rerun`, async () => {
  await withFixture("unchanged-pid", async (fixture, previous) => {
    const manager = fixture.launchctl.manager;
    let replaced = false;
    fixture.launchctl.control.afterBootstrap = () => { replaced = true; return Promise.resolve(); };
    const context: InstallContext = { ...fixture.context, host: { ...fixture.context.host, manager: { ...manager, inspect: async (target) => {
      const current = await manager.inspect(target);
      return state === "not-running" && replaced && current.status === "present" ? { ...current, running: false } : current;
    } } } };
    const wait = fixture.clock.wait.bind(fixture.clock);
    fixture.clock.wait = async (milliseconds, signal) => {
      assert.ok(fixture.clock.now() < DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS);
      const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
      assert.ok(saved.services["cairn.sidecar"]?.pending, "replacement remains pending before the bound");
      assert.equal(saved.services["cairn.sidecar"]?.appliedDigest, previous.services["cairn.sidecar"]?.appliedDigest);
      await wait(milliseconds, signal);
    };
    const outcome = await runHostInstall(request, context);
    assert.equal(outcome.status, "refused");
    assert.equal(fixture.clock.now(), DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS);
    if (outcome.status === "refused") assert.match(outcome.reason, /release application did not confirm a new owned running process/u);
    fixture.clock.wait = wait;
    delete fixture.launchctl.control.inventorySteps;
    delete fixture.launchctl.control.afterBootstrap;
    const recovered = await runHostInstall(request, fixture.context);
    assert.equal(recovered.status, "written", recovered.status === "refused" ? recovered.reason : "");
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.equal(saved.services["cairn.sidecar"]?.pending, null);
    assert.deepEqual(saved.pendingRestarts, []);
    assert.notEqual(saved.services["cairn.sidecar"]?.appliedDigest, previous.services["cairn.sidecar"]?.appliedDigest);
  });
});

for (const failure of ["unchanged-pid", "foreign-pid", "missing-inventory", "unreadable-inventory", "mismatched-digest", "unreadable-runtime"] as const) {
  void test(`sidecar replacement preserves its applied record until ${failure} evidence is confirmed`, async () => {
    await withFixture(failure, async (fixture, previous) => {
      const result = await runHostInstall({ ...request, overwrite: false }, fixture.context);
      assert.equal(result.status, "refused", result.status === "written" ? "unconfirmed release application was accepted" : "");
      if (result.status !== "refused") return;
      assert.match(result.reason, /^host install failed during service registration/u);
      const current = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
      const previousSidecar = previous.services["cairn.sidecar"];
      const currentSidecar = current.services["cairn.sidecar"];
      assert.ok(previousSidecar?.appliedDigest);
      assert.ok(currentSidecar?.pending, "failed application must retain proposed service bytes for recovery");
      assert.equal(currentSidecar?.appliedDigest, previousSidecar.appliedDigest, "failed application must not advance the applied digest");
      assert.deepEqual(currentSidecar?.recorded, previousSidecar.recorded, "failed application must retain the last confirmed service definition");
      assert.ok(current.pendingRestarts.includes("cairn.sidecar"), "failed application must remain pending");
      assert.ok(fixture.launchctl.calls.some((call) => call[1] === "bootstrap" && call[3]?.endsWith("cairn.sidecar.plist")), "control must reach sidecar replacement");
      if (failure === "unchanged-pid") assert.match(result.reason, /release application did not confirm a new owned running process/u);
    });
  });
}
