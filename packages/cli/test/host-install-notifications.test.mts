import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { isNotificationService } from "../src/notification-service.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { parseWindowsTaskName, planeServiceSpecs, createWindowsTaskServiceManager, windowsTaskXml } from "@cairn/host-service";
import { runHostInstall, type HostInstallRequest } from "../src/install-host.ts";
import { retireNotificationService } from "../src/host-install-notifications.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import { readInstallRecord } from "../src/host-install-record.ts";
import { prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
const request: HostInstallRequest = { role: "host", nodeId: "notification-host", overwrite: false, browserOrigin: "https://browser.example.test",
  uplinkHostname: "uplink.example.test", corpusRepository: "git@github.com:tester/corpus.git", reviewResearchHost: "host" };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };

function notificationInput(stateDirectory: string) {
  return { hostNodeId: request.nodeId, bindHost: "10.0.0.208", port: 8791,
    ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: randomBytes(32).toString("hex") },
    sources: { email: randomBytes(32).toString("hex") }, stateDirectory };
}

async function sandbox(run: (fixture: Awaited<ReturnType<typeof prepareHostFixture>>, root: string) => Promise<void>) {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-notification-install-"));
  try {
    const repositoryRoot = join(root, "release");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const fixture = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot, runningNodeVersion: "v22.23.4", environment: { HOME: join(root, "home") } });
    const notifyRoot = join(repositoryRoot, "packages", "notify");
    await mkdir(join(notifyRoot, "dist"), { recursive: true });
    await writeFile(join(notifyRoot, "package.json"), JSON.stringify({ name: "@cairn/notify", bin: { "cairn-notify": "dist/bin.js" } }));
    await writeFile(join(notifyRoot, "dist", "bin.js"), "notification worker fixture\n");
    await run(fixture, root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

void test("notification-only enable, secret rotation, rerun and disable affect only the optional worker", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  let raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  let start = fixture.launchctl.calls.length;
  const ready: string[][] = [];
  const context = { ...fixture.context, host: { ...fixture.context.host, readiness: (inputs: import("../src/host-install-readiness.ts").ReadinessInputs) => {
    ready.push(inputs.services.map((spec) => spec.target.kind === "launchd" ? spec.target.label : "wrong-platform"));
    return Promise.resolve({ ready: true as const });
  } } };
  assert.equal((await runHostInstall(rerun, context)).status, "written");
  assert.deepEqual(fixture.launchctl.calls.slice(start).filter((call) => call[1] === "bootstrap").map((call) => basename(call.at(-1) ?? "")), ["cairn.notify.plist"]);
  assert.ok(ready.every((services) => !services.includes("cairn.notify")));
  const record = await readInstallRecord(paths.recordPath, []);
  assert.ok(record.services["cairn.notify"]?.appliedDigest);
  start = fixture.launchctl.calls.length;
  assert.equal((await runHostInstall(rerun, context)).status, "written");
  assert.equal(fixture.launchctl.calls.slice(start).filter((call) => call[1] === "bootstrap" || call[1] === "bootout").length, 0);
  raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  const previous = raw.notifications as ReturnType<typeof notificationInput>;
  raw.notifications = { ...previous, ntfy: { ...previous.ntfy, token: randomBytes(32).toString("hex") }, keywords: ["incident"] };
  await writeFile(paths.configPath, JSON.stringify(raw));
  start = fixture.launchctl.calls.length;
  assert.equal((await runHostInstall(rerun, context)).status, "written");
  assert.deepEqual(fixture.launchctl.calls.slice(start).filter((call) => call[1] === "bootstrap").map((call) => basename(call.at(-1) ?? "")), ["cairn.notify.plist"]);
  raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  delete raw.notifications;
  await writeFile(paths.configPath, JSON.stringify(raw));
  start = fixture.launchctl.calls.length;
  assert.equal((await runHostInstall(rerun, context)).status, "written");
  assert.ok(!fixture.launchctl.loaded.has("cairn.notify"));
  assert.equal((await readInstallRecord(paths.recordPath, [])).services["cairn.notify"], undefined);
  assert.equal(fixture.launchctl.calls.slice(start).filter((call) => call[1] === "bootstrap").length, 0);
}));

