import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CairnConfigInput, ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import { readConfigFileSnapshot, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { securePrivateDirectory } from "@cairn/host-service";
import { powershellPrivacy } from "@cairn/connector";
import { removeAllMachineKeys, type RemoveAllMachineKeysOptions } from "@cairn/connector/gateway-key-removal";
import { gatewayMoveFiles } from "./gateway-move-items.ts";
import { codexLoginPaths } from "./codex-lb-logins.ts";
import { KEPT_FILES, readVerifiedKeptGateways } from "./kept-gateways.ts";
import { recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { validModelGatewayRecord } from "./model-gateway-record.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";

type Verified = Exclude<Awaited<ReturnType<typeof readVerifiedKeptGateways>>, string | undefined>;
type Restore = Readonly<{ verified: Verified; gateway: NonNullable<InstallRecord["modelGateway"]>; dockerHost: string | undefined; connectorState: string }>;

export function planKeptGatewayRestore(verified: Verified, config: CairnConfigInput, state: string, record: InstallRecord): Restore | string {
  const { manifest, digest } = verified;
  const connector = config.connector;
  const block = connector?.modelGateway;
  const selected = config.modelRelay?.balancers;
  if (connector === undefined || block?.mode !== "gateway" || selected?.length !== manifest.kinds.length
    || !manifest.kinds.every(kind => selected.includes(kind))) return "Select this host and the kept gateway kinds.";
  if (config.modelRelay?.gatewayNodeId !== config.daemon.nodeId) return "Select this host to run the kept gateways.";
  if (record.keptGatewayRestore === undefined ? record.modelGateway !== undefined : record.keptGatewayRestore.digest !== digest) {
    return "The saved gateway record does not match the kept folder.";
  }
  const gateway: Restore["gateway"] = {
    balancers: manifest.kinds,
    publicCaPath: teamClaudeCaPath(state),
    resources: [...manifest.containers.map(container => ({
      kind: "container" as const, name: container.name, image: container.image, volume: container.volume,
      ports: container.ports, containerId: container.id, created: container.created,
    })), ...manifest.volumes.map(volume => ({ kind: "volume" as const, ...volume }))],
    ...(manifest.codexOnboarding === undefined ? {} : { codexOnboarding: manifest.codexOnboarding }),
  };
  if (!validModelGatewayRecord(gateway)) return "The kept gateway record is damaged.";
  for (const kind of manifest.kinds) {
    const port = manifest.containers.find(container => container.name === MODEL_GATEWAY_CONTAINER_NAMES[kind])?.ports[0];
    if (port === undefined || block[kind]?.port !== port) return "The kept gateway ports differ from the planned configuration.";
  }
  if (manifest.dockerHost === undefined) delete block.dockerHost;
  else block.dockerHost = manifest.dockerHost;
  if (manifest.codexGatewayImage !== undefined) connector.codexGatewayImage = manifest.codexGatewayImage;
  if (block.codex !== undefined && verified.files.has(KEPT_FILES.codexGuest) && verified.files.has(KEPT_FILES.codexOperator)) {
    const files = codexLoginPaths(state);
    connector.providerUsage = { ...connector.providerUsage, codex: { port: block.codex.port, guestPasswordPath: files.guest, adminLoginPath: files.operator } };
  }
  return { verified, gateway, dockerHost: block.dockerHost, connectorState: connector.paths?.stateRoot ?? join(state, "connector") };
}

type RestoreInputs = Readonly<{
  state: string; recordPath: string; platform: NodeJS.Platform; record: InstallRecord; site: ReceiptSite;
  operations: ConfigWriteOperations | undefined; persist: () => Promise<void>; print: ((line: string) => void) | undefined;
  sweep?: typeof removeAllMachineKeys;
}>;

export async function restoreKeptGateway(restore: Restore, inputs: RestoreInputs): Promise<string | undefined> {
  const { verified, gateway, connectorState } = restore;
  const { manifest, digest, files } = verified;
  const { state, record, site, operations, persist } = inputs;
  if (record.keptGatewayRestore?.phase === "swept") return undefined;
  const destinations = gatewayMoveFiles({ stateDirectory: state, connectorStateRoot: connectorState });
  const keyPath = destinations.find(file => file.name === "keys")!.path;
  if (record.keptGatewayRestore === undefined) {
    const prior = await readConfigFileSnapshot(keyPath, undefined, operations);
    if (prior.text !== undefined && prior.text !== files.get(KEPT_FILES.keys)) return "Gateway takeover paused. The connector already has a different key record.";
  }
  record.modelGateway = gateway;
  record.keptGatewayRestore = { digest, phase: "pending" };
  await persist();
  const problem = await publishKeptFiles(restore, inputs, destinations);
  if (problem !== undefined) return problem;
  for (const image of manifest.receiptImages) {
    const ownership = image.ownership === "shared" ? "shared"
      : image.ownership === "created" && image.id !== undefined && image.removable ? "created" : "pre-existing";
    await recordInstallWrite(site, { kind: "docker", object: "image", name: image.name, ...(image.id === undefined ? {} : { id: image.id }) }, ownership);
  }
  const swept = await sweepKeptKeys(restore, inputs, keyPath);
  if (swept !== undefined) return swept;
  const latest = await readConfigFileSnapshot(keyPath, undefined, operations);
  await writeConfigFileAtomically(keyPath, JSON.stringify({ version: 1, keys: [] }),
    { replaceExisting: true, baseline: latest.baseline, flushFolder: true }, operations);
  record.keptGatewayRestore = { digest, phase: "swept" };
  await persist();
  return undefined;
}

async function publishKeptFiles({ verified, gateway }: Restore, { platform, operations }: RestoreInputs,
  destinations: ReturnType<typeof gatewayMoveFiles>): Promise<string | undefined> {
  for (const { name, path } of [...destinations, { name: "ca" as const, path: gateway.publicCaPath }]) {
    const text = verified.files.get(KEPT_FILES[name]);
    if (text === undefined) continue;
    const directory = dirname(path);
    if (platform === "win32") await securePrivateDirectory(directory, { platform });
    else {
      await mkdir(directory, { mode: 0o700, recursive: true });
      const entry = await lstat(directory);
      if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) {
        return `Gateway takeover paused. Make ${directory} private to your account.`;
      }
    }
    const prior = await readConfigFileSnapshot(path, undefined, operations);
    if (prior.links > 1) return `Gateway takeover paused. Restore destination has multiple links at ${path}.`;
    if (prior.text !== undefined && name === "keys") continue;
    if (prior.text !== undefined && prior.text !== text) return `Gateway takeover paused. Restore destination already exists at ${path}.`;
    if (prior.text !== text) await writeConfigFileAtomically(path, text, { replaceExisting: true, baseline: prior.baseline, flushFolder: true }, operations);
  }
  return undefined;
}

async function sweepKeptKeys({ verified, dockerHost }: Restore, { platform, recordPath, print, sweep = removeAllMachineKeys }: RestoreInputs,
  keyPath: string): Promise<string | undefined> {
  const { manifest, docker } = verified;
  const run: RemoveAllMachineKeysOptions["docker"] = async (args, input, ms, parent) => {
    const deadline = AbortSignal.timeout(Math.max(1, Math.floor(ms)));
    const signal = parent === undefined ? deadline : AbortSignal.any([parent, deadline]);
    if (input === undefined) return docker.run(args, "capture", signal);
    if (docker.runWithInput === undefined) throw new Error("Docker cannot supply gateway key input");
    let stdout = "";
    const result = await docker.runWithInput(args, () => Promise.resolve(input), signal, (chunk, stream) => {
      if (stream === "stdout") stdout += chunk;
    });
    return { exitCode: result.exitCode, stdout };
  };
  const keyRecords = { path: keyPath, platform, ...(platform === "win32" ? { windowsPrivacy: powershellPrivacy() } : {}) };
  const ports = Object.fromEntries((["claude", "codex"] as const).flatMap(kind => {
    const port = manifest.containers.find(container => container.name === MODEL_GATEWAY_CONTAINER_NAMES[kind])?.ports[0];
    return port === undefined ? [] : [[kind, port]];
  }));
  const removed = await sweep({ docker: run, recordPath, ports, keyRecords, limitMilliseconds: LOCAL_TOOL_HANG_CEILING_MS,
    ...(dockerHost === undefined ? {} : { dockerHost }),
    ...(manifest.codexGatewayImage === undefined ? {} : { codexImage: manifest.codexGatewayImage }) });
  for (const [name, result] of Object.entries(removed.gateways)) {
    if (result.state === "cleared" && (result.left.length > 0 || result.unnamedLeft > 0)) {
      print?.(`Handmade keys kept in ${name}: ${[...result.left, ...(result.unnamedLeft === 0 ? [] : [`${result.unnamedLeft} unnamed`])].join(", ")}.`);
    }
  }
  if (!removed.complete) {
    const orphan = (Object.keys(removed.gateways) as ModelBalancerId[]).find(kind => {
      const result = removed.gateways[kind];
      return result.state === "unreadable" && result.reason === "gateway-volume-without-container";
    });
    return orphan === undefined ? "Gateway takeover paused. Could not confirm old machine keys are gone."
      : `Gateway takeover paused. ${orphan} still has volume ${MODEL_GATEWAY_VOLUME_NAMES[orphan]}, but no container. Restore its container to keep its sign-ins, or remove the volume and its sign-ins, then retry.`;
  }
  return undefined;
}
