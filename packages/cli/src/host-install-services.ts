import { dirname, join, win32 } from "node:path";
import { readConnectorRuntimeDigest, readModelRelayRuntimeDigest, readNotificationRuntimeDigest, readSidecarRuntimeDigest, type CairnConfig, type ReleaseDigests } from "@cairn/contract/config";
import {
  connectorServiceSpec, headlessHerdrServiceSpec,
  planeServiceSpecs, type ServiceSpec, type ServiceTarget,
} from "@cairn/host-service";
import type { HostPaths } from "./host-install-config.ts";
import { digest } from "./host-install-record.ts";
import { planeConfigDigest } from "./plane-config-digest.ts";
export { planeConfigDigest } from "./plane-config-digest.ts";
import type { HostInstallContext } from "./install-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { discoverAntigravity } from "./install-antigravity.ts";
import { definitionRoot, withReleaseLink } from "./definition-root.ts";
import { recordInstalledAgentKinds, withInstalledAgentCommands } from "./installed-agent-commands.ts";

export async function requiredHostServices(config: CairnConfig, configText: string, tunnelText: string | undefined, paths: HostPaths, context: HostInstallContext, cloudflared: string | undefined, herdr: string, problems: string[], record: InstallRecord): Promise<readonly Readonly<{ spec: ServiceSpec; digest: string }>[]> {
  if (tunnelText !== undefined && cloudflared === undefined) {
    problems.push("cannot register tunnel service without cloudflared");
    return [];
  }
  const { uncertain } = await recordInstalledAgentKinds(record, problems, context.resolveCli);
  if (uncertain || record.agentKinds?.length === 0) return [];
  const previousProblems = problems.length;
  const antigravityPaths = await discoverAntigravity(context.platform, problems, context.resolveCli, record, context.print);
  if (problems.length !== previousProblems) return [];
  const pairing = antigravityPaths == null ? {} : { antigravityPaths };
  const target = (name: string) => hostServiceTarget(context, name);
  const pathsFor = context.platform === "win32" ? win32 : { join, dirname };
  const common = serviceCommon(context, paths);
  const link = definitionRoot(context).link;
  const relayTarget = config.modelRelay === undefined ? {} : { relay: target("relay") };
  const plane = tunnelText !== undefined && cloudflared !== undefined
    ? planeServiceSpecs({
        ...common, targets: { sidecar: target("sidecar"), tunnel: target("tunnel"), ...relayTarget }, logDirectory: paths.logDirectory,
        tunnel: { program: cloudflared, configPath: paths.tunnelConfigPath, name: config.tunnel.id ?? config.tunnel.name },
      })
    : planeServiceSpecs({
        ...common, targets: { sidecar: target("sidecar"), ...relayTarget }, logDirectory: paths.logDirectory,
      });
  const herdrSpec = withInstalledAgentCommands(headlessHerdrServiceSpec({ ...pairing, target: target("herdr"), daemon: config.daemon, herdrProgram: herdr, nodeDirectory: pathsFor.dirname(common.nodeProgram),
    homeDirectory: common.homeDirectory, configHome: common.configHome, stateHome: common.stateHome, logPath: pathsFor.join(paths.logDirectory, "herdr.log") }), record);
  const connector = withInstalledAgentCommands(connectorServiceSpec({ ...common, ...pairing, target: target("connector"), logPath: pathsFor.join(paths.logDirectory, "connector.log"), installedAgentKinds: record.agentKinds, modelGatewayMode: config.connector?.modelGateway?.mode }), record);
  const services = [
    { spec: withReleaseLink(plane.sidecar, link), digest: digest(JSON.stringify({ config: planeConfigDigest(configText), release: (context.releaseDigest ?? context.release?.sidecar ?? readSidecarRuntimeDigest)(context.repositoryRoot) })) },
    { spec: herdrSpec, digest: digest(JSON.stringify(herdrSpec)) },
    { spec: withReleaseLink(connector, link), digest: digest(JSON.stringify({ config: planeConfigDigest(configText), agentKinds: record.agentKinds, antigravityPaths, release: connectorReleaseDigest(context, problems) })) },
  ];
  if (tunnelText !== undefined && plane.tunnel !== undefined) services.push({ spec: plane.tunnel, digest: digest(tunnelText) });
  if (plane.relay !== undefined) services.push({ spec: withReleaseLink(plane.relay, link), digest: modelRelayDigest(configText, context) });
  return services;
}