void test("the host check refuses a failed notification plan without changing files or services", () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  const { manager } = fixture.launchctl;
  const refused = { ...manager, render: (spec: Parameters<typeof manager.render>[0]) => isNotificationService(spec)
    ? Promise.resolve({ status: "refused" as const, name: "cairn.notify", message: "Fixture cannot render notification service" }) : manager.render(spec) };
  const before = await treeBytes(root);
  const start = fixture.launchctl.calls.length;
  const result = installCommandResult(await runHostInstall(rerun, { ...fixture.context, host: { ...fixture.context.host, manager: refused } }, "check"));
  assert.deepEqual(result, { exitCode: 1, stdout: "", stderr: "cairn: Notification service planning failed\n" });
  assert.deepEqual(await treeBytes(root), before);
  assert.deepEqual(fixture.launchctl.calls.slice(start).filter(call => ["bootout", "bootstrap", "kickstart"].includes(call[1] ?? "")), []);
}));

void test("failed notification application leaves a retry record and never blocks plane readiness", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  fixture.launchctl.bootstrapFailureLabels.add("cairn.notify");
  const failed = await runHostInstall(rerun, fixture.context);
  assert.equal(failed.status, "written");
  const command = installCommandResult(failed);
  assert.equal(command.exitCode, 3);
  assert.equal(command.stdout, "");
  assert.match(command.stderr, /Plane applied and ready\. Notifications unconfirmed\./u);
  assert.ok(command.stderr.includes(paths.recordPath));
  assert.ok(fixture.output.some((line) => line.includes("service application unconfirmed")));
  const record = await readInstallRecord(paths.recordPath, []);
  assert.deepEqual(record.pendingRestarts, ["cairn.notify"]);
  fixture.launchctl.bootstrapFailureLabels.clear();
  assert.equal(installCommandResult(await runHostInstall(rerun, fixture.context)).exitCode, 0);
  assert.deepEqual((await readInstallRecord(paths.recordPath, [])).pendingRestarts, []);
}));

void test("notification removal refuses modified or unowned definitions", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  const record = await readInstallRecord(paths.recordPath, []);
  await writeFile(join(fixture.agents, "cairn.notify.plist"), "changed foreign definition");
  await assert.rejects(retireNotificationService(fixture.launchctl.manager, { kind: "launchd", label: "cairn.notify" }, record, paths.recordPath), /notification-service-not-owned/u);
  assert.ok(fixture.launchctl.loaded.has("cairn.notify"));
}));

