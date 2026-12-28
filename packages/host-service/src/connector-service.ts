import { posix, win32 } from "node:path";
import type { SetupAgentKind } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { ServiceSpec, ServiceTarget } from "./service.ts";

export type ConnectorServiceOptions = Readonly<{
  target: ServiceTarget;
  nodeProgram: string;
  repositoryRoot: string;
  homeDirectory: string;
  configHome: string;
  stateHome: string;
  logPath: string;
  installedAgentKinds?: readonly SetupAgentKind[] | undefined;
  modelGatewayMode?: NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]>["mode"] | undefined;
  antigravityPaths?: ServiceSpec["antigravityPaths"];
}>;

export function connectorServiceSpec(options: ConnectorServiceOptions): ServiceSpec {
  const paths = options.target.kind === "windows-task" ? win32 : posix;
  return {
    target: options.target,
    program: options.nodeProgram,
    arguments: [paths.join(options.repositoryRoot, "packages", "connector", "dist", "bin.js")],
    workingDirectory: options.homeDirectory,
    environment: { HOME: options.homeDirectory, XDG_CONFIG_HOME: options.configHome, XDG_STATE_HOME: options.stateHome,
      ...(options.installedAgentKinds === undefined ? {} : { CAIRN_INSTALLED_AGENT_KINDS: options.installedAgentKinds.join(",") }) },
    // Only the gateway connector administers balancer containers through Docker.
    agentCommands: ["codex", "claude", ...(options.modelGatewayMode === "gateway" && options.target.kind !== "windows-task" ? ["docker"] : [])],
    ...(options.target.kind === "launchd" ? {
      // Only Claude Code and Codex have a "-native" program behind a wrapper.
      optionalAgentCommands: (options.installedAgentKinds ?? ["codex", "claude"]).filter((agent) => agent !== "gemini").map((agent) => `${agent}-native`),
    } : {}),
    ...(options.antigravityPaths === undefined ? {} : { antigravityPaths: options.antigravityPaths }),
    run: { kind: "always" },
    logPath: options.logPath,
    ...(options.target.kind === "windows-task" ? {} : { logNode: options.nodeProgram }),
  };
}
