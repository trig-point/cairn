import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfigInput } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations, securePrivateDirectory, withSharedPowerShell } from "@cairn/host-service";
import { readVerifiedKeptGateways } from "../src/kept-gateways.ts";
import { planKeptGatewayRestore, restoreKeptGateway } from "../src/kept-gateway-restore.ts";
import { receiptSite } from "../src/install-receipt-writes.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { scratchHome } from "./support/uninstall-fixture.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { fixtureInstallPlatform, prepareHostFixture } from "./host-install-fixture.mts";
import { runHostInstall, runInstall, type HostInstallRequest, type InstallContext } from "./support/isolated-install-commands.mts";

const domain = ["example", "test"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`,
  reviewResearchHost: "research-node", corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, overwrite: false };
const name = "cliproxyapi", volume = "cliproxyapi-data", id = "a".repeat(64), imageId = `sha256:${"b".repeat(64)}`;
const manifest = { version: 1, kinds: ["gemini"], files: [], receiptImages: [], volumes: [{ name: volume, created: true }],
  containers: [{ name, volume, id, imageId, image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, ports: [CLIPROXYAPI_HOST_PORT], created: true, running: true, restart: "always" }] };
const docker = { ...ABSENT_DOCKER, run: (args: readonly string[]) => {
  if (args[0] === "context") return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ Endpoints: { docker: { Host: "unix:///run/docker-fixture" } } }) });
  assert.deepEqual(args.slice(0, 2), ["--host", "unix:///run/docker-fixture"]);
  return Promise.resolve({ exitCode: 0, stdout: args[2] === "container"
    ? JSON.stringify({ id, imageId, running: true, mounts: [{ Type: "volume", Name: volume }], label: "1" }) : "1" });
} };
const sandbox = (body: (fixture: { context: InstallContext; paths: ReturnType<typeof resolveHostInstallPaths> }) => Promise<void>) => scratchHome(async ({ root, environment }) => {
  const repositoryRoot = join(root, "repo");
  await mkdir(repositoryRoot, { mode: 0o700 });
  await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
  const { context } = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", environment: { ...environment, LOCALAPPDATA: join(root, "local") },
    host: { servicePrefix: `cairn-sandbox-${randomUUID().slice(0, 8)}.`, modelRelayDigest: () => "a".repeat(64), privatePublication: () => Promise.resolve(),
      windowsKeyCheck: () => Promise.resolve(undefined), tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } });
  await body({ context, paths: resolveHostInstallPaths(context.environment, request.nodeId) });
});

await withSharedPowerShell(async () => {
  await test("kept restore waits for a complete sweep and preserves the backup on retry", () => scratchHome(async ({ home, environment }) => {
    const folder = join(home, ".kept-model-gateways");
    const platform = process.platform;
    await securePrivateDirectory(folder, { platform });
    const state = join(home, "state");
    await mkdir(state, { mode: 0o700 });
    const key = "fixture-machine-key-for-restore";
    const keys = JSON.stringify({ version: 1, keys: [{ key, nodeId: "fixture", fingerprint: createHash("sha256").update(key).digest("hex") }] });
    const keptKeys = join(folder, "keys.json");
    const keptManifest = join(folder, "kept.json");
    const operations = platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
    const { writeConfigFileAtomically } = await import("@cairn/contract/config-writer");
    const put = (path: string, text: string) => writeConfigFileAtomically(path, text, { replaceExisting: true }, operations);
    await put(keptKeys, keys);
    await put(keptManifest, JSON.stringify({ ...manifest, files: [{ name: "keys.json", sha256: createHash("sha256").update(keys).digest("hex") }] }));
    const check = () => readVerifiedKeptGateways(environment, platform, docker);
    await writeFile(keptKeys, "damaged");
    const damaged = await check();
    assert.equal(typeof damaged, "string");
    assert.match(damaged as string, /is damaged/u);
    await put(keptKeys, keys);
    const verified = await check();
    assert.ok(verified && typeof verified === "object");
    const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
    const config = { daemon: { nodeId: "fixture" }, connector: { paths: { stateRoot: home }, modelGateway: { mode: "gateway", gemini: { port: CLIPROXYAPI_HOST_PORT } } },
      modelRelay: { gatewayNodeId: "fixture", balancers: ["gemini"] } } as CairnConfigInput;
    const restore = planKeptGatewayRestore(verified, config, state, record);
    assert.ok(typeof restore === "object");
    assert.match(planKeptGatewayRestore(verified, config, state, { ...record, modelGateway: restore.gateway }) as string, /does not match/u);
    const recordPath = join(state, "install.json");
    const phase = async () => (JSON.parse(await readFile(recordPath, "utf8")) as InstallRecord).keptGatewayRestore?.phase;
    const keyPath = join(home, "gateway-keys", "keys.json");
    const proofPath = join(home, "gateway-keys", `kept-${verified.digest}.json`);
    const stage = join(home, "gateway-keys", "crashed.tmp");
    const empty = '{"version":1,"keys":[]}';
    let complete = false, sweeps = 0;
    let interruptCommit = false;
    const restoreFiles = (plan = restore, expected = keys) => restoreKeptGateway(plan, {
      state, recordPath, record, platform, operations, print: undefined, site: receiptSite(environment, platform, "install-host"),
      persist: () => interruptCommit && record.keptGatewayRestore?.phase === "swept"
        ? Promise.reject(new Error("interrupted swept commit")) : writeInstallRecord(recordPath, record, operations),
      sweepStages: async targets => { if (targets.includes(proofPath)) await rm(stage, { force: true }); },
      sweep: async ({ recordPath: geminiRecord, keyRecords, docker: pinned }) => {
        sweeps += 1;
        assert.notEqual(keyRecords.path, keyPath);
        assert.equal(await readFile(keyRecords.path, "utf8"), expected);
        assert.equal(await phase(), "pending");
        assert.equal(geminiRecord, recordPath);
        assert.equal((await pinned(["info"], undefined, 1_000)).exitCode, 0);
        return { complete, gateways: { claude: { state: "absent" }, codex: { state: "absent" },
          gemini: complete ? { state: "cleared", removed: [], left: [], unnamedLeft: 0 } : { state: "unconfirmed", reason: "fixture", keys: [] } } };
      },
    });
    assert.match((await restoreFiles())!, /takeover paused/u);
    assert.equal(await readFile(keyPath, "utf8"), keys);
    assert.equal(await readFile(keptKeys, "utf8"), keys);
    await put(keyPath, "different");
    assert.match((await restoreFiles())!, /different key record/u);
    await put(keyPath, empty);
    await put(proofPath, empty);
    assert.match((await restoreFiles())!, /missing saved keys/u);
    await put(proofPath, keys);
    await link(proofPath, stage);
    complete = true;
    interruptCommit = true;
    await assert.rejects(restoreFiles(), /interrupted swept commit/u);
    assert.equal(await readFile(proofPath, "utf8"), keys);
    assert.equal(await phase(), "pending");
    record.keptGatewayRestore = { digest: verified.digest, phase: "pending" };
    interruptCommit = false;
    assert.equal(await restoreFiles(), undefined);
    assert.deepEqual(JSON.parse(await readFile(keyPath, "utf8")), { version: 1, keys: [] });
    assert.equal(await phase(), "swept");
    await put(proofPath, keys);
    assert.equal(await restoreFiles(), undefined);
    await assert.rejects(readFile(proofPath), { code: "ENOENT" });
    assert.equal(sweeps, 3);
    assert.equal(await readFile(keptKeys, "utf8"), keys);
    await rm(keyPath);
    delete record.keptGatewayRestore;
    delete record.modelGateway;
    const withoutKeys = planKeptGatewayRestore({ ...verified, files: new Map() }, config, state, record);
    assert.ok(typeof withoutKeys === "object");
    assert.equal(await restoreFiles(withoutKeys, '{"version":1,"keys":[]}'), undefined);
    assert.equal(await readFile(keyPath, "utf8"), '{"version":1,"keys":[]}');
    const redirected = join(home, "redirected");
    await mkdir(redirected, { mode: 0o700 });
    await linkDirectory(state, join(redirected, "connector"));
    delete record.keptGatewayRestore;
    await assert.rejects(restoreFiles({ ...restore, connectorState: join(redirected, "connector") }), /unsafe protected directory|reparse|private/i);
  }));

  await test("host install refuses a pending kept restore without activation", () => sandbox(async fixture => {
    const installed = await runInstall(request, fixture.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    record.modelGateway = { publicCaPath: join(fixture.paths.cairnState, "ca.pem"), resources: [{ kind: "volume", name: "teamclaude-data", created: true }] };
    record.keptGatewayRestore = { digest: "a".repeat(64), phase: "pending" };
    await writeFile(fixture.paths.recordPath, JSON.stringify(record));
    const result = await runInstall({ role: "host", nodeId: request.nodeId, overwrite: false }, fixture.context);
    assert.deepEqual(result, { status: "refused", reason: "Gateway takeover is pending." });
  }));

  await test("host install stops before starting services when the kept gateway sweep fails", () => sandbox(async fixture => {
    const { context } = fixture;
    const credentials = join(context.repositoryRoot, "tunnel.json");
    await writeFile(credentials, "{}");
    const folder = join(fixture.paths.home, ".kept-model-gateways");
    await securePrivateDirectory(folder, { platform: context.platform });
    await writeFile(join(folder, "kept.json"), JSON.stringify(manifest), { mode: 0o600 });
    const tunnelId = randomUUID();
    const attempt = () => runHostInstall({ ...request, modelGateway: true, modelGatewayMachine: request.nodeId, modelGatewayKinds: ["gemini"], relayHostname: `relay.${domain}`, tunnelId, tunnelCredentialsFile: credentials },
      { ...context, docker, restoreKeptGateway: true, sweepKeptKeys: () => Promise.resolve({ complete: false, gateways: {
        claude: { state: "absent" }, codex: { state: "absent" }, gemini: { state: "unconfirmed", reason: "fixture", keys: [] },
      } }) }, "services");
    const outcome = await attempt();
    assert.equal(outcome.status, "refused");
    assert.match(outcome.status === "refused" ? outcome.reason : "", /takeover paused/u);
    const saved = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    assert.equal(saved.keptGatewayRestore?.phase, "pending");
    assert.deepEqual(saved.services, {});
    const marker = saved.keptGatewayRestore;
    delete saved.keptGatewayRestore;
    await writeFile(fixture.paths.recordPath, JSON.stringify(saved));
    const conflict = await attempt();
    assert.deepEqual(conflict, { status: "refused", reason: "The saved gateway record does not match the kept folder." });
    saved.keptGatewayRestore = { ...marker, phase: "swept" };
    await writeFile(fixture.paths.recordPath, JSON.stringify(saved));
    assert.equal((await attempt()).status, "written");
    const running = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord;
    running.keptGatewayRestore = marker;
    await writeFile(fixture.paths.recordPath, JSON.stringify(running));
    assert.deepEqual(await attempt(), { status: "refused", reason: "Uninstall the existing connector service before taking over kept gateways." });
  }));
});