for (const failure of ["foreign-definition", "supervisor-refusal"] as const) {
  void test(`notification retirement ${failure} preserves its record and continues plane application and readiness`, async () => sandbox(async (fixture, root) => {
    const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
    assert.equal((await runHostInstall(request, fixture.context)).status, "written");
    const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
    raw.notifications = notificationInput(join(root, "notifications"));
    await writeFile(paths.configPath, JSON.stringify(raw));
    assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
    const saved = (await readInstallRecord(paths.recordPath, [])).services["cairn.notify"];
    const definitionPath = join(fixture.agents, "cairn.notify.plist");
    const definition = await readFile(definitionPath, "utf8");
    if (failure === "foreign-definition") await writeFile(definitionPath, "changed foreign definition");
    else fixture.launchctl.removalFailureLabels.add("cairn.notify");
    delete raw.notifications;
    await writeFile(paths.configPath, JSON.stringify(raw));
    await writeFile(fixture.sidecarRuntimeEntry, "fixture sidecar runtime v2\n");
    let readinessObserved = false;
    const context = { ...fixture.context, host: { ...fixture.context.host, readiness: (inputs: import("../src/host-install-readiness.ts").ReadinessInputs) => {
      assert.ok(inputs.services.every((spec) => !isNotificationService(spec)));
      readinessObserved = true;
      return Promise.resolve({ ready: true as const });
    } } };
    const start = fixture.launchctl.calls.length;
    const failed = await runHostInstall(rerun, context);
    assert.equal(failed.status, "written");
    const command = installCommandResult(failed);
    assert.equal(command.exitCode, 3);
    assert.equal(command.stdout, "");
    assert.match(command.stderr, /Plane applied and ready\. Notifications unconfirmed\./u);
    assert.ok(command.stderr.includes(paths.recordPath));
    assert.ok(readinessObserved);
    assert.ok(fixture.output.some((line) => line.includes("service retirement unconfirmed")));
    assert.ok(fixture.launchctl.calls.slice(start).some((call) => call[1] === "bootstrap" && call.at(-1)?.endsWith("cairn.sidecar.plist")));
    assert.ok(fixture.launchctl.loaded.has("cairn.notify"));
    assert.deepEqual((await readInstallRecord(paths.recordPath, [])).services["cairn.notify"], saved);
    if (failure === "foreign-definition") {
      assert.equal(await readFile(definitionPath, "utf8"), "changed foreign definition");
      assert.ok(!fixture.launchctl.calls.slice(start).some((call) => call[1] === "bootout" && call[2]?.endsWith("/cairn.notify")));
      await writeFile(definitionPath, definition);
    } else fixture.launchctl.removalFailureLabels.clear();
    assert.equal(installCommandResult(await runHostInstall(rerun, context)).exitCode, 0);
    assert.ok(!fixture.launchctl.loaded.has("cairn.notify"));
    assert.equal((await readInstallRecord(paths.recordPath, [])).services["cairn.notify"], undefined);
  }));
}

void test("an update-hold install records notify without starting it or owing a restart", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  let heldReadiness = false;
  const context = { ...fixture.context, host: { ...fixture.context.host, readiness: (inputs: import("../src/host-install-readiness.ts").ReadinessInputs) => {
    heldReadiness = inputs.updateHold === true;
    return Promise.resolve({ ready: true as const });
  } } };
  const start = fixture.launchctl.calls.length;
  const outcome = await runHostInstall({ ...rerun, updateHold: true }, context);
  assert.equal(outcome.status, "written");
  assert.equal(installCommandResult(outcome).exitCode, 0);
  assert.ok(heldReadiness);
  const calls = fixture.launchctl.calls.slice(start);
  assert.ok(!calls.some((call) => ["bootstrap", "bootout", "kickstart"].includes(call[1] ?? "") && (call.at(-1) ?? "").includes("cairn.notify")), JSON.stringify(calls));
  assert.ok(!fixture.launchctl.loaded.has("cairn.notify"));
  const record = await readInstallRecord(paths.recordPath, []);
  assert.ok((record.services["cairn.notify"]?.pending?.length ?? 0) > 0);
  assert.deepEqual(record.pendingRestarts, []);
  assert.equal(record.notificationRetry, undefined);
}));

void test("an update-hold install stops an already-running notify and owes no restart", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = notificationInput(join(root, "notifications"));
  await writeFile(paths.configPath, JSON.stringify(raw));
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  assert.ok(fixture.launchctl.loaded.has("cairn.notify"));
  const context = { ...fixture.context, host: { ...fixture.context.host, readiness: () => Promise.resolve({ ready: true as const }) } };
  const start = fixture.launchctl.calls.length;
  const outcome = await runHostInstall({ ...rerun, updateHold: true }, context);
  assert.equal(outcome.status, "written", JSON.stringify(outcome));
  assert.equal(installCommandResult(outcome).exitCode, 0);
  assert.ok(!fixture.launchctl.loaded.has("cairn.notify"));
  assert.ok(fixture.launchctl.calls.slice(start).some((call) => call[1] === "bootout" && (call[2] ?? "").endsWith("/cairn.notify")), JSON.stringify(fixture.launchctl.calls.slice(start)));
  const record = await readInstallRecord(paths.recordPath, []);
  assert.deepEqual(record.pendingRestarts, []);
  assert.equal(record.notificationRetry, undefined);
  assert.equal(record.services["cairn.notify"]?.recorded, null);
  assert.ok((record.services["cairn.notify"]?.pending?.length ?? 0) > 0);
}));

