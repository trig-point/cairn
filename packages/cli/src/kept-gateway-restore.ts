import { rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CairnConfigInput, ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT, CODEX_LB_HOST_PORT, TEAMCLAUDE_HOST_PORT } from "@cairn/contract/install-config";
import { readConfigFileSnapshot, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { securePrivateDirectory } from "@cairn/host-service";
import { powershellPrivacy } from "@cairn/connector";
import { removeAllMachineKeys, type RemoveAllMachineKeysOptions } from "@cairn/connector/gateway-key-removal";
import { gatewayMoveFiles } from "./gateway-move-items.ts";
import { codexLoginPaths } from "./codex-lb-logins.ts";
import { KEPT_FILES, keptGatewaysFolder, readVerifiedKeptGateways } from "./kept-gateways.ts";
import { recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";
import { classifyKeptTakeover, type InstallRecord } from "./install-shared-types.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { validModelGatewayRecord } from "./model-gateway-record.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import { qualifyProtectedDirectory, readProtectedText } from "./admission-files.ts";
import { handoffKeptHolder } from "./kept-gateway-inspection.ts";
import { WSL_HOLDER_TASK } from "./setup-readiness-runtime.ts";
import { entryAt } from "./uninstall-files.ts";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";

type Verified = Exclude<Awaited<ReturnType<typeof readVerifiedKeptGateways>>, string | undefined>;
type Restore = Readonly<{ verified: Verified; gateway: NonNullable<InstallRecord["modelGateway"]>; dockerHost: string | undefined; connectorState: string }>;
const HOST_PORTS: Record<ModelBalancerId, number> = { claude: TEAMCLAUDE_HOST_PORT, codex: CODEX_LB_HOST_PORT, gemini: CLIPROXYAPI_HOST_PORT };

export function keptGatewayChoice(kept: Verified, localGateway: boolean, kinds: readonly ModelBalancerId[], print?: (line: string) => void): string | undefined {
  const names = kept.manifest.kinds.join(", ");
  if (!localGateway) { print?.(`Leaving ${kept.manifest.containers.map(container => container.name).join(", ")} and ${kept.folder} in place.`); return undefined; }
  if (kinds.length !== kept.manifest.kinds.length || !kept.manifest.kinds.every(kind => kinds.includes(kind))) {
    return `Nothing changed. Kept gateway kinds are ${names}. Select those kinds to take them over.`;
  }
  for (const kind of kinds) {
    const name = MODEL_GATEWAY_CONTAINER_NAMES[kind];
    if (kept.manifest.containers.find(container => container.name === name)?.ports[0] !== HOST_PORTS[kind]) {
      return `Nothing changed. Kept container ${name} does not use the required port ${HOST_PORTS[kind]}.`;
    }
  }
  print?.(`Taking over kept gateways from ${kept.folder}: ${names}. Existing sign-ins stay.`);
  return undefined;
}

export async function finishKeptGateway(restore: Restore | undefined, home: string, environment: NodeJS.ProcessEnv, record: InstallRecord, site: ReceiptSite,
  publication: { path: string; operations: ConfigWriteOperations | undefined }, handoff = handoffKeptHolder): Promise<void> {
  const marker = record.keptGatewayRestore;
  if (marker?.phase !== "swept") throw new Error("Gateway takeover is pending.");
  const folder = keptGatewaysFolder(home);
  const retired = `${folder}.retiring-${marker.digest}`;
  const prior = await entryAt(retired);
  if (restore !== undefined) {
    if (prior !== undefined || restore.verified.folder !== folder || restore.verified.digest !== marker.digest) throw new Error("Kept gateway retirement conflicts with the saved takeover.");
    const holder = restore.verified.manifest.wslHolder;
    if (holder !== undefined) await handoff(environment, folder, holder,
      () => recordInstallWrite(site, { kind: "windows-task", taskName: WSL_HOLDER_TASK }, "created"));
    await rename(folder, retired);
  } else if (prior !== undefined && !prior.isDirectory()) throw new Error("The kept gateway retirement path is not a directory.");
  await rm(retired, { recursive: true, force: true });
  const problems: string[] = [];
  const current = await readInstallRecord(publication.path, problems);
  if (problems.length || current.keptGatewayRestore?.digest !== marker.digest || classifyKeptTakeover(null, current).kind !== "retiring") throw new Error("The saved takeover changed during retirement.");
  delete current.keptGatewayRestore;
  await writeInstallRecord(publication.path, current, publication.operations, true);
}

export function planKeptGatewayRestore(verified: Verified, config: CairnConfigInput, state: string, record: InstallRecord): Restore | string {
  const { manifest, digest } = verified;
  const connector = config.connector;
  const block = connector?.modelGateway;
  const selected = config.modelRelay?.balancers;
  if (connector === undefined || block?.mode !== "gateway" || selected?.length !== manifest.kinds.length
    || !manifest.kinds.every(kind => selected.includes(kind))) return "Select this host and the kept gateway kinds.";
  if (config.modelRelay?.gatewayNodeId !== config.daemon.nodeId) return "Select this host to run the kept gateways.";
  if (classifyKeptTakeover(digest, record).kind === "conflict") return "The saved gateway record does not match the kept folder.";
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
    config.sidecar.providerUsage = { ...config.sidecar.providerUsage, codex: { mode: "managed" } };
  }
  return { verified, gateway, dockerHost: block.dockerHost, connectorState: connector.paths?.stateRoot ?? join(state, "connector") };
}

type RestoreInputs = Readonly<{
  state: string; recordPath: string; platform: NodeJS.Platform; record: InstallRecord; site: ReceiptSite;
  operations: ConfigWriteOperations | undefined; persist: () => Promise<void>; print: ((line: string) => void) | undefined;
  signal?: AbortSignal | undefined; sweepStages?: (paths: readonly string[]) => Promise<void>;
  sweep?: typeof removeAllMachineKeys;
  retry?: NonNullable<InstallRecord["keptGatewayRestore"]>["retry"];
}>;

export async function restoreKeptGateway(restore: Restore, inputs: RestoreInputs): Promise<string | undefined> {
  const { verified, gateway, connectorState } = restore;
  const { manifest, digest, files } = verified;
  const { state, record, site, operations, persist } = inputs;
  const destinations = gatewayMoveFiles({ stateDirectory: state, connectorStateRoot: connectorState });
  const keyPath = destinations.find(file => file.name === "keys")!.path;
  const proofPath = join(dirname(keyPath), `kept-${Buffer.from(digest, "hex").toString("base64url")}.json`);
  await prepareRestoreDirectory(keyPath, inputs.platform);
  await inputs.sweepStages?.([keyPath, proofPath]);
  if (record.keptGatewayRestore?.phase === "swept") {
    await rm(proofPath, { force: true });
    return undefined;
  }
  const keyBackup = files.get(KEPT_FILES.keys);
  const emptyKeys = '{"version":1,"keys":[]}';
  const prior = await protectedSnapshot(keyPath, inputs);
  if (prior.text !== undefined && prior.text !== keyBackup &&
    !(record.keptGatewayRestore?.phase === "pending" && prior.text === emptyKeys)) return "Gateway takeover paused. The connector already has a different key record.";
  const evidence = await protectedSnapshot(proofPath, inputs);
  if (record.keptGatewayRestore === undefined && evidence.text !== undefined) return "Gateway takeover paused. The key sweep file already exists.";
  if (!includesSavedKeys(evidence.text, keyBackup)) return "Gateway takeover paused. The key sweep file is missing saved keys.";
  record.modelGateway = gateway;
  record.keptGatewayRestore = { digest, phase: "pending", retry: record.keptGatewayRestore?.retry ?? inputs.retry };
  await persist();
  const problem = await publishKeptFiles(restore, inputs, destinations);
  if (problem !== undefined) return problem;
  for (const image of manifest.receiptImages) {
    const ownership = image.ownership === "shared" ? "shared"
      : image.ownership === "created" && image.id !== undefined && image.removable ? "created" : "pre-existing";
    await recordInstallWrite(site, { kind: "docker", object: "image", name: image.name, ...(image.id === undefined ? {} : { id: image.id }) }, ownership);
  }
  if (evidence.text === undefined) await writeConfigFileAtomically(proofPath, keyBackup ?? emptyKeys,
    { replaceExisting: false, flushFolder: true }, operations);
  const swept = await sweepKeptKeys(restore, inputs, proofPath);
  if (swept !== undefined) return swept;
  inputs.signal?.throwIfAborted();
  const latest = await protectedSnapshot(keyPath, inputs);
  if (![undefined, keyBackup, emptyKeys].includes(latest.text)) return "Gateway takeover paused. The connector key record changed.";
  await writeConfigFileAtomically(keyPath, emptyKeys,
    { replaceExisting: true, baseline: latest.baseline, flushFolder: true }, operations);
  record.keptGatewayRestore = { ...record.keptGatewayRestore, phase: "swept" };
  await persist();
  await rm(proofPath, { force: true });
  return undefined;
}

function includesSavedKeys(evidence: string | undefined, backup: string | undefined): boolean {
  if (evidence === undefined || backup === undefined) return true;
  const saved = (text: string) => (JSON.parse(text) as { keys: { nodeId: string; fingerprint: string }[] }).keys.map(entry => `${entry.nodeId}:${entry.fingerprint}`);
  const retained = new Set(saved(evidence));
  return saved(backup).every(key => retained.has(key));
}

async function prepareRestoreDirectory(path: string, platform: NodeJS.Platform): Promise<void> {
  const directory = dirname(path);
  if (platform === "win32") await securePrivateDirectory(directory, { platform });
  await qualifyProtectedDirectory(directory, true, { platform });
}

async function protectedSnapshot(path: string, { platform, operations }: RestoreInputs) {
  const text = await readProtectedText(path, { platform });
  const snapshot = await readConfigFileSnapshot(path, undefined, operations);
  if (snapshot.links > 1 || snapshot.text !== text) throw new Error("Unsafe kept gateway destination");
  return snapshot;
}

async function publishKeptFiles({ verified, gateway }: Restore, inputs: RestoreInputs,
  destinations: ReturnType<typeof gatewayMoveFiles>): Promise<string | undefined> {
  for (const { name, path } of [...destinations, { name: "ca" as const, path: gateway.publicCaPath }]) {
    const text = verified.files.get(KEPT_FILES[name]);
    if (text === undefined) continue;
    await prepareRestoreDirectory(path, inputs.platform);
    await inputs.sweepStages?.([path]);
    const prior = await protectedSnapshot(path, inputs);
    if (prior.text !== undefined && name === "keys") continue;
    if (prior.text !== undefined && prior.text !== text) return `Gateway takeover paused. Restore destination already exists at ${path}.`;
    if (prior.text !== text) await writeConfigFileAtomically(path, text, { replaceExisting: true, baseline: prior.baseline, flushFolder: true }, inputs.operations);
  }
  return undefined;
}

async function sweepKeptKeys({ verified, dockerHost }: Restore, { platform, recordPath, print, signal: cancelled, sweep = removeAllMachineKeys }: RestoreInputs,
  keyPath: string): Promise<string | undefined> {
  const { manifest, docker } = verified;
  const run: RemoveAllMachineKeysOptions["docker"] = async (args, input, ms, parent) => {
    const deadline = AbortSignal.timeout(Math.max(1, Math.floor(ms)));
    const signal = AbortSignal.any([deadline, ...[cancelled, parent].filter(item => item !== undefined)]);
    if (input === undefined) {
      const result = await docker.run(args, "capture", signal);
      return signal.aborted ? { exitCode: 124, stdout: "" } : result;
    }
    if (docker.runWithInput === undefined) throw new Error("Docker cannot supply gateway key input");
    const result = await docker.runWithInput(args, () => Promise.resolve(input), signal, undefined, "capture");
    return signal.aborted ? { exitCode: 124, stdout: "" } : result;
  };
  const keyRecords = { path: keyPath, platform, ...(platform === "win32" ? { windowsPrivacy: powershellPrivacy() } : {}) };
  const ports = Object.fromEntries((["claude", "codex"] as const).flatMap(kind => {
    const port = manifest.containers.find(container => container.name === MODEL_GATEWAY_CONTAINER_NAMES[kind])?.ports[0];
    return port === undefined ? [] : [[kind, port]];
  }));
  const removed = await sweep({ docker: run, recordPath, ports, keyRecords, limitMilliseconds: LOCAL_TOOL_HANG_CEILING_MS,
    ...(print === undefined ? {} : { onDiagnostic: print }),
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
    const faults = Object.entries(removed.gateways).flatMap(([name, result]) => "reason" in result ? [`${name}: ${result.reason}`] : []);
    return orphan === undefined ? `Gateway takeover paused. Could not confirm old machine keys are gone. ${faults.join(", ")}`
      : `Gateway takeover paused. ${orphan} still has volume ${MODEL_GATEWAY_VOLUME_NAMES[orphan]}, but no container. Restore its container to keep its sign-ins, or remove the volume and its sign-ins, then retry.`;
  }
  return undefined;
}
