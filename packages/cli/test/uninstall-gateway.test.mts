import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { assertPrivateFixture } from "../../../test-support/private-directory.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { decideKeeping, keptGatewaysRefusal } from "../src/kept-gateways.ts";
import type { KeptWslRuntime } from "../src/uninstall-wsl-holder.ts";
import { loadReceipt, removeRecordedWindowsHolder, type ReplayContext } from "../src/uninstall-receipt.ts";
import { wslHolderSpec } from "../src/setup-readiness-runtime.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { quoted } from "../src/uninstall-state.ts";
import { receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { ConfigPublicationError, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, inspectNativeFile, isPrivateNativeReading, runScript, runWindowsServiceTool, securePrivateDirectory } from "@cairn/host-service";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { runInstallCommand, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { createLoggedDockerAdapter } from "../src/setup-command-runner.ts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { CODEX_LB_IMAGE, TEAMCLAUDE_IMAGE } from "../src/model-gateway-install.ts";
import { BALANCER_SIGN_OUT, discoverGateway, previewGateway, removeGateway } from "../src/uninstall-gateway.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { type Fixture, sandbox as hostSandbox, scratchHome, uninstallContext, uninstall, put, entryAt, fakeContainerId, fakeDocker, domain } from "./support/uninstall-fixture.mts";

let sandboxParent: Promise<string> | undefined;
function sharedSandboxParent(): Promise<string> {
  sandboxParent ??= realpath(tmpdir()).then((parent) => darwinPrivateTempDirectory(join(parent, "cairn-gateway-")));
  return sandboxParent;
}
async function createSandboxRoot(prefix: string): Promise<string> {
  const path = await mkdtemp(prefix);
  if (process.platform === "win32") await chmod(path, 0o700);
  return path;
}
const sandbox = async (body: (fixture: Fixture) => Promise<void>, parent?: string) => parent === undefined && process.platform === "win32"
  ? hostSandbox(body, await sharedSandboxParent(), createSandboxRoot) : hostSandbox(body, parent);

void test("gateway sandbox roots are private", async () => {
  const root = await createSandboxRoot(join(await sharedSandboxParent(), "privacy-"));
  try {
    if (process.platform === "win32") {
      const reading = await inspectNativeFile(root, "directory", { runTool: runWindowsServiceTool });
      assert.ok(isPrivateNativeReading(reading, root));
    } else await assertPrivateFixture(root, "directory");
  }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function gatewayHost(fixture: Fixture) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const publicCaPath = join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem");
  await put(publicCaPath, "public CA\n");
  record.modelGateway = {
    resources: [
      { kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [3456], created: true },
      { kind: "container", name: "teamclaude-login", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [], created: true },
      { kind: "volume", name: "teamclaude-data", created: true },
      { kind: "container", name: "codex-lb", image: CODEX_LB_IMAGE, volume: "codex-lb-data", ports: [2455, 1455], created: true },
      { kind: "volume", name: "codex-lb-data", created: true },
    ],
    publicCaPath,
  };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const containers = new Map([["teamclaude", TEAMCLAUDE_IMAGE], ["teamclaude-login", TEAMCLAUDE_IMAGE], ["codex-lb", CODEX_LB_IMAGE]]);
  return { publicCaPath, containers, volumes: new Set(["teamclaude-data", "codex-lb-data"]), images: new Set([TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]) };
}

void test("CAI-3156: a gateway host's uninstall removes the balancer containers, volumes, images and CA and says it signs them out", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  await put(join(fixture.paths.cairnState, "model-gateway", "client-key"), "synthetic gateway material\n");
  const docker = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), docker }), 1);
  assert.ok(fixture.output.includes("Would remove Docker volume teamclaude-data."));
  assert.deepEqual(fixture.output.filter((line) => line === BALANCER_SIGN_OUT || line.includes("gateway sign-ins")), ["  Model gateway sign-ins"]);
  assert.equal(fixture.output.some((line) => line.includes("gateway key")), false, fixture.output.join("\n"));
  assert.equal(gateway.containers.size, 3);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size, gateway.images.size], [0, 0, 0]);
  for (const name of ["teamclaude", "teamclaude-login", "codex-lb"]) assert.ok(fixture.output.includes(`Removed Docker container ${name}.`));
  assert.ok(fixture.output.includes(BALANCER_SIGN_OUT));
  assert.equal(fixture.output.some((line) => line.includes("gateway key")), false, fixture.output.join("\n"));
  await assert.rejects(readFile(gateway.publicCaPath), { code: "ENOENT" });
}));

const MOVED_HOST = "ssh://someone@docker-machine";

void test("a moved gateway's containers, volumes and images go with the uninstall, on the Docker they were left on", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }];
  delete record.modelGateway;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  // The bytes a gateway move saved hold the old config and its passphrase.
  const saved = join(fixture.paths.cairnState, "gateway-role-change.json");
  await put(saved, "{}\n");
  const remote = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  const asked: (string | undefined)[] = [];
  const gatewayDocker = (host: string | undefined) => { asked.push(host); return remote; };
  assert.equal(await uninstall(fixture, { gatewayDocker }), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size, gateway.images.size], [0, 0, 0]);
  assert.ok(asked.length > 0 && asked.every((host) => host === MOVED_HOST), String(asked));
  for (const image of [TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]) assert.ok(fixture.output.includes(`Removed Docker image ${image}.`), image);
  await assert.rejects(readFile(saved), { code: "ENOENT" });
  assert.ok(fixture.output.includes(BALANCER_SIGN_OUT));
}));

void test("a present gateway and a moved one are both removed, each on its own Docker", async () => sandbox(async (fixture) => {
  const present = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const moved = { containers: new Map(present.containers), volumes: new Set(present.volumes), images: new Set(present.images) };
  const docker = fakeDocker(present.containers, present.volumes, present.images);
  const remote = fakeDocker(moved.containers, moved.volumes, moved.images);
  assert.equal(await uninstall(fixture, { docker, gatewayDocker: () => remote }), 0, fixture.output.join("\n"));
  assert.deepEqual([present.volumes.size, moved.volumes.size, moved.containers.size], [0, 0, 0]);
}));

void test("a moved gateway on the present gateway's Docker is removed in one pass", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const login = record.modelGateway!.resources.filter((resource) => resource.name === "teamclaude-login");
  record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.filter((resource) => resource.name !== "teamclaude-login") };
  record.movedGateways = [{ resources: login }];
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const docker = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.images.size], [0, 0]);
  assert.equal(fixture.output.some((line) => line.startsWith("Left Docker image")), false, fixture.output.join("\n"));
}));

void test("codex-lb's saved login stays while the Docker a gateway was moved from holds its data", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.movedGateways = [{ resources: record.modelGateway!.resources.map((resource) => ({ ...resource, created: !resource.name.startsWith("codex-lb") })), dockerHost: MOVED_HOST }];
  delete record.modelGateway;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const login = codexLoginPaths(fixture.paths.cairnState).saved;
  await put(login, "{}\n");
  const remote = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  await uninstall(fixture, { gatewayDocker: () => remote });
  assert.deepEqual([...gateway.volumes], ["codex-lb-data"]);
  assert.equal(await readFile(login, "utf8"), "{}\n");
}));

/** A fake Docker on its own address, which answers nothing while it is down. */
function addressedDocker(gateway: Awaited<ReturnType<typeof gatewayHost>>, state: { down: boolean }): ModelGatewayDockerAdapter {
  const inner = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  return { ...inner, commandPrefix: `docker --host ${MOVED_HOST}`,
    run: (...call) => state.down ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "ssh: connect to host docker-machine port 22: Operation timed out" }) : inner.run(...call) };
}

for (const place of ["present", "moved"] as const) void test(`a ${place} gateway whose own Docker does not answer keeps the record, and the next uninstall removes it`, async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  if (place === "moved") {
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }];
    delete record.modelGateway;
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  }
  const login = codexLoginPaths(fixture.paths.cairnState).saved;
  await put(login, "{}\n");
  const state = { down: true };
  const remote = addressedDocker(gateway, state);
  const context = place === "present" ? { docker: remote } : { gatewayDocker: () => remote };
  assert.equal(await uninstall(fixture, context), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.some((line) => line.includes(MOVED_HOST) && line.includes("run the uninstall again") && line.includes(fixture.paths.recordPath)), fixture.output.join("\n"));
  await readFile(fixture.paths.recordPath, "utf8");
  await readFile(login, "utf8");
  state.down = false;
  assert.equal(await uninstall(fixture, context), 0, fixture.output.join("\n"));
  assert.equal(gateway.volumes.size, 0);
  await assert.rejects(readFile(login), { code: "ENOENT" });
}));

void test("every line about a gateway on another Docker address names the address", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }];
  delete record.modelGateway;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const remote = addressedDocker(gateway, { down: false });
  const about = /Docker (volume|container|image) |signs the balancers out/u;
  const context = { gatewayDocker: () => remote };
  await runUninstallCommand([], { ...uninstallContext(fixture), ...context });
  assert.equal(await uninstall(fixture, context), 0, fixture.output.join("\n"));
  const matching = fixture.output.filter((line) => about.test(line));
  assert.ok(matching.length > 8, fixture.output.join("\n"));
  assert.deepEqual(matching.filter((line) => !line.includes(MOVED_HOST)), []);
}));

void test("a moved gateway's Docker calls carry its address and stand in the command log", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }];
  delete record.modelGateway;
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const inner = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  const calls: (readonly string[])[] = [], log: string[] = [];
  const run = async (_program: string, argumentsList: readonly string[]) => { calls.push(argumentsList); return inner.run(argumentsList.slice(2)); };
  const gatewayDocker = (host: string | undefined) => createLoggedDockerAdapter({ platform: "darwin", architecture: "arm64", environment: {},
    signal: new AbortController().signal, commandLog: (line) => { log.push(line); } }, { run, withInput: () => Promise.reject(new Error("no input expected")) }, () => host);
  assert.equal(await uninstall(fixture, { gatewayDocker }), 0, fixture.output.join("\n"));
  assert.ok(calls.length > 0 && calls.every((call) => call[0] === "--host" && call[1] === MOVED_HOST), JSON.stringify(calls[0]));
  assert.ok(log.some((line) => line.includes(MOVED_HOST)), log.join(""));
}));

