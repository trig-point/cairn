import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

type ChildExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;

// The gateway option matters: its key pass keeps a timer running after a refused composition,
// which kept the Windows replica's sidecar alive and silent (CAI-2781).
void test("a fleet composition failure at startup ends the sidecar with a non-zero exit", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cai2781-startup-"));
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
  // A directory at the temporary file path fails the startup commit on every platform.
  await mkdir(`${statePath}.next`, { recursive: true });
  await writeFile(join(`${statePath}.next`, "occupied"), "", "utf8");

  const child = spawn(process.execPath, ["src/bin.ts"], {
    cwd: join(import.meta.dirname, ".."),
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
    assert.match(standardError, /FleetCompositionError: the fleet registry could not be loaded: the revocation store refused the commit/u);
    assert.deepEqual(exit, { code: 1, signal: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await rm(root, { recursive: true, force: true });
  }
});
