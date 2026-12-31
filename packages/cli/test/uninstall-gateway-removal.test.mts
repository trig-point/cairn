import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { recordReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { CODEX_LB_IMAGE, TEAMCLAUDE_IMAGE } from "../src/model-gateway-install.ts";
import { BALANCER_SIGN_OUT } from "../src/uninstall-gateway.ts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { type Fixture, sandbox, scratchHome, uninstallContext, uninstall, put, entryAt, fakeDocker, gatewayHost } from "./support/uninstall-fixture.mts";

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

await finishTests();