void test("a gateway on earlier pins uninstalls with its containers and images", async (context) => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const earlier = new Map<string, string>();
  for (const [kind, current] of [["claude", TEAMCLAUDE_IMAGE], ["codex", CODEX_LB_IMAGE]] as const) {
    const repository = current.slice(0, current.lastIndexOf(":"));
    const list = MODEL_GATEWAY_IMAGES[kind].earlier as { reference: string; repoDigest: string; keys: boolean }[];
    const added = list.push({ reference: `${repository}:1.0.0`, repoDigest: `${repository}@sha256:${"e".repeat(64)}`, keys: false }) - 1;
    context.after(() => { list.splice(added, 1); });
    earlier.set(current, `${repository}:1.0.0`);
  }
  let record = await readFile(fixture.paths.recordPath, "utf8");
  for (const [current, old] of earlier) record = record.replaceAll(current, old);
  await writeFile(fixture.paths.recordPath, record);
  for (const [name, image] of gateway.containers) gateway.containers.set(name, earlier.get(image)!);
  const images = new Set(earlier.values());
  assert.equal(await uninstall(fixture, { docker: fakeDocker(gateway.containers, gateway.volumes, images) }), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size, images.size], [0, 0, 0]);
}));

void test("CAI-3156: with Docker stopped, a gateway host's uninstall keeps the record and the containers for a rerun", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  assert.equal(await uninstall(fixture, { docker: fakeDocker(gateway.containers, gateway.volumes, gateway.images, false) }), 1);
  assert.ok(fixture.output.includes("Nothing removed. Docker did not answer. Start it, then run: cairn uninstall"), fixture.output.join("\n"));
  assert.deepEqual(fixture.output.filter((line) => line.includes("gateway sign-ins") || line === "Deleted for good:"), ["Could not check the model gateway sign-ins: Docker did not answer."]);
  // The rerun that finishes the balancers still needs config, the tunnel config and the keys to name what is off the machine.
  for (const path of [fixture.paths.recordPath, fixture.paths.configPath, fixture.paths.keyPath]) assert.ok(await readFile(path), path);
  assert.deepEqual([gateway.containers.size, gateway.volumes.size], [3, 2]);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: fakeDocker(gateway.containers, gateway.volumes, gateway.images) }), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size], [0, 0]);
}));

const SAVED_LOGINS = "synthetic saved logins\n";
/** Every Docker command fails as it does while the Docker server is stopped. */
const stoppedDocker: ModelGatewayDockerAdapter = { hostPath: (path) => Promise.resolve(path), run: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon. Is the docker daemon running?" }) };

async function savedLoginHost(fixture: Fixture) {
  const gateway = await gatewayHost(fixture), files = codexLoginPaths(fixture.paths.cairnState);
  for (const path of Object.values(files)) await put(path, SAVED_LOGINS);
  return { ...gateway, files, kept: `Kept ${files.saved}: it holds the password for Docker volume codex-lb-data.` };
}

async function recordCodexLb(fixture: Fixture, saved: string) {
  for (const item of [{ kind: "docker", object: "volume", name: "codex-lb-data" }, { kind: "file", path: saved }] as const) {
    await recordReceipt(fixture.context.environment, "darwin", "model-gateway", item, "created");
  }
}

for (const [why, arrange] of [
  ["the volume does not carry Cairn's label", (docker: ModelGatewayDockerAdapter): ModelGatewayDockerAdapter => ({ ...docker, run: (argumentsList) =>
    argumentsList[0] === "volume" && argumentsList[1] === "inspect" ? Promise.resolve({ exitCode: 0, stdout: "\n" }) : docker.run(argumentsList) })],
] as const) void test(`uninstall that leaves codex-lb's volume because ${why} keeps its saved logins until a rerun finds the volume gone`, async () => sandbox(async (fixture) => {
  const { files, kept, containers, volumes, images } = await savedLoginHost(fixture);
  const docker = arrange(fakeDocker(containers, volumes, images));
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), docker }), 1);
  assert.ok(fixture.output.includes(`Would remove ${files.saved} once Docker volume codex-lb-data is gone.`), fixture.output.join("\n"));
  for (const run of ["first", "rerun"]) {
    fixture.output.length = 0;
    // By the rerun the install record is gone; a receipt may still name the file and the volume.
    if (run === "rerun") await recordCodexLb(fixture, files.saved);
    assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
    assert.deepEqual(fixture.output.filter((line) => line.includes(files.saved)), [kept], run);
    assert.equal(await readFile(files.saved, "utf8"), SAVED_LOGINS);
    if (process.platform !== "win32") assert.equal((await entryAt(files.saved))!.mode & 0o777, 0o600);
    assert.deepEqual(await Promise.all([files.operator, files.guest].map(entryAt)), [undefined, undefined]);
  }
  // With nothing else left to do, only the run with --yes says what it did.
  for (const [argumentsList, line] of [[[], `Would remove ${files.saved} once Docker volume codex-lb-data is gone.`], [["--yes"], kept]] as const) {
    fixture.output.length = 0;
    await runUninstallCommand(argumentsList, { ...uninstallContext(fixture), docker });
    assert.deepEqual(fixture.output.filter((printed) => printed.includes(files.saved)), [line], fixture.output.join("\n"));
  }
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: fakeDocker(new Map(), new Set(), new Set()) }), 0, fixture.output.join("\n"));
  assert.equal(await entryAt(dirname(files.saved)), undefined, fixture.output.join("\n"));
}));

void test("with Docker stopped, a gateway host's uninstall removes nothing", async () => sandbox(async (fixture) => {
  const { files } = await savedLoginHost(fixture);
  assert.equal(await uninstall(fixture, { docker: stoppedDocker }), 1, fixture.output.join("\n"));
  for (const path of [fixture.paths.recordPath, fixture.paths.configPath, ...Object.values(files)]) assert.ok(await entryAt(path), path);
}));

void test("uninstall removes codex-lb's saved logins after its volume, also when only the receipt names that volume", async () => {
  for (const recorded of [true, false]) await sandbox(async (fixture) => {
    const { files, kept, containers, volumes, images } = await savedLoginHost(fixture);
    if (!recorded) {
      const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
      delete record.modelGateway;
      await writeFile(fixture.paths.recordPath, JSON.stringify(record));
      containers.clear();
      await recordCodexLb(fixture, files.saved);
    }
    assert.equal(await uninstall(fixture, { docker: fakeDocker(containers, volumes, images) }), 0, fixture.output.join("\n"));
    assert.equal(fixture.output.filter((line) => line === "  Model gateway sign-ins").length, 1, fixture.output.join("\n"));
    const order = ["Removed Docker volume codex-lb-data.", `Removed ${files.saved}.`].map((line) => fixture.output.indexOf(line));
    assert.ok(order[0]! >= 0 && order[0]! < order[1]!, fixture.output.join("\n"));
    assert.equal(fixture.output.includes(kept), false);
    assert.equal(await entryAt(dirname(files.saved)), undefined, fixture.output.join("\n"));
  });
});

for (const [end, code] of [["stops with an error", 1], ["completes", 1]] as const) for (const removable of [true, false]) {
  if (removable && end === "completes") continue;
  void test(`an uninstall that ${end} after codex-lb's volume went ${removable ? "removes" : "names"} the saved logins once${removable ? "" : " when they cannot be removed"}`, async () => sandbox(async (fixture) => {
    const { files, containers, volumes, images } = await savedLoginHost(fixture);
    const fake = fakeDocker(containers, volumes, images);
    const docker: ModelGatewayDockerAdapter = { ...fake, run: async (argumentsList) => {
      if (argumentsList[0] !== "image" || argumentsList[1] !== "rm" || volumes.has("codex-lb-data")) return fake.run(argumentsList);
      // Uninstall never removes a Git checkout, so one in the file's place makes its removal fail.
      if (!removable) { await rm(files.saved, { recursive: true, force: true }); await mkdir(join(files.saved, ".git"), { recursive: true }); }
      if (end === "stops with an error") throw new Error("Docker went away");
      return fake.run(argumentsList);
    } };
    assert.equal(await uninstall(fixture, { docker }), code, fixture.output.join("\n"));
    const lines = fixture.output.filter((line) => line.includes(files.saved));
    assert.equal(lines.length, 1, fixture.output.join("\n"));
    assert.ok(lines[0]!.startsWith(removable ? `Removed ${files.saved}.` : `Could not remove ${files.saved}: `), lines[0]);
    assert.equal(await entryAt(files.saved) === undefined, removable);
    const stopped = fixture.output.indexOf("Cairn uninstall incomplete: Docker went away.");
    if (end === "stops with an error") assert.ok(stopped >= 0 && stopped < fixture.output.indexOf(lines[0]!), fixture.output.join("\n"));
  }));
}

void test("codex-lb's saved logins do not change before the person says yes, also when only the after-exit removal is left", async () => scratchHome(async ({ environment: base, root }) => {
  const environment = { ...base, LOCALAPPDATA: join(root, "local") };
  const { saved } = codexLoginPaths(join(root, "state", "cairn"));
  const node = join(dirname(receiptPath(environment, "win32")!), "tools", "node-v22.23.4", "node.exe");
  for (const path of [saved, node]) await put(path, SAVED_LOGINS);
  const fake = fakeDocker(new Map(), new Set(["codex-lb-data"]), new Set());
  let listings = 0, output: string[] = [];
  const run = (argumentsList: readonly string[], goneAfterPlanning: boolean) => {
    listings = 0; output = [];
    const docker: ModelGatewayDockerAdapter = { ...fake, run: (args) => goneAfterPlanning && args[0] === "volume" && args[1] === "ls" && ++listings > 1 ? Promise.resolve({ exitCode: 0, stdout: "" }) : fake.run(args) };
    return runUninstallCommand(argumentsList, { environment, platform: "win32", manager: absentCorpusSyncServiceManager, discoverLaunchdLabels: NO_LAUNCHD_JOBS, docker, print: (line) => output.push(line),
      discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }), runningProgram: node, runningProcess: { pid: 4321, parent: 99 }, removeAfterExit: () => Promise.resolve() });
  };
  assert.equal(await run([], true), 1, output.join("\n"));
  assert.ok(output.includes("Uninstall requires --yes; no changes made."), output.join("\n"));
  assert.deepEqual(output.filter((line) => line.includes(saved)), [`Would remove ${saved} once Docker volume codex-lb-data is gone.`]);
  assert.equal(await readFile(saved, "utf8"), SAVED_LOGINS);
  assert.equal(await run(["--yes"], false), 0, output.join("\n"));
  assert.deepEqual(output.filter((line) => line.includes(saved)), [`Kept ${saved}: it holds the password for Docker volume codex-lb-data.`]);
}));