void test("notification Windows service keeps PT0S, restart throttling and its own program", async () => {
  const windowsRoot = "C:\\release";
  const options = { targets: { sidecar: { kind: "windows-task" as const, taskName: "cairn.sidecar" }, tunnel: { kind: "windows-task" as const, taskName: "cairn.tunnel" }, notify: { kind: "windows-task" as const, taskName: "cairn.notify" } },
    nodeProgram: "C:\\node\\node.exe", repositoryRoot: windowsRoot, homeDirectory: "C:\\Users\\tester", configHome: "C:\\Users\\tester\\.config", stateHome: undefined,
    logDirectory: "C:\\logs", tunnel: { program: "C:\\cloudflared.exe", configPath: "C:\\tunnel.yml", name: "cairn" } };
  const spec = planeServiceSpecs(options).notify!;
  assert.equal(spec.arguments[0], "C:\\release\\packages\\notify\\dist\\bin.js");
  assert.deepEqual(spec.arguments.slice(1), ["--startup-log", "C:\\logs\\notify-startup.log"]);
  assert.deepEqual(spec.run, { kind: "always", restartThrottleSeconds: 30 });
  assert.equal(spec.workingDirectory, options.homeDirectory);
  assert.equal(spec.logPath, undefined);
  assert.equal(isNotificationService({ ...spec, target: { kind: "windows-task", taskName: "custom-notify" } }), true);
  assert.equal(isNotificationService({ ...spec, arguments: ["C:\\release\\packages\\sidecar\\dist\\bin.js"] }), false);
  const name = parseWindowsTaskName("cairn.notify");
  if (typeof name !== "string") throw new Error(name.message);
  const definition = windowsTaskXml(name, "C:\\launchers\\cairn.notify.ps1", spec.run);
  const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: "C:\\launchers", runTool: () => Promise.resolve({
    exitCode: 0, stdout: `cairn-task-result:${JSON.stringify({ status: "rendered", definition })}\r\n`, stderr: "",
  }) });
  const rendering = await manager.render(spec);
  assert.equal(rendering.status, "rendered", JSON.stringify(rendering));
  if (rendering.status === "rendered") {
    assert.match(rendering.definitions.map((definition) => definition.text).join("\n"), /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/u);
    assert.match(rendering.definitions.map((definition) => definition.text).join("\n"), /while \(\$true\)/u);
  }
  assert.equal(planeServiceSpecs({ ...options, targets: { sidecar: options.targets.sidecar, tunnel: options.targets.tunnel } }).notify, undefined);
});

void test("another host's notification block is never installed locally", async () => sandbox(async (fixture, root) => {
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  assert.equal((await runHostInstall(request, fixture.context)).status, "written");
  const raw = JSON.parse(await readFile(paths.configPath, "utf8")) as CairnConfigInput;
  raw.notifications = { ...notificationInput(join(root, "notifications")), hostNodeId: "other-host" };
  await writeFile(paths.configPath, JSON.stringify(raw));
  assert.equal((await runHostInstall(rerun, fixture.context)).status, "written");
  assert.ok(!fixture.launchctl.loaded.has("cairn.notify"));
  const built = buildHostInstallConfig({ nodeId: "host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", tunnelName: "cairn", reviewResearchHostNodeId: "host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  assert.equal(configSchema.parse(built).notifications, undefined);
}));
