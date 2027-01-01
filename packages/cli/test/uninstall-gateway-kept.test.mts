import assert from "node:assert/strict";
import filesystem from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { readVerifiedKeptGateways } from "../src/kept-gateways.ts";
import { quoted } from "../src/uninstall-state.ts";
import { receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { CODEX_LB_IMAGE, TEAMCLAUDE_IMAGE } from "../src/model-gateway-install.ts";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { sandbox, scratchHome, uninstallContext, uninstall, put, entryAt, fakeDocker, domain, gatewayHost, keepingDocker, keptFolder, changeRecord, keptHost, MOVED_HOST, IMAGE_ID } from "./support/uninstall-fixture.mts";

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

void test("uninstall settles a marked retirement before removing the record", async context => sandbox(async fixture => {
  const gateway = await keptHost(fixture);
  const run = () => uninstall(fixture, { docker: gateway.docker });
  const digest = "a".repeat(64);
  const retired = `${keptFolder(fixture)}.retiring-${digest}`;
  const signIns = join(retired, "keys.json");
  await put(signIns, "fixture sign-ins");
  await changeRecord(fixture, record => { record.keptGatewayRestore = { digest, phase: "swept" }; });
  const remove = filesystem.rm;
  let fail = true, attempts = 0;
  const removal = context.mock.method(filesystem, "rm", async (...args: Parameters<typeof remove>) => {
    if (args[0] === retired) {
      attempts++;
      assert.ok(await entryAt(fixture.paths.recordPath));
      if (fail) throw new Error("fixture deletion denied");
    }
    return remove(...args);
  });
  syncBuiltinESMExports();
  try {
    fixture.output.length = 0;
    assert.equal(await run(), 1, fixture.output.join("\n"));
    assert.ok(fixture.output.some(line => line.includes(retired)), fixture.output.join("\n"));
    assert.ok(!fixture.output.includes("Cairn uninstall completed."));
    assert.ok(await entryAt(fixture.paths.recordPath));
    fail = false;
    assert.equal(await run(), 0, fixture.output.join("\n"));
    assert.equal(attempts, 2);
    assert.equal(await entryAt(retired), undefined);
    assert.equal(await entryAt(fixture.paths.recordPath), undefined);
    await put(signIns, "fixture sign-ins");
    fixture.output.length = 0;
    assert.equal(await run(), 1, fixture.output.join("\n"));
    assert.ok(fixture.output.some(line => line.includes(retired) && line.includes("sign-ins")), fixture.output.join("\n"));
    assert.equal(await readFile(signIns, "utf8"), "fixture sign-ins");
  } finally { removal.mock.restore(); syncBuiltinESMExports(); }
}));

void test("kept folder checks refuse exposed directories and a swapped manifest", async context => scratchHome(async ({ home, environment }) => {
  const folder = join(home, ".kept-model-gateways");
  const check = () => readVerifiedKeptGateways(environment, "darwin", ABSENT_DOCKER);
  const readRefusal = () => check().then(result => {
    assert.ok(typeof result === "string", "Expected a kept-folder refusal string."); return result;
  });
  assert.equal(await check(), undefined);
  await mkdir(folder, { mode: 0o755 });
  if (process.platform !== "win32") assert.match(await readRefusal(), /Make .* private to your account/u);
  await chmod(folder, 0o700);
  assert.match(await readRefusal(), /The copy is incomplete\. Run: cairn uninstall --keep-gateways$/u);
  const path = join(folder, "kept.json");
  await put(path, "{}");
  const open = filesystem.open;
  const swap = context.mock.method(filesystem, "open", async (...args: Parameters<typeof open>) => {
    if (args[0] === path) {
      await filesystem.rename(path, join(folder, "original"));
      await put(path, '{"version":2}');
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try { assert.match(await readRefusal(), /is damaged/u); }
  finally { swap.mock.restore(); syncBuiltinESMExports(); }
  await rm(path);
  await mkdir(path, { mode: 0o700 });
  assert.match(await readRefusal(), /is damaged/u);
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

await finishTests();