void test("CAI-3159: a record-less rerun with no balancer evidence names an unused balancer volume and image until they are gone", async () => sandbox(async (fixture) => {
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const olderImage = `${TEAMCLAUDE_IMAGE.slice(0, TEAMCLAUDE_IMAGE.lastIndexOf(":"))}:1.0.0`;
  const containers = new Map([["codex-lb", CODEX_LB_IMAGE]]);
  const volumes = new Set(["teamclaude-data", "codex-lb-data"]);
  const images = new Set([olderImage, CODEX_LB_IMAGE]);
  const docker = fakeDocker(containers, volumes, images);
  const named = ["Left Docker volume teamclaude-data: no container uses it. Remove it with: docker volume rm teamclaude-data",
    `Left Docker image ${olderImage}: no container uses it. Remove it with: docker image rm ${olderImage}`];
  for (const run of [1, 2]) {
    fixture.output.length = 0;
    assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
    for (const line of named) assert.ok(fixture.output.includes(line), `${String(run)}: ${line}\n${fixture.output.join("\n")}`);
    assert.ok(!fixture.output.includes("Nothing to remove.") && !fixture.output.join("\n").includes("Removed Docker volume codex-lb-data"), fixture.output.join("\n"));
  }
  assert.deepEqual([volumes.size, images.size, containers.size], [2, 2, 1]);
  volumes.delete("teamclaude-data");
  images.delete(olderImage);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.some((line) => line.includes("Left Docker volume codex-lb-data")), fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Nothing to remove."));
}));

void test("CAI-3160: with Docker installed but not answering, a record-less rerun names the unchecked balancers instead of printing Nothing to remove", async () => sandbox(async (fixture) => {
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  const bin = join(fixture.root, "docker-bin");
  const stopped = fakeDocker(new Map(), new Set(["teamclaude-data"]), new Set(), false, process.platform === "win32" ? async () => (await entryAt(join(bin, "docker")))?.isFile() === true : undefined);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: stopped, environment: { ...fixture.context.environment, PATH: bin } }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), `no docker program: quiet\n${fixture.output.join("\n")}`);
  await put(join(bin, "docker"), "#!/bin/sh\n");
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: stopped, environment: { ...fixture.context.environment, PATH: bin } }), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Nothing to remove.") && fixture.output.includes("Start Docker to check balancer volumes and images."), fixture.output.join("\n"));
  // A container listing that fails never reads as "no container uses it".
  const docker = fakeDocker(new Map(), new Set(["teamclaude-data"]), new Set());
  const blind: ModelGatewayDockerAdapter = { ...docker, run: (argumentsList) => argumentsList[0] === "container" && argumentsList[1] === "ls" ? Promise.resolve({ exitCode: 1, stdout: "" }) : docker.run(argumentsList) };
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: blind }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Docker could not list the containers using teamclaude-data; check them with: docker container ls --all --filter volume=teamclaude-data")
    && !fixture.output.join("\n").includes("no container uses it"), fixture.output.join("\n"));
}));

void test("CAI-3180: Docker listing failures print once without local balancer evidence", async () => scratchHome(async ({ root }) => {
  const remaining: string[] = [];
  const docker: ModelGatewayDockerAdapter = { hostPath: (path) => Promise.resolve(path), run: (argumentsList) =>
    Promise.resolve(argumentsList[0] === "info" ? { exitCode: 0, stdout: "27" } : { exitCode: 1, stdout: "" }) };
  assert.equal(await discoverGateway(join(root, "state", "cairn"), docker, [], [], remaining, true), undefined);
  assert.deepEqual(remaining, ["Docker could not list balancer volumes and images."]);
}));


void test("uninstall removes a container the record never got an ID for before its volume, and leaves a foreign one", async () => {
  for (const label of ["1", ""]) await sandbox(async (fixture) => {
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    record.modelGateway = { resources: [{ kind: "volume", name: "cliproxyapi-data", created: true }],
      publicCaPath: join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem") };
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    const context = uninstallContext(fixture);
    await recordReceipt(context.environment, context.platform, "model-gateway", { kind: "docker", object: "container", name: "cliproxyapi" }, "created");
    const id = "d".repeat(64);
    const state = { container: true, volume: true };
    const removals: string[] = [];
    const docker: ModelGatewayDockerAdapter = { hostPath: (path) => Promise.resolve(path), run: (args) => {
      const reply = (exitCode: number, stdout = "") => Promise.resolve({ exitCode, stdout });
      const command = `${args[0]} ${args[1]}`;
      if (args[0] === "info") return reply(0, "27.0.0\n");
      if (command === "container inspect") return state.container ? reply(0, `${id} ${label}\n`) : reply(1);
      if (command === "container rm") { removals.push(args.at(-1)!); state.container = false; return reply(0); }
      if (command === "volume inspect") return reply(0, "1\n");
      // A foreign container holds its own volume, not Cairn's.
      if (command === "volume rm") { if (state.container && label !== "") return reply(1); state.volume = false; return reply(0); }
      if (command === "volume ls") return reply(0, state.volume ? "cliproxyapi-data\n" : "");
      return reply(0);
    } };
    assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
    // The receipt replay planned before the removal names the same ID again, which Docker accepts.
    assert.deepEqual([[...new Set(removals)], state.container, state.volume], label === "1" ? [[id], false, false] : [[], true, false], fixture.output.join("\n"));
  });
});

void test("uninstall removes a recorded container by its ID and leaves one Cairn did not create, whatever the receipt and label say", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.filter((entry) => entry.name !== "teamclaude-login")
    .map((entry) => entry.kind !== "container" ? entry : entry.name === "codex-lb" ? { ...entry, created: false } : { ...entry, containerId: fakeContainerId(entry.name) }) };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const context = uninstallContext(fixture);
  for (const name of ["teamclaude", "codex-lb"]) await recordReceipt(context.environment, context.platform, "model-gateway", { kind: "docker", object: "container", name }, "created");
  const fake = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  const removals: string[] = [];
  const docker: ModelGatewayDockerAdapter = { ...fake, run: (args, mode) => {
    const name = args.at(-1)!;
    if (args[1] === "inspect" && args.join(" ").includes(".Config.Labels")) {
      return Promise.resolve(gateway.containers.has(name) ? { exitCode: 0, stdout: `${fakeContainerId(name)} 1\n` } : { exitCode: 1, stdout: "", stderr: "Error: No such container" });
    }
    if (args[0] === "container" && args[1] === "rm") removals.push(name);
    return fake.run(args, mode);
  } };
  await uninstall(fixture, { docker });
  assert.deepEqual([...new Set(removals)], [fakeContainerId("teamclaude")], fixture.output.join("\n"));
  assert.equal(gateway.containers.has("codex-lb"), true);
  assert.ok(fixture.output.includes("Left Docker container codex-lb: Cairn did not create it."), fixture.output.join("\n"));
}));

/** A gateway with only codex-lb, its container and volume both in the receipt and carrying Cairn's label. */
async function codexUninstall(fixture: Fixture, recorded: Readonly<{ created: boolean; volumeCreated: boolean; volumeReceipt?: boolean; container?: false }>, live: string | undefined, commandPrefix?: string) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  record.modelGateway = { publicCaPath: join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem"), resources: [
    ...(recorded.container === false ? [] : [{ kind: "container", name: "codex-lb", image: CODEX_LB_IMAGE, volume: "codex-lb-data", ports: [2455, 1455], containerId: "c".repeat(64), created: recorded.created } as const]),
    { kind: "volume", name: "codex-lb-data", created: recorded.volumeCreated }] };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
  const context = uninstallContext(fixture);
  for (const [object, name, created] of [["volume", "codex-lb-data", recorded.volumeReceipt ?? recorded.volumeCreated], ["container", "codex-lb", true]] as const) {
    await recordReceipt(context.environment, context.platform, "model-gateway", { kind: "docker", object, name }, created ? "created" : "pre-existing");
  }
  const removals: string[] = [];
  const docker: ModelGatewayDockerAdapter = { ...(commandPrefix === undefined ? {} : { commandPrefix }), hostPath: (path) => Promise.resolve(path), run: (args) => {
    const reply = (exitCode: number, stdout = "", stderr = "") => Promise.resolve({ exitCode, stdout, stderr });
    const command = `${args[0]} ${args[1]}`;
    if (args[1] === "rm") { removals.push(`${args[0]} ${args.at(-1)}`); return reply(0); }
    if (args[0] === "info") return reply(0, "27.0.0\n");
    if (command === "container inspect") return live === undefined ? reply(1, "", "Error: No such container: codex-lb") : reply(0, args.join(" ").includes("Labels") ? `${live} 1\n` : `${live} ${CODEX_LB_IMAGE}\n`);
    if (command === "volume inspect") return reply(0, "1\n");
    return reply(0, command === "volume ls" ? "codex-lb-data\n" : "");
  } };
  await runUninstallCommand([], { ...uninstallContext(fixture), docker });
  const preview = fixture.output.splice(0);
  const code = await uninstall(fixture, { docker });
  return { code, preview, removals: removals.filter((line) => !line.startsWith("image")) };
}

void test("uninstall and its receipt replay leave a container whose ID is not the recorded one", async () => sandbox(async (fixture) => {
  const { code, removals, preview } = await codexUninstall(fixture, { created: true, volumeCreated: true }, "d".repeat(64), "docker --host ssh://cairn@gateway");
  assert.deepEqual([code, removals], [0, []], fixture.output.join("\n"));
  for (const output of [preview, fixture.output]) {
    assert.ok(output.includes("Left Docker container codex-lb: not the container the install created."), output.join("\n"));
    assert.ok(output.includes("Left Docker volume codex-lb-data: Cairn did not create its container. Remove it with: docker --host ssh://cairn@gateway volume rm codex-lb-data"), output.join("\n"));
    assert.equal(output.some((line) => /Would remove Docker (?:container|volume)/u.test(line)), false, output.join("\n"));
  }
}));

void test("uninstall keeps a volume whose container Cairn did not create and says how to remove it", async () => sandbox(async (fixture) => {
  const { code, removals } = await codexUninstall(fixture, { created: false, volumeCreated: true }, undefined);
  assert.deepEqual([code, removals], [0, []], fixture.output.join("\n"));
  const line = "Left Docker volume codex-lb-data: Cairn did not create its container. Remove it with: docker volume rm codex-lb-data";
  assert.equal(fixture.output.filter((entry) => entry === line).length, 1, fixture.output.join("\n"));
}));

