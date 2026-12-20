import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, snapshotOf } from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };
const DOMAIN = ["example", "test"].join(".");
const ENTRY = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

/** A config home and a 0600 revocation file, the layout the supervised relay reads. */
async function relayHome(port: number, roleBearing = false): Promise<Readonly<{ root: string; environment: Record<string, string> }>> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cai2409-bin-"));
  const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const config = buildHostInstallConfig({
    nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, tunnelName: "relay-test",
    reviewResearchHostNodeId: "host-node", environment, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "relay-connector",
  });
  if (roleBearing) Object.assign(config.sidecar.fleet!.machines[0]!, { role: "member" });
  await mkdir(join(root, "config", "cairn"), { recursive: true });
  await writeFile(join(root, "config", "cairn", "config.json"), JSON.stringify({ ...config, modelRelay: { bindHost: "127.0.0.1", port, gatewayNodeId: GATEWAY_NODE } }));
  const stateDirectory = join(root, "state", "cairn");
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await chmod(stateDirectory, 0o700);
  await writeFile(join(stateDirectory, "fleet-revocation.json"), JSON.stringify({ version: 1, ...snapshotOf(1, [GATEWAY_NODE, FLEET_NODE]) }), { mode: 0o600 });
  return { root, environment };
}

function startRelayProcess(environment: Record<string, string>) {
  const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, ...environment }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const lines: string[] = [];
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
  return { child, lines, exited };
}

async function occupiedPort(): Promise<Readonly<{ port: number; release: () => void }>> {
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  const address = holder.address();
  if (address === null || typeof address === "string") throw new Error("holder did not listen");
  return { port: address.port, release: () => holder.close() };
}

void test("a relay that cannot bind its port logs the failure and exits non-zero", options, async () => {
  const holder = await occupiedPort();
  const home = await relayHome(holder.port);
  const relay = startRelayProcess(home.environment);
  try {
    const [code] = await relay.exited;
    assert.equal(code, 1);
    assert.ok(relay.lines.some((line) => line.includes("\"startup-failed\"")), relay.lines.join("\n"));
  } finally {
    if (relay.child.exitCode === null) relay.child.kill("SIGKILL");
    holder.release();
    await rm(home.root, { recursive: true, force: true });
  }
});

void test("the relay starts with a role-bearing host registry", options, async () => {
  const free = await occupiedPort();
  free.release();
  const home = await relayHome(free.port, true);
  const relay = startRelayProcess(home.environment);
  try {
    assert.match(await waitForListening(relay), /"event":"listening"/u);
  } finally {
    relay.child.kill("SIGKILL");
    await relay.exited;
    await rm(home.root, { recursive: true, force: true });
  }
});

async function waitForListening(relay: ReturnType<typeof startRelayProcess>): Promise<string> {
  const listeningLine = () => relay.lines.find((line) => line.includes('"listening"'));
  let line = listeningLine();
  while (line === undefined) {
    await Promise.race([once(relay.child.stdout, "data"), relay.exited.then(() => {
      throw new Error(`the relay exited before listening: ${relay.lines.join("\n")}`);
    })]);
    line = listeningLine();
  }
  return line;
}

void test("SIGTERM stops a listening relay and the process exits cleanly", { ...options, skip: process.platform === "win32" ? "Windows ends a process signalled with SIGTERM without running its handler, so there is no clean exit to observe" : false }, async () => {
  const free = await occupiedPort();
  free.release();
  const home = await relayHome(free.port);
  const relay = startRelayProcess(home.environment);
  try {
    await waitForListening(relay);
    relay.child.kill("SIGTERM");
    const [code, signal] = await relay.exited;
    assert.deepEqual([code, signal], [0, null]);
  } finally {
    if (relay.child.exitCode === null) relay.child.kill("SIGKILL");
    await rm(home.root, { recursive: true, force: true });
  }
});
