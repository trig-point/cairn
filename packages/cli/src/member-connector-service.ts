import { join } from "node:path";
import { type CairnConfigInput } from "@cairn/contract/config";
import { connectorServiceSpec, type ServiceSpec } from "@cairn/host-service";
import { digest } from "./host-install-record.ts";
import { connectorReleaseDigest } from "./host-install-services.ts";
import { canonicalAgentKinds, withInstalledAgentCommands } from "./installed-agent-commands.ts";
import { effectiveMemberConfigText } from "./member-config-render.ts";
import type { MemberPaths } from "./member-install-materials.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import type { SetupAgent } from "./setup-agent-types.ts";

export function memberServiceTarget(context: Pick<ResolvedMemberContext, "platform" | "servicePrefix">, name: string): ServiceSpec["target"] {
  return context.platform === "win32"
    ? { kind: "windows-task", taskName: `${context.servicePrefix}${name}`.toLowerCase() }
    : context.platform === "linux"
      ? { kind: "systemd-user", unitName: `${context.servicePrefix}${name}` }
      : { kind: "launchd", label: `${context.servicePrefix}${name}` };
}

type ConnectorContext = Pick<ResolvedMemberContext, "platform" | "servicePrefix" | "repositoryRoot" | "nodeProgram" | "connectorDigest" | "phases">;

export function memberConnectorService(config: CairnConfigInput, paths: MemberPaths, context: ConnectorContext, kinds: readonly SetupAgent[], problems: string[], antigravityPaths?: InstallRecord["antigravityPaths"]) {
  const agentKinds = canonicalAgentKinds(kinds);
  const configText = effectiveMemberConfigText(config, paths.configPath);
  const release = connectorReleaseDigest(context, problems);
  const spec = withInstalledAgentCommands(connectorServiceSpec({
    target: memberServiceTarget(context, "connector"),
    nodeProgram: context.nodeProgram ?? process.execPath,
    repositoryRoot: context.repositoryRoot,
    homeDirectory: paths.home,
    configHome: paths.configHome,
    stateHome: paths.stateHome,
    logPath: join(paths.logDirectory, "connector.log"),
    installedAgentKinds: agentKinds,
    modelGatewayMode: config.connector?.modelGateway?.mode,
    ...(antigravityPaths == null ? {} : { antigravityPaths }),
  }), { agentKinds });
  return { spec, agentKinds, configDigest: digest(configText), digest: digest(JSON.stringify({ configText, agentKinds, antigravityPaths, release })) };
}