void test("uninstall keeps a volume the record gives to its owner, whatever the receipt and label say", async () => sandbox(async (fixture) => {
  const { removals } = await codexUninstall(fixture, { created: false, volumeCreated: false, volumeReceipt: true, container: false }, undefined);
  assert.equal(removals.includes("volume codex-lb-data"), false, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Left Docker volume codex-lb-data: Cairn did not create it."), fixture.output.join("\n"));
}));

void test("uninstall names the endpoints in the preview and before removal, only for the Gemini volume", async () => {
  const gemini = (listed: string, config: string, exitCode = 0) => ({
    run: (args: readonly string[]) => Promise.resolve({ exitCode: 0, stdout: args[0] === "info" ? "29.0.0" : args[1] === "ls" ? listed : args[1] === "inspect" ? "1\n" : "" }),
    runWithInput: (_args: readonly string[], _input: unknown, _signal: unknown, output?: (chunk: string, stream: "stdout") => void) => {
      output?.(`\0${config}`, "stdout");
      return Promise.resolve({ exitCode });
    },
  }) as unknown as ModelGatewayDockerAdapter;
  const record = (name: string, created = true) => ({ publicCaPath: "/unused", resources: [{ kind: "volume" as const, name, created }] });
  const stored = JSON.stringify({ "api-keys": { "openai-compatibility": [{ name: "local" }] } });
  const named = "Endpoints and their keys are deleted too: local.";
  const mentions = (lines: readonly string[]) => lines.filter((line) => line.includes("ndpoints"));
  const present = gemini("cliproxyapi-data", stored);
  assert.deepEqual(mentions(await previewGateway(record("cliproxyapi-data"), present)), [named]);
  const printed: string[] = [];
  await removeGateway(record("cliproxyapi-data"), present, (line) => printed.push(line), []);
  assert.equal(printed[0], named, printed.join("\n"));
  for (const [gateway, adapter, expected] of [
    [record("cliproxyapi-data", false), present, []], [record("codex-lb-data"), present, []],
    [record("cliproxyapi-data"), gemini("", stored), []], [record("cliproxyapi-data"), gemini("cliproxyapi-data", "{}"), ["Any endpoints and paid OpenAI keys are deleted too."]],
    [record("cliproxyapi-data"), gemini("cliproxyapi-data", JSON.stringify({ "api-keys": {} })), []],
    [record("cliproxyapi-data"), gemini("cliproxyapi-data", stored, 1), ["Any endpoints and paid OpenAI keys are deleted too."]],
  ] as const) assert.deepEqual(mentions(await previewGateway(gateway, adapter)), expected);
});

void test("the preview's removal command for an owner's volume uses the gateway's Docker command", async () => {
  const adapter = { commandPrefix: "docker -H ssh://owner@gateway", run: () => Promise.resolve({ exitCode: 1, stdout: "" }) } as unknown as ModelGatewayDockerAdapter;
  assert.deepEqual(await previewGateway({ publicCaPath: "/unused", resources: [{ kind: "volume", name: "codex-lb-data", created: false }] }, adapter),
    ["Left Docker volume codex-lb-data: it existed before the install. Remove it with: docker -H ssh://owner@gateway volume rm codex-lb-data"]);
});

/** A gateway host whose teamclaude-data answers `inspect` as given; previews, then uninstalls. */
async function uninstallWithVolume(fixture: Fixture, inspect: Readonly<{ exitCode: number; stdout: string }>, present = true) {
  const gateway = await gatewayHost(fixture);
  if (!present) gateway.volumes.delete("teamclaude-data");
  const context = uninstallContext(fixture);
  await recordReceipt(context.environment, context.platform, "model-gateway", { kind: "docker", object: "volume", name: "teamclaude-data" }, "created");
  const fake = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  const docker: ModelGatewayDockerAdapter = { ...fake, commandPrefix: "docker --host ssh://cairn@gateway",
    run: (args, mode) => args[1] === "inspect" && args[0] === "volume" && args.at(-1) === "teamclaude-data" ? Promise.resolve(inspect) : fake.run(args, mode) };
  await runUninstallCommand([], { ...uninstallContext(fixture), docker });
  const preview = fixture.output.splice(0);
  const code = await uninstall(fixture, { docker });
  const about = (output: readonly string[]) => output.filter((line) => line.includes("teamclaude-data"));
  return { code, gateway, preview: about(preview), run: about(fixture.output), output: fixture.output };
}

void test("CAI-6752: uninstall keeps a volume without Cairn's label, names it once, and removes the labelled one", async () => sandbox(async (fixture) => {
  const { code, gateway, preview, run, output } = await uninstallWithVolume(fixture, { exitCode: 0, stdout: "\n" });
  const line = "Left Docker volume teamclaude-data: it does not carry Cairn's label. Remove it with: docker --host ssh://cairn@gateway volume rm teamclaude-data";
  assert.deepEqual([code, preview, run, [...gateway.volumes]], [0, [line], [line], ["teamclaude-data"]], output.join("\n"));
  assert.ok(output.includes("Removed Docker volume codex-lb-data."), output.join("\n"));
}));

void test("CAI-6752: uninstall keeps a volume whose label cannot be read and does not exit 0", async () => sandbox(async (fixture) => {
  const { code, gateway, preview, run, output } = await uninstallWithVolume(fixture, { exitCode: 1, stdout: "" });
  const line = "Left Docker volume teamclaude-data: Docker could not read its label. Check it with: docker --host ssh://cairn@gateway volume inspect teamclaude-data";
  assert.deepEqual([code, preview, run, [...gateway.volumes]], [1, [line], [line], ["teamclaude-data"]], output.join("\n"));
  assert.ok(await readFile(fixture.paths.recordPath), "the record stays for a rerun");
}));

void test("CAI-6752: the preview and the run both call a volume that is gone already absent", async () => sandbox(async (fixture) => {
  const { code, preview, run, output } = await uninstallWithVolume(fixture, { exitCode: 1, stdout: "" }, false);
  const line = "Already absent: Docker volume teamclaude-data.";
  assert.deepEqual([code, preview, run], [0, [line], [line]], output.join("\n"));
}));

void test("CAI-6752: every leftover command names the gateway's Docker", async () => scratchHome(async ({ root }) => {
  const state = join(root, "state", "cairn");
  await put(join(state, "model-gateway", "teamclaude-ca.pem"), "public CA\n");
  const host = "docker --host ssh://cairn@gateway";
  const image = `${TEAMCLAUDE_IMAGE.slice(0, TEAMCLAUDE_IMAGE.lastIndexOf(":"))}:1.0.0`;
  type Answer = Readonly<{ exitCode: number; stdout: string }>;
  const ok = (stdout = ""): Answer => ({ exitCode: 0, stdout });
  const fails: Answer = { exitCode: 1, stdout: "" };
  const table: readonly Readonly<{ answers: Readonly<Record<string, Answer>>; lines: readonly string[] }>[] = [
    { answers: { "container ls": ok("id\n") }, lines: [
      `Docker container teamclaude could not be inspected; check it with: ${host} container inspect teamclaude`,
      `Left Docker volume teamclaude-data: a container uses it. Check with: ${host} container ls --all --filter volume=teamclaude-data`] },
    { answers: { "container inspect": ok(`id other:1 teamclaude-data\n`) }, lines: [
      `Left Docker container teamclaude: it runs other:1, not a Cairn balancer image. Remove it with: ${host} container rm --force teamclaude`] },
    { answers: { "volume ls": fails }, lines: [`Docker volume teamclaude-data could not be listed; check it with: ${host} volume ls`] },
    { answers: {}, lines: [
      `Left Docker volume teamclaude-data: no container uses it. Remove it with: ${host} volume rm teamclaude-data`,
      `Left Docker image ${image}: no container uses it. Remove it with: ${host} image rm ${image}`,
      `Left Docker image ${TEAMCLAUDE_IMAGE}: Docker refused to remove it. Remove it with: ${host} image rm ${TEAMCLAUDE_IMAGE}`] },
    { answers: { "container ls": fails }, lines: [
      `Docker could not list the containers using teamclaude-data; check them with: ${host} container ls --all --filter volume=teamclaude-data`,
      `Docker could not list the containers using ${image}; check them with: ${host} container ls --all --filter ancestor=${image}`] },
  ];
  for (const { answers, lines } of table) {
    const docker: ModelGatewayDockerAdapter = { commandPrefix: host, hostPath: (path) => Promise.resolve(path), run: (args) => {
      const command = `${args[0]} ${args[1]}`;
      const name = args.find((argument) => argument.startsWith("name=^"))?.slice("name=^".length, -1);
      const usual = command === "volume ls" ? ok(`${name}\n`) : command === "image ls" ? ok(args.at(-1) === image.slice(0, -":1.0.0".length) ? `${image}\n` : "")
        : command === "container ls" ? ok() : args[0] === "info" ? ok("27") : fails;
      return Promise.resolve(answers[command] ?? usual);
    } };
    const printed: string[] = [];
    await discoverGateway(state, docker, printed, printed, printed, true);
    await removeGateway({ publicCaPath: "/unused", resources: [{ kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [], created: true }] },
      docker, (line) => printed.push(line), []);
    for (const line of lines) assert.ok(printed.includes(line), `${line}\n${printed.join("\n")}`);
  }
}));

void test("CAI-6752: a Gemini volume that stays is not said to take its endpoints", async () => {
  const printed: string[] = [];
  const docker: ModelGatewayDockerAdapter = { hostPath: (path) => Promise.resolve(path), run: (args) => Promise.resolve(
    args[0] === "info" ? { exitCode: 0, stdout: "27" } : args[0] === "volume" && args[1] === "ls" ? { exitCode: 0, stdout: "cliproxyapi-data\n" }
      : args[0] === "volume" && args[1] === "inspect" ? { exitCode: 0, stdout: "\n" } : { exitCode: 1, stdout: "" }) };
  const gateway = { publicCaPath: "/unused", resources: [{ kind: "volume" as const, name: "cliproxyapi-data", created: true }] };
  printed.push(...await previewGateway(gateway, docker));
  await removeGateway(gateway, docker, (line) => printed.push(line), []);
  assert.ok(printed.length === 2 && printed.every((line) => line.startsWith("Left Docker volume cliproxyapi-data:")), printed.join("\n"));
});

/** The fake Docker, answering the inspect that keeping asks for. */
const IMAGE_ID = `sha256:${"a".repeat(64)}`;
function keepingDocker(gateway: Awaited<ReturnType<typeof gatewayHost>>, restart = "always", stopped: readonly string[] = []): ModelGatewayDockerAdapter {
  const inner = fakeDocker(gateway.containers, gateway.volumes, gateway.images);
  return { ...inner, run: (argumentsList) => {
    const name = argumentsList.at(-1)!;
    if (argumentsList[0] === "context") return Promise.resolve({ exitCode: 0, stdout: "made-up\n" });
    if (argumentsList[0] === "image" && argumentsList[1] === "inspect") return Promise.resolve(gateway.images.has(name) ? { exitCode: 0, stdout: `${IMAGE_ID}\n` } : { exitCode: 1, stdout: "" });
    if (argumentsList[1] !== "inspect" || !argumentsList[3]!.includes("RestartPolicy")) return inner.run(argumentsList);
    const image = gateway.containers.get(name);
    return Promise.resolve(image === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: `${fakeContainerId(name)} sha256:${name} ${image} ${String(!stopped.includes(name))} ${restart}\n` });
  } };
}

