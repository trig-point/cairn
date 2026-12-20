#!/usr/bin/env node
// A local plane for the CAI-2354 permission-mode switch: this sidecar serves the built web, and the
// real cairn-connector executable, which allows bypass, runs beside the live herdr daemon. It runs
// until SIGINT; a browser spawns a scratch agent and switches it, and the transcript is the oracle.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import type { MachineCredential } from "@cairn/contract/fleet";
import { composeSidecar } from "../src/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";

const here = dirname(fileURLToPath(import.meta.url));
const connectorEntryPoint = resolve(here, "..", "..", "connector", "dist", "bin.js");
const webBuildDirectory = resolve(here, "..", "..", "..", "apps", "web", "dist");
const herdrDirectory = join(homedir(), ".config", "herdr");
const sidecarPort = Number(process.env.CAIRN_RESTART_PLANE_PORT ?? "18453");
const authToken = process.env.CAIRN_RESTART_PLANE_TOKEN ?? "cai-2354-local-plane";
const spawnRoot = process.env.CAIRN_RESTART_PLANE_SPAWN_ROOT;
const credential: MachineCredential = { nodeId: "mac-restart-smoke", secret: "cai-2354-restart-plane-secret" };

function planeConfig(uplinkPort: number, stateFeedSocketPath: string, stateRoot: string): CairnConfigInput {
  return {
    sidecar: {
      bindHost: "127.0.0.1",
      port: sidecarPort,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [`http://127.0.0.1:${String(sidecarPort)}`],
      authToken,
      webBuildDirectory,
      // Revocation memory stays in this run's directory, never the operator's own state home.
      fleet: {
        machines: [{ nodeId: credential.nodeId, credentialPath: join(stateRoot, "machine-credential.json") }],
        statePath: join(stateRoot, "fleet-state.json"),
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: `unix://${stateFeedSocketPath}`, nodeId: "restart-plane-local" },
    lease: { ttlMilliseconds: 30_000 },
    attach: {
      maxQueueBytes: 4_194_304,
      stalledSendTimeoutMilliseconds: 15_000,
      maxFrameRingBytes: 1_048_576,
      rebaselineTimeoutMilliseconds: 10_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: { startTimeoutMilliseconds: 60_000, readinessTimeoutMilliseconds: 30_000, daemonCallTimeoutMilliseconds: 10_000 },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 10_000, heartbeatIntervalMilliseconds: 2_000 },
    connector: {
      paths: { stateRoot, ...(spawnRoot === undefined ? {} : { spawnRoot }) },
      allowBypass: true,
      uplink: {
        url: `ws://127.0.0.1:${String(uplinkPort)}/connector`,
        bindHost: "127.0.0.1",
        port: uplinkPort,
        credentialPath: join(stateRoot, "machine-credential.json"),
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 250,
        reconnectMaxDelayMilliseconds: 4_000,
      },
      daemon: {
        clientSocketUrl: `unix://${join(herdrDirectory, ["herdr-client", "sock"].join("."))}`,
        protocolVersion: Number(process.env.CAIRN_RESTART_PLANE_DAEMON_PROTOCOL ?? "22"),
        forkCommit: process.env.CAIRN_RESTART_PLANE_FORK_COMMIT ?? "cca4af8dfad160bc5fb5ae133b70882b5fe28f61",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 64,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
}

const holder = await ConnectorUplinkServer.start({
  bindHost: "127.0.0.1",
  port: 0,
  verifier: new StaticMachineRegistry([credential]),
  helloTimeoutMs: 1_000,
});
const uplinkPort = holder.address().port;
await holder.close();

const stateRoot = await mkdtemp(join(tmpdir(), "cai-2354-plane-"));
await writeFile(join(stateRoot, "machine-credential.json"), JSON.stringify(credential), "utf8");
const sidecar = await composeSidecar(configSchema.parse(planeConfig(uplinkPort, join(stateRoot, "nothing.sock"), stateRoot)));
const connectorHome = join(stateRoot, "connector-config");
await mkdir(join(connectorHome, "cairn"), { recursive: true });
await writeFile(
  join(connectorHome, "cairn", "config.json"),
  JSON.stringify(planeConfig(uplinkPort, join(herdrDirectory, ["herdr", "sock"].join(".")), stateRoot)),
  "utf8",
);
const connectorEnvironment: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: connectorHome };
for (const [name, value] of Object.entries(process.env)) {
  if (!name.startsWith("HERDR_") && name !== "XDG_CONFIG_HOME") {
    connectorEnvironment[name] = value;
  }
}
connectorEnvironment.HERDR_SOCKET_PATH = join(herdrDirectory, ["herdr", "sock"].join("."));
const connector = spawn(process.execPath, [connectorEntryPoint], { env: connectorEnvironment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
connector.stdout.on("data", (chunk: Buffer) => process.stdout.write(`connector: ${chunk.toString("utf8")}`));
connector.stderr.on("data", (chunk: Buffer) => process.stdout.write(`connector: ${chunk.toString("utf8")}`));
process.stdout.write(`plane ready at http://127.0.0.1:${String(sidecar.address.port)} token ${authToken}\n`);

process.on("SIGINT", () => {
  connector.kill("SIGTERM");
  void sidecar.close().then(() => process.exit(0));
});
