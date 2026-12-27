import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { recordFirstHost } from "@cairn/contract/host-record";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

type ChildExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;

const PACKAGE = join(import.meta.dirname, "..");

/** Starts the sidecar program in `packageDirectory` on a config whose fleet registry cannot be saved. */
async function startThatFails(context: TestContext, packageDirectory: string, hostNodeId = "host-fixture"): Promise<Readonly<{ exit: ChildExit; standardError: string; fleetFolder: string[] }>> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cai2781-startup-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const statePath = join(root, "fleet", "fleet-revocation.json");
  const installConfig = buildInstallConfig({
    role: "host",
    nodeId: "host-fixture",
    browserOrigin: `https://${BACKUP_GITHUB_SSH_HOST}`,
    tunnelName: "fixture",
    environment,
  });
  const relayEndpoint = createServer();
  context.after(() => new Promise<void>((resolve, reject) => {
    relayEndpoint.close((error) => error === undefined ? resolve() : reject(error));
  }));
  await new Promise<void>((resolve, reject) => {
    relayEndpoint.once("error", reject);
    relayEndpoint.listen(0, "127.0.0.1", resolve);
  });
  const relayAddress = relayEndpoint.address();
  assert.ok(relayAddress !== null && typeof relayAddress !== "string");
  const config = {
    ...installConfig,
    sidecar: {
      ...installConfig.sidecar,
      port: 0,
      fleet: { machines: [], statePath, uplink: { bindHost: "127.0.0.1", port: 0 } },
    },
    modelRelay: { bindHost: "127.0.0.1", port: relayAddress.port, gatewayNodeId: "host-fixture" },
  };
  await mkdir(join(environment.XDG_CONFIG_HOME, "cairn"), { recursive: true });
  await writeFile(join(environment.XDG_CONFIG_HOME, "cairn", "config.json"), JSON.stringify(config), "utf8");
  await recordFirstHost(hostNodeId, environment);
  // A directory at the temporary file path fails the startup commit on every platform.
  await mkdir(`${statePath}.next`, { recursive: true });
  await writeFile(join(`${statePath}.next`, "occupied"), "", "utf8");

  const child = spawn(process.execPath, ["src/bin.ts"], {
    cwd: packageDirectory,
    env: { ...process.env, ...environment },
    stdio: ["ignore", "ignore", "pipe"],
    // A sidecar left alive past the ceiling is killed with the test so it does not hold the runner open.
    signal: context.signal,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  let standardError = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    standardError += chunk;
  });
  try {
    const exit = await new Promise<ChildExit>((resolve, reject) => {
      child.once("error", (error) => {
        if (!context.signal.aborted) reject(error);
      });
      // "close", not "exit": only close guarantees stderr has drained.
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    return { exit, standardError, fleetFolder: await readdir(dirname(statePath)) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await rm(root, { recursive: true, force: true });
  }
}

// The gateway option matters: its key pass keeps a timer running after a refused composition,
// which kept the Windows replica's sidecar alive and silent (CAI-2781).
void test("a fleet composition failure at startup ends the sidecar with a non-zero exit", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const { exit, standardError } = await startThatFails(context, PACKAGE);
  assert.match(standardError, /FleetCompositionError: the fleet registry could not be loaded: the revocation store refused the commit/u);
  assert.deepEqual(exit, { code: 1, signal: null });
});

void test("a machine the record does not name as host exits before it opens a store", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const { exit, standardError, fleetFolder } = await startThatFails(context, PACKAGE, "other-host");
  assert.match(standardError, /NotHostError: other-host is host \(number 1\)\./u);
  assert.deepEqual([exit, fleetFolder], [{ code: 1, signal: null }, ["fleet-revocation.json.next"]]);
});

void test("the sidecar program reads the installer address stamped beside its own release", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const release = await mkdtemp(join(tmpdir(), "cairn-sidecar-release-"));
  context.after(() => rm(release, { recursive: true, force: true }));
  const packageDirectory = join(release, "packages", "sidecar"), build = "a".repeat(40);
  await cp(join(PACKAGE, "src"), join(packageDirectory, "src"), { recursive: true });
  const manifest = await readFile(join(PACKAGE, "package.json"), "utf8");
  await writeFile(join(packageDirectory, "package.json"), manifest);
  for (const name of Object.keys((JSON.parse(manifest) as { dependencies: object }).dependencies)) {
    const link = join(packageDirectory, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(await realpath(join(PACKAGE, "node_modules", name)), link, "junction");
  }
  await writeFile(join(release, "SOURCE_SHA.txt"), `${build}\n`);
  // A stamp of another build, because only a refused one is named in the program's output.
  await writeFile(join(release, "BOOTSTRAP_URL.txt"), "https://downloads/other\n");
  const { standardError } = await startThatFails(context, packageDirectory);
  assert.match(standardError, new RegExp(`BOOTSTRAP_URL\\.txt does not hold the download address of ${build}`, "u"));
});