const keptFolder = (fixture: Fixture) => join(fixture.paths.home, ".kept-model-gateways");

async function changeRecord(fixture: Fixture, change: (record: InstallRecord) => void) {
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  change(record);
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));
}

async function keptHost(fixture: Fixture) {
  const gateway = await gatewayHost(fixture), logins = codexLoginPaths(fixture.paths.cairnState);
  const keys = join(fixture.paths.cairnState, "connector", "gateway-keys", "keys.json");
  for (const path of [...Object.values(logins), keys]) await put(path, `synthetic ${path.slice(-9)}\n`);
  return { ...gateway, docker: keepingDocker(gateway), keys, logins };
}

type WslFailure = "create" | "start" | "register reply lost" | "register failed readback" | "confirm" | "distribution" | "linux" | "endpoint" | "notes" | "manifest" | "manifest cleanup" | "readback" | "old removal";
async function wslKeepFixture(fixture: Fixture, failure?: WslFailure, contextShape: "array" | "object" = "array", processImage = "wsl.exe") {
  const gateway = await keptHost(fixture);
  const name = "kept-model-gateways-wsl", oldName = "cairn-wsl-holder", distro = "Ubuntu Gateway";
  const socket = "unix:///run/synthetic-docker-socket";
  const folder = keptFolder(fixture);
  const events: string[] = [];
  const environment = { ...fixture.context.environment, LOCALAPPDATA: join(fixture.root, "local"), SystemRoot: "C:\\Windows", USERPROFILE: "C:\\fixture" };
  const spec = wslHolderSpec({ platform: "win32", architecture: "x64", environment });
  const launcherPath = win32.join(folder, `${name}.ps1`);
  const encode = (value: string) => Buffer.from(value).toString("base64");
  const fields = [
    `Task/Actions/Exec/Command=${encode(win32.join(win32.dirname(launcherPath), `cairn-task-host-${"a".repeat(64)}.exe`))}`,
    `Task/Actions/Exec/Arguments=${encode(`"${launcherPath}"`)}`,
    `Task/Settings/Enabled=${encode("true")}`,
  ];
  const definitions = [{ path: `windows-task:\\${name}`, text: fields.join("\n") }, { path: launcherPath, text: "launcher definition" }];
  const oldDefinitions = [{ path: `windows-task:\\${oldName}`, text: "old task definition" }];
  const docker = { ...gateway.docker, commandPrefix: "wsl.exe --exec docker" };
  let exists = false, running = false, oldExists = true, now = 0;
  let savedDefinition = definitions;
  let problem = failure;
  const runtime: KeptWslRuntime = {
    program: () => spec.program,
    run: (program, args) => {
      if (program.endsWith("tasklist.exe")) {
        events.push("read child");
        const processes = [["wsl.exe", 77], [processImage, problem === "confirm" ? 78 : 42]] as const;
        const filter = args[args.indexOf("/FI") + 1];
        const rows = processes.filter(([image]) => !args.includes("/FI") || filter === `IMAGENAME eq ${image}`);
        return Promise.resolve({ exitCode: 0, stdout: rows.map(([image, pid]) => `"${image}","${pid}","Console","1","1 K"\r\n`).join(""), stderr: "" });
      }
      assert.equal(program, spec.program);
      if (args[0] === "--exec") {
        assert.deepEqual(args, ["--exec", "printenv", "WSL_DISTRO_NAME"]);
        return Promise.resolve({ exitCode: 0, stdout: `${distro}\n`, stderr: "" });
      }
      assert.deepEqual(args.slice(0, 3), ["--distribution", distro, "--exec"]);
      if (args[3] === "ps") {
        events.push("read linux");
        assert.deepEqual(args.slice(3), ["ps", "-ww", "-eo", "pid=,ppid=,args="]);
        const shell = `1 0 sh -c sleep infinity & wait ${name}\n`;
        return Promise.resolve({ exitCode: 0, stdout: problem === "linux" ? shell + "2 9 sleep infinity\n" : shell + "2 1 sleep infinity\n", stderr: "" });
      }
      if (args[4] === "context") {
        assert.deepEqual(args.slice(3), ["docker", "context", "inspect"]);
        const host = problem === "endpoint" ? "ssh://remote/" : socket;
        const context = { Endpoints: { docker: { Host: host } } };
        return Promise.resolve({ exitCode: 0, stdout: JSON.stringify(contextShape === "array" ? [context] : context), stderr: "" });
      }
      assert.deepEqual(args.slice(3, 15), ["env", "-u", "DOCKER_HOST", "-u", "DOCKER_CONTEXT", "docker", "--host", socket, "container", "inspect", "--format", "{{.Id}}"]);
      return Promise.resolve({ exitCode: 0, stdout: problem === "distribution" ? "different-container\n" : args.slice(15).map(fakeContainerId).join("\n"), stderr: "" });
    },
    manager: (directory) => {
      assert.equal(directory, folder);
      return {
        render: (neutral) => {
          assert.deepEqual(neutral, { ...spec, target: { kind: "windows-task", taskName: name }, workingDirectory: folder,
            arguments: ["--distribution", distro, "--exec", "sh", "-c", "sleep infinity & wait", name] });
          return Promise.resolve({ status: "rendered", name, definitions });
        },
        register: () => {
          events.push("register");
          if (problem === "create" || problem === "start") return Promise.resolve({ outcome: "failed", name, step: problem, message: `could not ${problem} task` });
          exists = true;
          running = true;
          events.push("start");
          if (problem === "register reply lost") return Promise.reject(new Error("registration reply lost"));
          if (problem === "register failed readback") return Promise.resolve({ outcome: "failed", name, step: "read-back", message: "registration readback failed" });
          return Promise.resolve({ outcome: "registered", name, path: launcherPath, definitionPath: launcherPath });
        },
        inspect: (_target, detail) => Promise.resolve(exists
          ? { status: "present", name, definitions: savedDefinition, loaded: running, running, assetHealth: { host: "ok" }, ...(detail?.processIds ? { processIds: [42] } : {}) }
          : { status: "absent", name }),
        start: () => {
          assert.equal(exists && !running, true);
          events.push("restart existing");
          running = true;
          savedDefinition = definitions;
          return Promise.resolve({ outcome: "started", name, definitionPath: launcherPath });
        },
        remove: (target: typeof spec.target, expected: unknown) => {
          assert.deepEqual(target, { kind: "windows-task", taskName: name });
          assert.deepEqual(expected, definitions);
          assert.equal(exists, true);
          events.push("roll back neutral");
          exists = running = false;
          return Promise.resolve({ outcome: "removed" as const, name, definitionPath: launcherPath });
        },
      };
    },
    clock: { now: () => now, wait: (milliseconds) => { now += milliseconds; return Promise.resolve(); } },
  };
  const operations = process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations;
  const folderIO = {
    secure: (path: string) => process.platform === "win32" ? securePrivateDirectory(path) : chmod(path, 0o700),
    isPrivate: () => Promise.resolve(true),
    operations: { ...operations,
      commitReplacing: async (source: string, target: string) => {
        if (problem === "notes" && target === join(folder, "remove.txt") && exists) throw new Error("notes write failed");
        await operations.commitReplacing(source, target);
      },
      commitWithoutReplacing: async (source: string, target: string) => {
        await operations.commitWithoutReplacing(source, target);
        assert.equal(target, join(folder, "kept.json"));
        if (problem === "manifest" || problem === "manifest cleanup") throw new ConfigPublicationError("unconfirmed", "manifest write failed after publication");
        if (problem === "readback") await writeFile(join(folder, "teamclaude-ca.pem"), "different CA");
      },
      removeFile: (path: string) => problem === "manifest cleanup" && path === join(folder, "kept.json")
        ? Promise.reject(new Error("destination still in use")) : operations.removeFile(path),
    },
  };
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
  const keep = () => decideKeeping({ requested: true, home: fixture.paths.home, cairnState: fixture.paths.cairnState, configPath: fixture.paths.configPath,
    platform: "win32", record, receipt: [], docker, address: undefined, environment, wsl: runtime, folderIO });
  await recordReceipt(environment, "win32", "setup", { kind: "windows-task", taskName: oldName }, "created");
  const receipt = await loadReceipt(environment, "win32", undefined);
  const replay = async () => {
    const decision = await keep();
    assert.ok("keeping" in decision && decision.keeping);
    const context: ReplayContext = { ...uninstallContext(fixture), platform: "win32", keeping: decision.keeping, docker, launchd: undefined, github: undefined, ask: undefined, removeAgentClis: false,
      windowsHolder: () => ({ spec, manager: {
        inspect: () => Promise.resolve(oldExists ? { status: "present", name: oldName, definitions: oldDefinitions, running: true, loaded: true } : { status: "absent", name: oldName }),
        render: () => Promise.resolve({ status: "rendered", name: oldName, definitions: oldDefinitions }),
        remove: async () => {
          events.push("remove old");
          assert.ok(await entryAt(join(folder, "kept.json")));
          if (problem === "old removal") return { outcome: "failed", name: oldName, step: "remove", message: "old task removal failed" };
          oldExists = false;
          return { outcome: "removed", name: oldName, definitionPath: "old launcher" };
        },
      } }),
    };
    await removeRecordedWindowsHolder(receipt, context, undefined);
    return decision.keeping;
  };
  const setProblem = (next?: WslFailure) => { problem = next; };
  const disableTask = () => {
    running = false;
    savedDefinition = definitions.map(({ path, text }) => ({ path, text: text.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U=") }));
  };
  return { definitions, distro, socket, events, folder, name, replay, setProblem, disableTask, oldExists: () => oldExists, neutralExists: () => exists };
}

void test("WSL uninstall confirms the new holder before removing the old task and saves its definition and removal commands", async () => sandbox(async (fixture) => {
  const wsl = await wslKeepFixture(fixture);
  const keeping = await wsl.replay();
  assert.deepEqual(wsl.events, ["register", "start", "read child", "read linux", "remove old"]);
  assert.equal(wsl.oldExists(), false);
  const manifest = JSON.parse(await readFile(join(wsl.folder, "kept.json"), "utf8")) as { wslHolder?: unknown };
  assert.deepEqual(manifest.wslHolder, { name: wsl.name, distribution: wsl.distro, socket: wsl.socket, definitions: wsl.definitions });
  const notes = await readFile(join(wsl.folder, "remove.txt"), "utf8");
  const end = "schtasks.exe /End /TN '\\kept-model-gateways-wsl'", remove = "schtasks.exe /Delete /TN '\\kept-model-gateways-wsl' /F";
  const taskRemoval = `${end}\n${remove}\n`;
  assert.ok(notes.includes(taskRemoval), notes);
  assert.ok(keeping.closing().includes(`  ${remove}`));
  assert.ok(notes.includes(`wsl.exe --distribution 'Ubuntu Gateway' --exec env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host ${quoted(wsl.socket, "win32")} container rm`), notes);
  assert.ok(notes.includes(quoted(fakeContainerId("teamclaude"), "win32")), notes);
  const cleanup = notes.slice(notes.indexOf(taskRemoval) + taskRemoval.length).trimEnd();
  assert.match(cleanup, /^for \(\$attempt = 1; \$attempt -le 20; \$attempt\+\+\) \{/u);
  assert.ok(cleanup.includes(`Remove-Item -LiteralPath '${wsl.folder.replaceAll("'", "''")}' -Recurse -Force -ErrorAction Stop; break`), cleanup);
  assert.match(cleanup, /catch \{ if \(\$attempt -eq 20\) \{ throw \}; Start-Sleep -Milliseconds 250 \}/u);
  assert.deepEqual(keeping.closing().slice(-5, -1), cleanup.split("\n").map(line => `  ${line}`));
  assert.equal((await wsl.replay()).earlier, true);
  assert.deepEqual(wsl.events, ["register", "start", "read child", "read linux", "remove old"]);
  if (process.platform === "win32") {
    const lockedFile = join(wsl.folder, "cairn-task-host-fixture.exe");
    const result = await runScript(undefined, "kept-folder-cleanup", `
& {
  $ErrorActionPreference = 'Continue'
  $lock = [IO.File]::Open(${quoted(lockedFile, "win32")}, 'CreateNew', 'Write', 'None')
  $fixture = @{waits=0}
  function Start-Sleep {
    param([int]$Milliseconds)
    $fixture.waits++
    $lock.Dispose()
  }
  try {
${cleanup}
    Emit $fixture
  } finally { $lock.Dispose() }
}
`);
    assert.ok("answer" in result, JSON.stringify(result));
    assert.equal(result.answer.waits, 1);
    assert.equal(await entryAt(wsl.folder), undefined);
  }
}));

void test("WSL uninstall leaves the old task and prints the failed handover step when the new holder is unconfirmed", async () => {
  const cases = [["create", "could not create task"], ["start", "could not start task"],
    ["confirm", "did not start its WSL process in Ubuntu Gateway"], ["linux", "did not start its WSL process in Ubuntu Gateway"],
    ["endpoint", "must use a local Unix socket"], ["distribution", "does not hold the recorded gateway containers"]] as const;
  for (const [failure, detail] of cases) await sandbox(async (fixture) => {
    const wsl = await wslKeepFixture(fixture, failure);
    await assert.rejects(wsl.replay(), (error: unknown) => error instanceof Error
      && error.message.startsWith("Kept service cairn-wsl-holder. Could not hand over the WSL holder:") && error.message.includes(detail));
    assert.equal(wsl.oldExists(), true);
    assert.equal(wsl.events.includes("remove old"), false);
    assert.equal(await entryAt(join(wsl.folder, "kept.json")), undefined);
    const notes = await readFile(join(wsl.folder, "remove.txt"), "utf8");
    assert.match(notes, /^schtasks\.exe \/Delete \/TN '\\kept-model-gateways-wsl' \/F$/mu);
    assert.equal(wsl.neutralExists(), false);
  });
});

void test("WSL uninstall rolls back the new holder when task registration loses its reply or readback", async () => {
  for (const problem of ["register reply lost", "register failed readback"] as const) await sandbox(async (fixture) => {
    const wsl = await wslKeepFixture(fixture, problem);
    await assert.rejects(wsl.replay(), /registration (?:reply lost|readback failed)/u);
    assert.equal(wsl.oldExists(), true);
    assert.equal(wsl.neutralExists(), false);
    assert.deepEqual(wsl.events, ["register", "start", "roll back neutral"]);
  });
});

void test("WSL uninstall accepts wslhost in the replacement task job when Linux confirms the holder", async () => sandbox(async (fixture) => {
  const wsl = await wslKeepFixture(fixture, undefined, "array", "wslhost.exe");
  await wsl.replay();
  assert.deepEqual(wsl.events, ["register", "start", "read child", "read linux", "remove old"]);
}));

void test("WSL uninstall rolls back a newly registered holder when notes, manifest or readback fail", async () => {
  for (const [failure, detail] of [["notes", "notes write failed"], ["manifest", "manifest write failed"], ["readback", "could not be read back"]] as const) await sandbox(async (fixture) => {
    const wsl = await wslKeepFixture(fixture, failure);
    await assert.rejects(wsl.replay(), new RegExp(detail, "u"));
    assert.equal(wsl.oldExists(), true);
    assert.equal(wsl.neutralExists(), false);
    assert.deepEqual(wsl.events, ["register", "start", "read child", "read linux", "roll back neutral"]);
    assert.equal(await entryAt(join(wsl.folder, "kept.json")), undefined);
    wsl.setProblem();
    await wsl.replay();
    assert.equal(wsl.oldExists(), false);
  });
});

void test("WSL uninstall preserves the saved holder on failed confirmation and retries its disabled Scheduler definition", async () => sandbox(async (fixture) => {
  const wsl = await wslKeepFixture(fixture, "old removal");
  await assert.rejects(wsl.replay(), /Cannot confirm cairn-wsl-holder removal/u);
  const path = join(wsl.folder, "kept.json");
  const original = await readFile(path, "utf8");
  const manifest = JSON.parse(original) as { wslHolder: { definitions: { text: string }[] } };
  manifest.wslHolder.definitions[0]!.text = manifest.wslHolder.definitions[0]!.text.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U=");
  const saved = JSON.stringify(manifest);
  await writeFile(path, saved);
  wsl.disableTask();
  wsl.setProblem("confirm");
  await assert.rejects(wsl.replay(), /did not start its WSL process/u);
  assert.equal(wsl.neutralExists(), true);
  assert.equal(wsl.oldExists(), true);
  assert.equal(wsl.events.includes("roll back neutral"), false);
  assert.equal(await readFile(path, "utf8"), saved);
  wsl.setProblem();
  assert.equal((await wsl.replay()).earlier, true);
  assert.equal(wsl.oldExists(), false);
  assert.equal(wsl.events.filter(event => event === "register").length, 1);
}));

void test("WSL uninstall can retry after unconfirmed publication leaves a valid kept manifest", async () => sandbox(async (fixture) => {
  const wsl = await wslKeepFixture(fixture, "manifest cleanup");
  await assert.rejects(wsl.replay(), /Could not discard the kept manifest: destination still in use/u);
  assert.equal(wsl.oldExists(), true);
  assert.equal(wsl.neutralExists(), false);
  const path = join(wsl.folder, "kept.json");
  const saved = await readFile(path, "utf8");
  wsl.setProblem();
  assert.equal((await wsl.replay()).earlier, true);
  assert.equal(wsl.oldExists(), false);
  assert.equal(wsl.neutralExists(), true);
  assert.equal(await readFile(path, "utf8"), saved);
}));

void test("WSL uninstall accepts a singleton Docker context object as well as the one-item array", async () => sandbox(async (fixture) => {
  const wsl = await wslKeepFixture(fixture, undefined, "object");
  await wsl.replay();
  assert.equal(wsl.oldExists(), false);
}));

void test("uninstall --keep-gateways leaves every gateway object and copies their files, and later runs leave them too", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture), folder = keptFolder(fixture);
  const keys = await readFile(gateway.keys, "utf8");
  const run = (argumentsList: string[]) => runUninstallCommand(argumentsList, { ...uninstallContext(fixture), docker: gateway.docker });
  assert.equal(await run(["--keep-gateways"]), 1);
  assert.ok(fixture.output.includes("  Model gateways, still running: teamclaude, codex-lb"), fixture.output.join("\n"));
  assert.equal(fixture.output.some((line) => line.includes("gateway sign-ins") || line.startsWith("Would remove Docker")), false, fixture.output.join("\n"));
  assert.equal(await entryAt(folder), undefined);
  fixture.output.length = 0;
  assert.equal(await run(["--yes", "--keep-gateways"]), 0, fixture.output.join("\n"));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size, gateway.images.size], [3, 2, 2]);
  assert.equal(await readFile(join(folder, "keys.json"), "utf8"), keys);
  for (const name of ["codex-lb-logins.json", "codex-lb-operator.json", "codex-lb-guest.json", "teamclaude-ca.pem"]) assert.ok(await entryAt(join(folder, name)), name);
  for (const path of [gateway.logins.saved, gateway.keys, gateway.publicCaPath, fixture.paths.recordPath]) assert.equal(await entryAt(path), undefined, path);
  assert.ok(fixture.output.includes(`  docker volume rm 'teamclaude-data' 'codex-lb-data'`), fixture.output.join("\n"));
  if (process.platform !== "win32") assert.equal((await entryAt(join(folder, "kept.json")))!.mode & 0o777, 0o600);
  for (const argumentsList of [["--yes"], ["--yes", "--keep-gateways"]]) {
    fixture.output.length = 0;
    assert.equal(await run(argumentsList), 0, fixture.output.join("\n"));
    assert.deepEqual([gateway.containers.size, gateway.volumes.size, gateway.images.size], [3, 2, 2]);
    assert.equal(fixture.output.some((line) => line.startsWith("Left Docker") || line.startsWith("Removed Docker")), false, fixture.output.join("\n"));
    assert.ok(fixture.output.some((line) => line.includes("kept by an earlier uninstall")), fixture.output.join("\n"));
  }
}));

