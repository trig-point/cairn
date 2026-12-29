import { dirname, join } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { resolveProgramRunPath, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import type { MoveReference } from "@cairn/contract/host-record";
import { recordedLaunchCommand, recordedProgramArguments } from "./recorded-arguments.ts";
import { serviceName, type ServiceDefinition, type ServiceSpec, type ServiceTarget } from "./service.ts";

export const ROLE_MOVE_SERVICE_SUFFIX = "role-move";
export const ROLE_MOVE_SERVICE_NAME = `${HOST_INSTALL_SERVICE_PREFIX}${ROLE_MOVE_SERVICE_SUFFIX}`;
export const ROLE_MOVE_INTERVAL_SECONDS = 60;

export type RoleMoveServiceOptions = Readonly<{
  target: ServiceTarget;
  /** Absolute path of the pinned Node executable. */
  nodeProgram: string;
  /** Built `cairn` CLI entry point. */
  cliPath: string;
  role: MoveReference["role"];
  targetMachine: string;
  number: number;
  homeDirectory: string;
  configHome?: string;
  stateHome?: string;
  logPath?: string;
  releaseLink?: string;
  intervalSeconds?: number;
}>;

export function roleMoveServiceTarget(platform: NodeJS.Platform, name = ROLE_MOVE_SERVICE_NAME): ServiceTarget {
  return platform === "win32" ? { kind: "windows-task", taskName: name.toLowerCase() } : { kind: "launchd", label: name };
}

/** Lives inside `program-runs`, which host-state leaves alone and uninstall removes after stopping services. */
export function resolveRoleMoveLockPath(environment: ConfigEnvironment = process.env): string {
  return join(dirname(resolveProgramRunPath(ROLE_MOVE_RUN, environment)), "role-move-lock.db");
}

/**
 * The move program runs on its own 60-second schedule outside the sidecar, relay, connector and Herdr.
 * The service definition carries the move's immutable arguments so restarts need no extra state file.
 */
export function roleMoveServiceSpec(options: RoleMoveServiceOptions): ServiceSpec {
  const environment: Record<string, string> = { HOME: options.homeDirectory };
  if (options.configHome !== undefined) environment.XDG_CONFIG_HOME = options.configHome;
  if (options.stateHome !== undefined) environment.XDG_STATE_HOME = options.stateHome;
  return {
    target: options.target,
    program: options.nodeProgram,
    arguments: [
      options.cliPath, "role-move", "run",
      "--role", options.role,
      "--to", options.targetMachine,
      "--number", String(options.number),
      "--service-name", serviceName(options.target),
    ],
    workingDirectory: options.homeDirectory,
    environment,
    agentCommands: [],
    run: { kind: "every", intervalSeconds: options.intervalSeconds ?? ROLE_MOVE_INTERVAL_SECONDS },
    ...(options.releaseLink === undefined ? {} : { releaseLink: options.releaseLink }),
    ...(options.logPath === undefined ? {} : {
      logPath: options.logPath,
      ...(options.target.kind === "windows-task" ? {} : { logNode: options.nodeProgram }),
    }),
  };
}

/** Whether a live service definition launches Cairn's `role-move run` command. */
export function isRoleMoveServiceDefinition(definitions: readonly ServiceDefinition[], kind: ServiceTarget["kind"]): boolean {
  const words = kind === "launchd" ? recordedProgramArguments(definitions, kind) : recordedLaunchCommand(definitions, kind);
  return words !== undefined && words.length >= 4 && words[2] === "role-move" && words[3] === "run";
}
