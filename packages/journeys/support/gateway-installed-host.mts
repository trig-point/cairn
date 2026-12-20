import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { convertFields, digest, fields, gatewayPort, json, loadConfig, loadRecord, ownLoginsFields, readOptional, repairTunnelDigest, tunnelWithRelay, type GatewayKind } from "../../../test-support/gateway-install-fields.mts";
import { baseline, cairnService, fleetMode, forgetRelayService, prepareKeyDirectory, relayService, requireNoGatewayReset, restoreOrReset, writeGatewayArtifact, type Baseline, type InstallFiles } from "./gateway-files.mts";
import { gatewaySupervisor, installAgain, replaceInstalled } from "./gateway-services.mts";

const hostServices = ["sidecar", "connector", "tunnel"].map(cairnService);
async function requireFreePorts(ports: readonly number[], signal: AbortSignal): Promise<void> {
  for (const port of ports) {
    const server = createServer().listen({ host: fields.bindHost, port, signal });
    try { await once(server, "listening", { signal }); }
    finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

export async function snapshotGatewayHost(files: InstallFiles, nodeId: string, tunnelId: string, serviceDirectory: string, signal: AbortSignal) {
  const before = await baseline(files, nodeId, true);
  const tunnel = before.snapshots.find((item) => item.path === before.tunnelPath)?.text;
  assert.ok(tunnel !== undefined && before.config.tunnel.id === tunnelId, "Installed host is on a different tunnel");
  const supervisor = gatewaySupervisor(files.platform, serviceDirectory);
  const relay = await supervisor.inspect(relayService, signal);
  assert.ok(!relay.loaded && !relay.active && relay.definition === undefined, "Installed relay already exists");
  const servicesBefore = new Map(await Promise.all(hostServices.map(async (name) => [name, await supervisor.inspect(name, signal)] as const)));
  assert.ok([...servicesBefore.values()].every((service) => service.loaded && service.definition !== undefined), "Host services are missing");
  await requireFreePorts([fields.relayPort, fields.claudePort, fields.codexPort], signal);
  return { before, tunnel, supervisor, servicesBefore };
}

export type HostChange = {
  configPath: string; bin: string; nodeId: string; kind: GatewayKind; hostname: string; backup: string;
  env: NodeJS.ProcessEnv; before: Baseline; supervisor: ReturnType<typeof gatewaySupervisor>;
  servicesBefore: Map<string, Awaited<ReturnType<ReturnType<typeof gatewaySupervisor>["inspect"]>>>;
};

export async function convertHost(change: HostChange, certificate: string | undefined, environment: NodeJS.ProcessEnv, signal: AbortSignal,
  launched: () => void, writes = new Map<string, string>()): Promise<void> {
  const { before, configPath, kind, nodeId, hostname, bin } = change;
  const config = structuredClone(before.config), record = structuredClone(before.record);
  convertFields(config, record, nodeId, kind, hostname);
  if (kind === "claude") {
    assert.ok(certificate !== undefined && new X509Certificate(certificate).ca, "Control side must provide a fixture CA certificate");
    await prepareKeyDirectory(before, before.platform, signal);
    await writeGatewayArtifact(before, before.teamCa, certificate, signal);
    before.expectedCa = digest(`# cairn-gateway-node: ${nodeId}\n${new X509Certificate(certificate).toString().trim()}`);
  }
  for (const [path, text] of [[configPath, json(config)], [before.recordPath, json(record)]] as const) {
    writes.set(path, text);
    await replaceInstalled(path, text, before.platform, signal);
  }
  await installAgain(bin, "host", nodeId, environment, signal, launched);
  const block = (await loadConfig(configPath)).connector.modelGateway;
  assert.ok(block?.mode === "gateway" && block.relayUrl === `wss://${hostname}` && block.clientKeyPath === before.keyPath &&
    block[kind]?.port === gatewayPort(kind) && (kind === "claude" ? block.claude?.caCertPath === before.teamCa && block.codex === undefined
      : block.claude === undefined), "Host install did not write the single-kind gateway route");
}

const disabledTask = (task: string | undefined) => task?.split(/\r?\n/u).includes("Task/Settings/Enabled=ZmFsc2U=") === true;

async function reconcilePartialServices(change: HostChange, record: Awaited<ReturnType<typeof loadRecord>>, signal: AbortSignal): Promise<void> {
  const { supervisor } = change;
  for (const [name, original] of change.servicesBefore) {
    const current = await supervisor.inspect(name, signal);
    if (isDeepStrictEqual(original, current) || (!current.loaded && !current.active && current.definition === undefined)) continue;
    const saved = record.services[name];
    assert.ok(supervisor.owns(name, current, saved), `Unowned change to ${name} definition`);
    if (!current.loaded) await supervisor.remove(name, saved, signal);
    else if (disabledTask(current.task)) await supervisor.start(name, signal);
  }
}

export async function flipHost(change: HostChange, signal: AbortSignal): Promise<void> {
  const { before, configPath, nodeId, env, bin } = change;
  const marker = before.resetMarker;
  await requireNoGatewayReset(marker);
  await restoreOrReset(marker, change.backup, async () => {
    const config = await loadConfig(configPath), record = await loadRecord(before.recordPath);
    assert.ok(config.tunnel.relayHostname === undefined || config.tunnel.relayHostname === change.hostname, "Host relay route changed during the journey");
    ownLoginsFields(config, record);
    const baselineTunnel = before.snapshots.find((item) => item.path === before.tunnelPath)?.text;
    const liveTunnel = await readOptional(before.tunnelPath);
    assert.ok(baselineTunnel !== undefined && liveTunnel !== undefined, "Tunnel configuration missing during restore");
    repairTunnelDigest(record, liveTunnel, baselineTunnel, tunnelWithRelay(baselineTunnel, change.hostname));
    await replaceInstalled(before.recordPath, json(record), before.platform, signal);
    await replaceInstalled(configPath, json(config), before.platform, signal);
    await reconcilePartialServices(change, record, signal);
    await installAgain(bin, "host", nodeId, env, signal);
    const restored = await loadConfig(configPath), mode = await readOptional(before.fleetPath);
    assert.ok(isDeepStrictEqual(restored, before.config) && await readOptional(before.tunnelPath) === baselineTunnel &&
      (await loadRecord(before.recordPath)).fleetModelGateway === "own-logins" && fleetMode(mode) === "own-logins",
      "Host config, tunnel or local fleet mode was not restored");
  });
}

export async function retireRelay({ before, supervisor }: Pick<HostChange, "supervisor"> & { before: Pick<Baseline, "platform" | "record" | "recordPath" | "resetMarker"> }, signal: AbortSignal): Promise<void> {
  await requireNoGatewayReset(before.resetMarker);
  const record = await loadRecord(before.recordPath);
  await supervisor.remove(relayService, record.services[relayService], signal);
  forgetRelayService(record);
  await replaceInstalled(before.recordPath, json(record), before.platform, signal);
  assert.ok(isDeepStrictEqual(Object.keys(record.services).sort(), Object.keys(before.record.services).sort()), "Host service set differs from baseline");
}

export { gatewayDns, relayHostname, type Attempt, type DnsOptions } from "./gateway-dns.mts";
export { digest, fields, gatewayPort, loadConfig, readJson, readOptional, tunnelWithRelay } from "../../../test-support/gateway-install-fields.mts";
export { baseline, cairnService, exists, prepareKeyDirectory, removeGatewayFiles, saveBackups, writeGatewayArtifact, type InstallFiles } from "./gateway-files.mts";
export { command, gatewaySupervisor, installAgain, poll } from "./gateway-services.mts";
export { generateGatewayCa } from "./gateway.mts";