void test("an incomplete kept folder stops a plain uninstall, and --keep-gateways finishes it", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await mkdir(keptFolder(fixture), { mode: 0o700 });
  assert.equal(await uninstall(fixture, { docker: gateway.docker }), 1);
  assert.ok(fixture.output.some((line) => line.includes("is incomplete") && line.includes("cairn uninstall --keep-gateways")), fixture.output.join("\n"));
  assert.ok(await entryAt(fixture.paths.recordPath));
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: gateway.docker }), 0, fixture.output.join("\n"));
  assert.ok(await entryAt(join(keptFolder(fixture), "kept.json")));
}));

void test("a container Cairn only uses is left out of the removal commands, and a home with a space stays one argument", async () => {
  const spaced = await mkdtemp(join(tmpdir(), "a home "));
  try { await sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await changeRecord(fixture, (record) => { record.modelGateway = { ...record.modelGateway!,
    resources: record.modelGateway!.resources.map((resource) => resource.name.startsWith("codex-lb") ? { ...resource, created: false } : resource) }; });
  const earlier = "teamclaude:0.0.1";
  await recordReceipt(fixture.context.environment, "darwin", "model-gateway", { kind: "docker", object: "image", name: earlier, id: IMAGE_ID }, "created");
  gateway.images.add(earlier);
  const context = { ...uninstallContext(fixture), docker: keepingDocker(gateway, "no") };
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], context), 0, fixture.output.join("\n"));
  const notes = await readFile(join(keptFolder(fixture), "remove.txt"), "utf8");
  assert.match(notes, /^docker container rm --force 'teamclaude' 'teamclaude-login'$/mu);
  assert.match(notes, /^docker volume rm 'teamclaude-data'$/mu);
  assert.ok(notes.split("\n").some((line) => line.startsWith("docker image rm ") && line.includes(`'${earlier}'`)), notes);
  assert.ok(notes.startsWith("# Written for Docker context made-up.\n"), notes);
  assert.ok(notes.includes("\n# This folder holds the only saved password for volume codex-lb-data.\n"), notes);
  assert.match(notes, /^# Not made by Cairn, so not listed: codex-lb, codex-lb-data, /mu);
  assert.ok(fixture.output.includes("  codex-lb will not start again by itself after a restart."), fixture.output.join("\n"));
  assert.equal(notes.trimEnd().split("\n").at(-1), `rm -rf '${keptFolder(fixture)}'`, notes);
  assert.ok(notes.includes("\n# Only after the commands above worked:\n"), notes);
  assert.match(keptFolder(fixture), / /u);
  assert.equal(quoted("/srv/a b/o'k", "darwin"), `'/srv/a b/o'\\''k'`);
  assert.equal(quoted("D:\\a b\\o'k", "win32"), `'D:\\a b\\o''k'`);
  }, spaced); } finally { await rm(spaced, { recursive: true, force: true }); }
});

