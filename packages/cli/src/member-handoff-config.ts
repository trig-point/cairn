import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveFleetStatePath, type CairnConfigInput, type ConfigEnvironment } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { memberQualificationUrl } from "@cairn/contract/fleet";
import { parseCorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import type { DarwinConnectorQualificationRequest } from "@cairn/host-service";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";
import { readFileIdentity } from "./member-handoff-transaction.ts";

type HostExclusion = Required<Pick<DarwinConnectorQualificationRequest, "hostPaths" | "hostPorts">>
  & Pick<DarwinConnectorQualificationRequest, "standalonePublisher">;

export function isInertFleetConfig(fleet: CairnConfigInput["sidecar"]["fleet"], nodeId: string, credentialPath: string | undefined): boolean {
  if (fleet === undefined) return true;
  if (fleet.statePath !== undefined || fleet.laneCeilings !== undefined || fleet.laneCapacityMode !== undefined) return false;
  if (fleet.crews !== undefined) return false;
  if (fleet.machines.length === 0) return true;
  const [machine] = fleet.machines;
  return fleet.machines.length === 1 && machine?.nodeId === nodeId
    && machine.role === undefined && machine.crew === undefined && machine.credentialPath === credentialPath;
}

export async function standalonePublisherAt(path: string, home: string) {
  const file = await readFileIdentity(path).catch(() => undefined);
  if (file === undefined) return undefined;
  const config = parseCorpusConfig(file.text.toString("utf8"));
  if (!config?.remoteUrl?.trim()) return undefined;
  const { identity } = file;
  return { home, path, config, async verify() {
    const current = await readFileIdentity(path).catch(() => undefined);
    return isDeepStrictEqual(current?.identity, identity);
  } };
}

/** A candidate still needs every listed path and port checked by Darwin qualification. */
export async function classifyMemberHandoffConfig(text: string, environment: ConfigEnvironment, nodeId: string, uplink: string): Promise<{
  config: CairnConfigInput; hostExclusion: HostExclusion;
}> {
  const paths = resolveHostInstallPaths(environment, nodeId);
  retiredMemberValueSpans(text, true);
  const config = JSON.parse(parseEffectiveMemberConfigText(text, paths.configPath)) as CairnConfigInput;
  const connector = config.connector;
  const listener = config.sidecar.fleet?.uplink ?? connector?.uplink;
  memberQualificationUrl(uplink);
  if (connector === undefined || connector.uplink.url !== uplink || config.daemon.nodeId !== nodeId
    || listener === undefined || !["127.0.0.1", "::1"].includes(listener.bindHost)
    || config.notifications !== undefined
    || !isAbsolute(connector.uplink.credentialPath) || !isInertFleetConfig(config.sidecar.fleet, nodeId, connector.uplink.credentialPath)
    || config.modelRelay !== undefined || connector.modelGateway?.mode === "gateway" || connector.corpusPublisher !== undefined
    || config.tunnel.id !== undefined || config.tunnel.credentialsFile !== undefined
    || config.sidecar.webBuildDirectory !== undefined || config.sidecar.access !== undefined || config.sidecar.githubActions !== undefined
    || config.corpus?.canonicalNodeId === nodeId || config.corpus?.authoringRoot !== undefined || config.corpus?.databasePath !== undefined) {
    throw new Error("Cannot exclude local host ownership.");
  }
  // A remote-backed publisher can coexist with a connector. Cairn host checks still apply.
  const standalonePublisher = await standalonePublisherAt(paths.publisherConfigPath, paths.home);
  const publisherPaths = standalonePublisher === undefined ? [paths.publisherConfigPath] : [];
  return { config, hostExclusion: {
    hostPaths: [paths.recordPath, ...publisherPaths, paths.authoringRoot, paths.corpusBootstrapPath, paths.tunnelConfigPath,
      resolveFleetStatePath(undefined, environment), join(paths.cairnState, "retained-member-ownership.json")],
    hostPorts: [config.sidecar.port, listener.port],
    standalonePublisher,
  } };
}
