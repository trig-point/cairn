import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CairnConfigInput } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { readVerifiedKeptGateways } from "../src/kept-gateways.ts";
import { planKeptGatewayRestore, restoreKeptGateway } from "../src/kept-gateway-restore.ts";
import { receiptSite } from "../src/install-receipt-writes.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { scratchHome } from "./support/uninstall-fixture.mts";

void test("kept restore waits for a complete sweep and preserves the backup on retry", async () => scratchHome(async ({ home, environment }) => {
  const folder = join(home, ".kept-model-gateways");
  const platform = process.platform;
  await securePrivateDirectory(folder, { platform });
  const state = join(home, "state");
  await mkdir(state, { mode: 0o700 });
  const name = "cliproxyapi", volume = "cliproxyapi-data";
  const id = "a".repeat(64), imageId = `sha256:${"b".repeat(64)}`;
  const key = "fixture-machine-key-for-restore";
  const keys = JSON.stringify({ version: 1, keys: [{ key, nodeId: "fixture", fingerprint: createHash("sha256").update(key).digest("hex") }] });
  const keptKeys = join(folder, "keys.json");
  const keptManifest = join(folder, "kept.json");
  const operations = platform === "win32" ? createWindowsConfigWriteOperations() : undefined;
  const { writeConfigFileAtomically } = await import("@cairn/contract/config-writer");
  const put = (path: string, text: string) => writeConfigFileAtomically(path, text, { replaceExisting: true }, operations);
  await put(keptKeys, keys);
  await put(keptManifest, JSON.stringify({
    version: 1, kinds: ["gemini"], files: [{ name: "keys.json", sha256: createHash("sha256").update(keys).digest("hex") }],
    containers: [{ name, id, imageId, image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, volume, ports: [CLIPROXYAPI_HOST_PORT],
      created: true, running: true, restart: "always" }],
    volumes: [{ name: volume, created: true }], receiptImages: [],
  }));
  const docker = { ...ABSENT_DOCKER, run: (args: readonly string[]) => {
    if (args[0] === "context") return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ Endpoints: { docker: { Host: "unix:///run/docker-fixture" } } }) });
    assert.deepEqual(args.slice(0, 2), ["--host", "unix:///run/docker-fixture"]);
    return Promise.resolve({ exitCode: 0, stdout: args[2] === "container"
      ? JSON.stringify({ id, imageId, running: true, mounts: [{ Type: "volume", Name: volume }], label: "1" }) : "1" });
  } };
  const check = () => readVerifiedKeptGateways(environment, platform, docker);
  await writeFile(keptKeys, "damaged");
  const damaged = await check();
  assert.equal(typeof damaged, "string");
  assert.match(damaged as string, /is damaged/u);
  await put(keptKeys, keys);
  const verified = await check();
  assert.ok(verified && typeof verified === "object");
  const record: InstallRecord = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null };
  const config = { daemon: { nodeId: "fixture" }, connector: { modelGateway: { mode: "gateway", gemini: { port: CLIPROXYAPI_HOST_PORT } } },
    modelRelay: { gatewayNodeId: "fixture", balancers: ["gemini"] } } as CairnConfigInput;
  const restore = planKeptGatewayRestore(verified, config, state, record);
  assert.ok(typeof restore === "object");
  const recordPath = join(state, "install.json");
  const phase = async () => (JSON.parse(await readFile(recordPath, "utf8")) as InstallRecord).keptGatewayRestore?.phase;
  const keyPath = join(state, "connector", "gateway-keys", "keys.json");
  let complete = false, sweeps = 0;
  const restoreFiles = () => restoreKeptGateway(restore, {
    state, recordPath, record, platform, operations, print: undefined, site: receiptSite(environment, platform, "install-host"),
    persist: () => writeInstallRecord(recordPath, record, operations),
    sweep: async ({ recordPath: geminiRecord, keyRecords, docker: pinned }) => {
      sweeps += 1;
      assert.equal(keyRecords.path, keyPath);
      assert.equal(await readFile(keyPath, "utf8"), keys);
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
  complete = true;
  assert.equal(await restoreFiles(), undefined);
  assert.deepEqual(JSON.parse(await readFile(keyPath, "utf8")), { version: 1, keys: [] });
  assert.equal(await phase(), "swept");
  assert.equal(await restoreFiles(), undefined);
  assert.equal(sweeps, 2);
  assert.equal(await readFile(keptKeys, "utf8"), keys);
}));

await finishTests();