void test("a stopped gateway is named as stopped, and the sign-in helper in neither line", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  const docker = keepingDocker(gateway, "always", ["codex-lb", "teamclaude-login"]);
  assert.equal(await runUninstallCommand(["--keep-gateways"], { ...uninstallContext(fixture), docker }), 1);
  assert.deepEqual(fixture.output.filter((line) => line.startsWith("  Model gateways, ")),
    ["  Model gateways, still running: teamclaude", "  Model gateways, stopped: codex-lb"]);
}));

void test("--keep-gateways keeps codex-lb's saved logins while a volume it kept no copy for remains", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await changeRecord(fixture, (record) => {
    const resources = record.modelGateway!.resources, codex = resources.filter((resource) => resource.name.startsWith("codex-lb"));
    record.modelGateway = { ...record.modelGateway!, resources: resources.filter((resource) => !codex.includes(resource)) };
    record.movedGateways = [{ resources: codex.map((resource) => ({ ...resource, created: false })), dockerHost: MOVED_HOST }];
  });
  const remote = fakeDocker(new Map([["codex-lb", CODEX_LB_IMAGE]]), new Set(["codex-lb-data"]), new Set([CODEX_LB_IMAGE]));
  const context = { ...uninstallContext(fixture), docker: gateway.docker, gatewayDocker: () => remote };
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], context), 0, fixture.output.join("\n"));
  assert.ok(await entryAt(gateway.logins.saved), fixture.output.join("\n"));
}));

for (const [name, arrange, line] of [
  ["a member", (record: InstallRecord) => { record.member = { nodeId: "member", reviewResearchHostNodeId: "research-node", uplinkUrl: `wss://uplink.${domain}`, credentialPath: "/unused", adopted: false }; }, "--keep-gateways works only on the host."],
  ["moved gateways", (record: InstallRecord) => { record.movedGateways = [{ resources: record.modelGateway!.resources }]; delete record.modelGateway; }, "The gateways moved to another machine. Run: cairn uninstall"],
  ["no gateway", (record: InstallRecord) => { delete record.modelGateway; }, "There are no model gateways to keep."],
  ["an unfinished sign-in", (record: InstallRecord) => { record.modelGateway = { ...record.modelGateway!, unfinished: ["claude"] }; }, "The sign-in or setup of claude is not finished."],
  ["another container", (record: InstallRecord) => { record.modelGateway = { ...record.modelGateway!,
    resources: record.modelGateway!.resources.map((resource) => resource.name === "codex-lb" ? { ...resource, containerId: "0".repeat(64) } : resource) }; }, "Docker container codex-lb is not the one Cairn recorded."],
] as const) void test(`--keep-gateways with ${name} changes nothing`, async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await changeRecord(fixture, arrange);
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: gateway.docker }), 1);
  assert.ok(fixture.output.some((printed) => printed.startsWith(`Nothing removed. ${line}`)), fixture.output.join("\n"));
  assert.equal(await entryAt(keptFolder(fixture)), undefined);
  assert.ok(await entryAt(fixture.paths.configPath));
  assert.deepEqual([gateway.containers.size, gateway.volumes.size], [3, 2]);
}));

for (const [name, prefix, line] of [
  ["Docker in WSL without Windows Task Scheduler", "wsl.exe --exec docker", "Windows Task Scheduler is required to keep gateways in WSL."],
  ["Docker down", undefined, "Docker did not answer. Start it, then run: cairn uninstall --keep-gateways. If Docker is gone for good, run: cairn uninstall"],
] as const) void test(`--keep-gateways with ${name} changes nothing`, async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  const docker = prefix === undefined ? fakeDocker(gateway.containers, gateway.volumes, gateway.images, false) : { ...gateway.docker, commandPrefix: prefix };
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker }), 1);
  assert.ok(fixture.output.includes(`Nothing removed. ${line}`), fixture.output.join("\n"));
  assert.ok(await entryAt(fixture.paths.configPath));
}));

void test("a Docker that is gone for good stops the uninstall until its record entries are removed", async () => sandbox(async (fixture) => {
  await gatewayHost(fixture);
  for (const item of [{ object: "container", name: "codex-lb" }, { object: "volume", name: "codex-lb-data" }] as const) {
    await recordReceipt(fixture.context.environment, "darwin", "model-gateway", { kind: "docker", ...item }, "created");
  }
  assert.equal(await uninstall(fixture, { docker: ABSENT_DOCKER }), 1);
  const receipt = receiptPath(fixture.context.environment, "darwin")!;
  assert.ok(fixture.output.includes(`If Docker is gone for good, remove "modelGateway" from ${fixture.paths.recordPath} and the "docker" lines from ${receipt}, and run the uninstall again.`), fixture.output.join("\n"));
  await changeRecord(fixture, (record) => { delete record.modelGateway; });
  await writeFile(receipt, (await readFile(receipt, "utf8")).split("\n").filter((line) => !line.includes('"docker"')).join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: ABSENT_DOCKER }), 0, fixture.output.join("\n"));
  assert.equal(await entryAt(fixture.paths.recordPath), undefined);
}));

void test("an install and a second machine setup refuse while gateways are kept", async () => scratchHome(async ({ home, environment }) => {
  assert.equal(await keptGatewaysRefusal(environment), undefined);
  await mkdir(join(home, ".kept-model-gateways"));
  assert.match((await keptGatewaysRefusal(environment))!, /^Nothing changed\. .* holds kept model gateways\. The copy is incomplete\. Run: cairn uninstall --keep-gateways$/u);
  await put(join(home, ".kept-model-gateways", "kept.json"), "{}");
  assert.match((await keptGatewaysRefusal(environment))!, /Update Cairn, or delete them: see .*remove\.txt\.$/u);
}));

void test("with no record, removing the state paths the message names gets the uninstall past the stop", async () => sandbox(async (fixture) => {
  const paths = [join(fixture.paths.cairnState, "model-gateway", "teamclaude-ca.pem"), join(fixture.paths.cairnState, "connector", "gateway-keys")];
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  await put(paths[0]!, "public CA\n");
  await put(join(paths[1]!, "keys.json"), "synthetic\n");
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker: ABSENT_DOCKER }), 1);
  assert.ok(fixture.output.includes(`If Docker is gone for good, remove ${paths.join(" and ")}, and run the uninstall again.`), fixture.output.join("\n"));
  for (const path of paths) await rm(path, { recursive: true });
  fixture.output.length = 0;
  await uninstall(fixture, { docker: ABSENT_DOCKER });
  assert.deepEqual(fixture.output.filter((line) => line.startsWith("Nothing removed.")), [], fixture.output.join("\n"));
}));

void test("a silent Docker at another address is the only entry named, and no receipt line", async () => sandbox(async (fixture) => {
  const gateway = await gatewayHost(fixture);
  await changeRecord(fixture, (record) => { record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }]; delete record.modelGateway; });
  await recordReceipt(fixture.context.environment, "darwin", "model-gateway", { kind: "docker", object: "volume", name: "codex-lb-data" }, "created");
  const silent = { ...fakeDocker(new Map(), new Set(), new Set(), false), commandPrefix: `docker --host ${MOVED_HOST}` };
  const context = { ...uninstallContext(fixture), docker: keepingDocker(gateway), gatewayDocker: () => silent };
  assert.equal(await runUninstallCommand(["--yes"], context), 1);
  assert.ok(fixture.output.includes(`If Docker at ${MOVED_HOST} is gone for good, remove the "movedGateways" entry for ${MOVED_HOST} from ${fixture.paths.recordPath}, and run the uninstall again.`), fixture.output.join("\n"));
}));

