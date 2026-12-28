import { posix } from "node:path";
import type { AgentCliName } from "@cairn/agent-environment";
import type { CairnConfig } from "@cairn/contract/config";
import type { ServiceSpec, ServiceTarget } from "./service.ts";

/** The agent CLIs registration resolves onto the panes' PATH. withInstalledAgentCommands in the CLI decides about agy. */
export const HEADLESS_HERDR_AGENT_COMMANDS: readonly AgentCliName[] = ["codex", "claude"];

export type HeadlessHerdrServiceOptions = Readonly<{
  target: ServiceTarget;
  /** The parsed config's daemon block; an unset session is herdr's default session. */
  daemon: Pick<CairnConfig["daemon"], "session"> & Partial<Pick<CairnConfig["daemon"], "stateFeedUrl">>;
  /** The managed pinned Herdr binary, `<tools>/herdr-<pin>/herdr[.exe]`. */
  herdrProgram: string;
  /** The pinned Node's directory. It leads PATH because panes run `#!/usr/bin/env node` scripts such as cairn-report. */
  nodeDirectory: string;
  homeDirectory: string;
  configHome?: string;
  stateHome?: string;
  logPath: string;
  antigravityPaths?: ServiceSpec["antigravityPaths"];
}>;

/** The headless server for one session; the `herdr` TUI client is never part of it. */
export function herdrServerArguments(session: string | undefined): string[] {
  return session === undefined ? ["server"] : ["--session", session, "server"];
}

/**
 * The definition contains no Cairn release path and stays the same across releases that leave the spec,
 * supervisor definitions, Windows task host, and tool pins unchanged.
 */
export function headlessHerdrServiceSpec(options: HeadlessHerdrServiceOptions): ServiceSpec {
  const session = options.daemon.session;
  const socketPath = options.target.kind === "windows-task" && session === undefined
    ? herdrWindowsSocketPath(options.daemon.stateFeedUrl) : undefined;
  return {
    target: options.target,
    program: options.herdrProgram,
    arguments: herdrServerArguments(session),
    pathLead: options.nodeDirectory,
    workingDirectory: options.homeDirectory,
    environment: {
      HOME: options.homeDirectory,
      PROCESS_LAUNCHED_BY_Q: "1",
      ...(options.configHome === undefined ? {} : { XDG_CONFIG_HOME: options.configHome }),
      ...(options.stateHome === undefined ? {} : { XDG_STATE_HOME: options.stateHome }),
      ...(socketPath === undefined ? {} : { HERDR_SOCKET_PATH: socketPath }),
    },
    agentCommands: HEADLESS_HERDR_AGENT_COMMANDS,
    ...(options.antigravityPaths === undefined ? {} : { antigravityPaths: options.antigravityPaths }),
    run: { kind: "always" },
    logPath: options.logPath,
    ...(options.target.kind === "windows-task" ? {} : { logNode: posix.join(options.nodeDirectory, "node") }),
  };
}

/** The pipe name HERDR_SOCKET_PATH takes, from the config's `unix:` URL of a Windows pipe. */
export function herdrWindowsSocketPath(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const parsed = new URL(url);
  const path = decodeURIComponent(parsed.pathname).replaceAll("/", "\\");
  const prefix = "\\\\.\\pipe\\";
  return parsed.protocol === "unix:" && path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
}