/** The connector's build identity, on a host and on a member, so a code-only upgrade restarts it (CAI-3237). */
export function connectorReleaseDigest(context: Readonly<{ repositoryRoot: string; connectorDigest?: ((repositoryRoot: string) => string) | undefined; release?: ReleaseDigests }> & Pick<HostInstallContext, "phases">, problems: string[]): string | null {
  const known = context.connectorDigest ?? context.release?.connector;
  const started = Date.now();
  const clock = performance.now();
  let details = "";
  let exit = "error";
  try {
    const release = known !== undefined ? known(context.repositoryRoot)
      : readConnectorRuntimeDigest(context.repositoryRoot, (reading) => {
        details = ` path-ms=${Math.round(reading.pathMs)} read-ms=${Math.round(reading.readMs)} hash-ms=${Math.round(reading.hashMs)} files=${reading.files} bytes=${reading.bytes} skipped-files=${reading.skippedFiles} skipped-bytes=${reading.skippedBytes}`;
      });
    exit = "0";
    return release;
  } catch { problems.push("connector runtime release closure unreadable or invalid"); return null; }
  finally {
    if (known === undefined) try { context.phases?.record?.(`connector release-files${details}`, started, performance.now() - clock, exit); } catch { /* Timing is advisory. */ }
  }
}

type DefinitionContext = Pick<HostInstallContext, "nodeProgram" | "repositoryRoot" | "platform" | "environment">;

/** Specs name the definition root; digests keep reading the real release this install runs from. */
function serviceCommon(context: DefinitionContext, paths: HostPaths) {
  return { nodeProgram: context.nodeProgram ?? process.execPath, repositoryRoot: definitionRoot(context).root, homeDirectory: paths.home, configHome: paths.configHome, stateHome: paths.stateHome };
}

/**
 * The sidecar's spec exactly as the host install registers it, so admit can render it again and
 * compare. The sidecar spec reads none of the tunnel inputs, which admit does not have.
 */
export function sidecarServiceSpec(context: DefinitionContext, paths: HostPaths, target: ServiceTarget): ServiceSpec {
  return withReleaseLink(planeServiceSpecs({
    ...serviceCommon(context, paths), targets: { sidecar: target }, logDirectory: paths.logDirectory,
  }).sidecar, definitionRoot(context).link);
}

/**
 * The relay's own inputs only: its config block, the revocation document it follows, and its own
 * runtime closure. A sidecar-only deploy changes none of these, so it never restarts the relay.
 */
function modelRelayDigest(configText: string, context: Pick<HostInstallContext, "repositoryRoot" | "modelRelayDigest" | "release">): string {
  const raw = JSON.parse(configText) as { modelRelay?: unknown; sidecar?: { fleet?: { statePath?: unknown } } };
  const release = (context.modelRelayDigest ?? context.release?.modelRelay ?? readModelRelayRuntimeDigest)(context.repositoryRoot);
  return digest(JSON.stringify({ modelRelay: raw.modelRelay, statePath: raw.sidecar?.fleet?.statePath, release }));
}

export function notificationHostService(config: CairnConfig, configText: string, paths: HostPaths, context: HostInstallContext): Readonly<{ spec: ServiceSpec; digest: string }> | undefined {
  if (config.notifications?.kind !== "configured" || config.notifications.config.hostNodeId !== config.daemon.nodeId) return undefined;
  const plane = planeServiceSpecs({
    ...serviceCommon(context, paths),
    targets: { sidecar: hostServiceTarget(context, "sidecar"), notify: hostServiceTarget(context, "notify") }, logDirectory: paths.logDirectory,
  });
  const raw = JSON.parse(configText) as { notifications?: unknown; daemon: { nodeId: string } };
  return { spec: withReleaseLink(plane.notify!, definitionRoot(context).link), digest: digest(JSON.stringify({ notifications: raw.notifications, nodeId: raw.daemon.nodeId, release: (context.release?.notification ?? readNotificationRuntimeDigest)(context.repositoryRoot) })) };
}

export function hostServiceTarget(context: Pick<HostInstallContext, "platform" | "servicePrefix">, name: string): ServiceTarget {
  return context.platform === "win32" ? { kind: "windows-task", taskName: `${context.servicePrefix}${name}`.toLowerCase() } : { kind: "launchd", label: `${context.servicePrefix}${name}` };
}