void test("a keys file written while the question is open is in the kept folder", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await rm(gateway.keys);
  const context = { ...uninstallContext(fixture), docker: gateway.docker, ask: async () => { await put(gateway.keys, "written late\n"); return true; } };
  assert.equal(await runUninstallCommand(["--keep-gateways"], context), 0, fixture.output.join("\n"));
  assert.equal(await readFile(join(keptFolder(fixture), "keys.json"), "utf8"), "written late\n");
}));

void test("a CLIProxyAPI image Cairn only found is not in the removal commands", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture), image = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
  await changeRecord(fixture, (record) => { record.modelGateway = { ...record.modelGateway!, resources: [...record.modelGateway!.resources,
    { kind: "container", name: "cliproxyapi", image, volume: "cliproxyapi-data", ports: [8317], created: true }] }; });
  gateway.containers.set("cliproxyapi", image);
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: keepingDocker(gateway) }), 0, fixture.output.join("\n"));
  const lines = (await readFile(join(keptFolder(fixture), "remove.txt"), "utf8")).split("\n");
  assert.deepEqual(lines.filter((line) => line.includes(image)).map((line) => line.startsWith("# Not made by Cairn")), [true], lines.join("\n"));
}));

void test("a sign-in helper that is already gone takes no kept image with it", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  gateway.containers.delete("teamclaude-login");
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: keepingDocker(gateway) }), 0, fixture.output.join("\n"));
  assert.ok(gateway.images.has(TEAMCLAUDE_IMAGE));
  assert.deepEqual(fixture.output.filter((line) => /(?:remove|Removed) Docker image/u.test(line)), [], fixture.output.join("\n"));
}));

void test("a moved gateway beside a present one is named with its Docker, and alone gets no keep hint", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  await changeRecord(fixture, (record) => { record.movedGateways = [{ resources: record.modelGateway!.resources, dockerHost: MOVED_HOST }]; });
  const remote = () => ({ ...fakeDocker(new Map(gateway.containers), new Set(gateway.volumes), new Set(gateway.images)), commandPrefix: `docker --host ${MOVED_HOST}` });
  const context = { ...uninstallContext(fixture), docker: keepingDocker(gateway), gatewayDocker: remote };
  assert.equal(await runUninstallCommand(["--keep-gateways"], context), 1);
  for (const line of ["  Gateway sign-ins, accounts and keys on this machine's Docker", `  Model gateway sign-ins on ${MOVED_HOST}.`]) {
    assert.ok(fixture.output.includes(line), fixture.output.join("\n"));
  }
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand([], context), 1);
  assert.equal(fixture.output.indexOf("To keep this machine's, add --keep-gateways.") + 1, fixture.output.indexOf("Deleted for good:"), fixture.output.join("\n"));
  await changeRecord(fixture, (record) => { delete record.modelGateway; });
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand([], context), 1);
  assert.ok(fixture.output.includes(`  Model gateway sign-ins on ${MOVED_HOST}.`), fixture.output.join("\n"));
  assert.ok(!fixture.output.some((line) => line.includes("add --keep-gateways")), fixture.output.join("\n"));
}));

void test("a missing kept container is named with the way on", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  gateway.containers.delete("codex-lb");
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: keepingDocker(gateway) }), 1);
  assert.ok(fixture.output.includes("Nothing removed. Docker container codex-lb is missing. Run cairn install, then run: cairn uninstall --keep-gateways"), fixture.output.join("\n"));
}));

void test("a silent configured Docker names the receipt's lines, and following the advice finishes the uninstall", async () => sandbox(async (fixture) => {
  await gatewayHost(fixture);
  await recordReceipt(fixture.context.environment, "darwin", "model-gateway", { kind: "docker", object: "volume", name: "codex-lb-data" }, "created");
  const docker = { ...ABSENT_DOCKER, commandPrefix: `docker --host ${MOVED_HOST}` };
  assert.equal(await uninstall(fixture, { docker }), 1);
  const receipt = receiptPath(fixture.context.environment, "darwin")!;
  assert.ok(fixture.output.includes(`If Docker at ${MOVED_HOST} is gone for good, remove "modelGateway" from ${fixture.paths.recordPath} and the "docker" lines from ${receipt}, and run the uninstall again.`), fixture.output.join("\n"));
  await changeRecord(fixture, (record) => { delete record.modelGateway; });
  await writeFile(receipt, (await readFile(receipt, "utf8")).split("\n").filter((line) => !line.includes('"docker"')).join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { docker }), 0, fixture.output.join("\n"));
}));

void test("a volume without Cairn's label is not in the removal commands, and one that can't be read refuses", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture), inner = keepingDocker(gateway);
  const answering = (exitCode: number) => ({ ...inner, run: (args: readonly string[]) => args[0] === "volume" && args[1] === "inspect" && args.at(-1) === "teamclaude-data"
    ? Promise.resolve({ exitCode, stdout: "\n" }) : inner.run(args) });
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: answering(1) }), 1);
  assert.ok(fixture.output.includes("Nothing removed. Docker volume teamclaude-data could not be read. Run: cairn uninstall --keep-gateways"), fixture.output.join("\n"));
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: answering(0) }), 0, fixture.output.join("\n"));
  const lines = (await readFile(join(keptFolder(fixture), "remove.txt"), "utf8")).split("\n");
  assert.deepEqual(lines.filter((line) => line.includes("teamclaude-data")).map((line) => line.startsWith("# Not made by Cairn")), [true], lines.join("\n"));
}));

void test("a missing kept volume is named with the way on", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture);
  gateway.volumes.delete("codex-lb-data");
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker: keepingDocker(gateway) }), 1);
  assert.ok(fixture.output.includes("Nothing removed. Docker volume codex-lb-data is missing. Run cairn install, then run: cairn uninstall --keep-gateways"), fixture.output.join("\n"));
}));

void test("a failed inspect of a kept container that is still listed is not called missing", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture), inner = keepingDocker(gateway);
  const docker = { ...inner, run: (args: readonly string[]) => args[0] === "container" && args[1] === "inspect" && args.at(-1) === "codex-lb" ? Promise.resolve({ exitCode: 1, stdout: "" }) : inner.run(args) };
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], { ...uninstallContext(fixture), docker }), 1);
  assert.ok(fixture.output.includes("Nothing removed. Docker container codex-lb could not be read. Run: cairn uninstall --keep-gateways"), fixture.output.join("\n"));
}));

void test("an unreadable kept folder is named with its cause", async () => sandbox(async (fixture) => {
  const gateway = await keptHost(fixture), context = { ...uninstallContext(fixture), docker: gateway.docker };
  assert.equal(await runUninstallCommand(["--yes", "--keep-gateways"], context), 0, fixture.output.join("\n"));
  const manifest = join(keptFolder(fixture), "kept.json");
  const refused = async (cause: string) => {
    fixture.output.length = 0;
    assert.equal(await runUninstallCommand(["--yes"], context), 1);
    assert.ok(fixture.output.includes(`Nothing removed. ${keptFolder(fixture)} can't be read: ${cause}, or delete that folder, then run: cairn uninstall`), fixture.output.join("\n"));
  };
  if (process.platform !== "win32") {
    await chmod(manifest, 0o644);
    await refused("it is not private to you. Make it private to you");
    await chmod(manifest, 0o600);
  }
  await writeFile(manifest, "not json");
  await refused("it is damaged. Restore it");
}));

void test("a config that can't be read is named instead of a Docker that is gone", async () => sandbox(async (fixture) => {
  await gatewayHost(fixture);
  await writeFile(fixture.paths.configPath, "not json");
  assert.equal(await uninstall(fixture, { docker: ABSENT_DOCKER }), 1);
  assert.ok(fixture.output.includes(`Nothing removed. ${fixture.paths.configPath} can't be read. Fix it, then run: cairn uninstall`), fixture.output.join("\n"));
  assert.ok(!fixture.output.some((line) => line.includes("gone for good")), fixture.output.join("\n"));
}));

void test("an install refuses while gateways are kept", async () => scratchHome(async ({ home, environment }) => {
  await mkdir(join(home, ".kept-model-gateways"));
  const result = await runInstallCommand({ role: "host", nodeId: "host" } as never, { environment, platform: "darwin" } as never);
  assert.equal(result.status, "refused", JSON.stringify(result));
  assert.match(JSON.stringify(result), /holds kept model gateways/u);
}));

void test("on Windows, the kept folder is written and read back with the real calls, and a plain uninstall honours it", { skip: process.platform !== "win32" && "Windows only: real Windows file protection" }, async () => scratchHome(async ({ home, environment: base, root }) => {
  const environment: NodeJS.ProcessEnv = { ...base, LOCALAPPDATA: join(root, "local") };
  const { recordPath, cairnState } = resolveHostInstallPaths(environment, "");
  const publicCaPath = join(cairnState, "model-gateway", "teamclaude-ca.pem");
  await put(publicCaPath, "public CA\n");
  await put(recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, modelGateway: { publicCaPath, resources: [
    { kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [3456], created: true },
    { kind: "volume", name: "teamclaude-data", created: true }] } }));
  const host = { publicCaPath, containers: new Map([["teamclaude", TEAMCLAUDE_IMAGE]]), volumes: new Set(["teamclaude-data"]), images: new Set([TEAMCLAUDE_IMAGE]) };
  const output: string[] = [];
  const run = (argumentsList: readonly string[]) => runUninstallCommand(argumentsList, { environment, platform: "win32", manager: absentCorpusSyncServiceManager, discoverLaunchdLabels: NO_LAUNCHD_JOBS,
    discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }), docker: keepingDocker(host), print: (line) => output.push(line) });
  assert.equal(await run(["--yes", "--keep-gateways"]), 0, output.join("\n"));
  assert.ok(await entryAt(join(home, ".kept-model-gateways", "kept.json")), output.join("\n"));
  output.length = 0;
  assert.equal(await run(["--yes"]), 0, output.join("\n"));
  assert.ok(output.some((line) => line.startsWith("  Model gateways kept by an earlier uninstall.")), output.join("\n"));
  assert.deepEqual([host.containers.size, host.volumes.size], [1, 1]);
}));

try { await finishTests(); }
finally { if (sandboxParent !== undefined) await rm(await sandboxParent, { recursive: true, force: true }); }
