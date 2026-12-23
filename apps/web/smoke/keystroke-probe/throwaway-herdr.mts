import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import { standInAgentPath } from "./stand-in-agent.mts";

const AGENT_NAME = "probe-agent";
const READY_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 5_000;

export type ThrowawayHerdr = Readonly<{
  agentName: string;
  apiSocket: string;
  clientSocket: string;
  /**
   * Names only throwaway folders. Two readers in Cairn ignore HOME and still look in the operator's own:
   * the connector's review capacity and the sidecar's keychain lookup. Neither writes there.
   */
  environment: NodeJS.ProcessEnv;
  scratch: string;
  stop: () => Promise<void>;
}>;

/** Asks a process to end, and ends it by force when it does not. */
export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
  await exited;
  clearTimeout(force);
}

function installedHerdr(): string {
  const program = (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, "herdr")).find((path) => existsSync(path));
  if (program === undefined) {
    throw new Error("herdr is not on PATH");
  }
  return program;
}

async function waitUntil(description: string, ready: () => boolean): Promise<void> {
  const deadline = performance.now() + READY_TIMEOUT_MS;
  while (!ready()) {
    if (performance.now() >= deadline) {
      throw new Error(`${description} within ${String(READY_TIMEOUT_MS)} ms`);
    }
    await pause(100);
  }
}

/** A second Herdr with its own home folder and sockets, holding one stand-in agent at an empty prompt. */
export async function startThrowawayHerdr(): Promise<ThrowawayHerdr> {
  const program = installedHerdr();
  const scratch = await mkdtemp(join(tmpdir(), "ckp-"));
  const folder = (name: string): string => join(scratch, name);
  const apiSocket = join(folder("xdg"), "herdr", "herdr.sock");
  const clientSocket = join(folder("xdg"), "herdr", "herdr-client.sock");
  // Starts empty: an inherited HERDR_SOCKET_PATH would name the operator's Herdr. The connector runs every agent
  // program it finds, so Node is linked in rather than its folder, and the installed kinds stop its login-shell lookup.
  const environment: NodeJS.ProcessEnv = {
    HOME: folder("home"),
    XDG_CONFIG_HOME: folder("xdg"),
    XDG_STATE_HOME: folder("state"),
    XDG_DATA_HOME: folder("data"),
    TMPDIR: scratch,
    PATH: [folder("bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    HERDR_SOCKET_PATH: apiSocket,
    HERDR_CLIENT_SOCKET_PATH: clientSocket,
    CAIRN_INSTALLED_AGENT_KINDS: "claude,codex",
  };
  let server: ChildProcess | undefined;
  // A killed run never reaches stop, and a Herdr left behind keeps running until somebody finds it.
  const abandon = (): void => {
    server?.kill("SIGKILL");
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  };
  process.once("exit", abandon);
  const stop = async (): Promise<void> => {
    if (server !== undefined) {
      await stopChild(server);
    }
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    process.off("exit", abandon);
  };
  const herdr = (...parameters: string[]): string =>
    execFileSync(program, parameters, { env: environment, encoding: "utf8", windowsHide: true });
  try {
    for (const name of ["home", "xdg", "state", "data", "bin", "agent"]) {
      await mkdir(folder(name));
    }
    await symlink(program, join(folder("bin"), "herdr"));
    await symlink(process.execPath, join(folder("bin"), "node"));
    // Herdr names an agent by its foreground program, so the stand-in runs Node under the name claude.
    const claude = join(folder("agent"), "claude");
    await symlink(process.execPath, claude);
    server = spawn(program, ["server"], { cwd: scratch, env: environment, stdio: "ignore", windowsHide: true });
    server.once("error", () => undefined);
    await waitUntil("the throwaway Herdr opened no sockets", () => existsSync(apiSocket) && existsSync(clientSocket));
    const created = JSON.parse(herdr("workspace", "create", "--cwd", scratch, "--label", "keystroke-probe", "--no-focus")) as {
      result: { root_pane: { pane_id: string } };
    };
    const paneId = created.result.root_pane.pane_id;
    herdr("pane", "run", paneId, `${claude} ${standInAgentPath}`);
    await waitUntil("the stand-in agent showed no prompt", () => herdr("agent", "list").includes('"agent_status":"idle"'));
    herdr("pane", "report-agent-session", "--source", "herdr:claude", "--agent", "claude", "--agent-session-id", randomUUID(), paneId);
    herdr("agent", "rename", paneId, AGENT_NAME);
  } catch (error: unknown) {
    await stop();
    throw error;
  }
  return { agentName: AGENT_NAME, apiSocket, clientSocket, environment, scratch, stop };
}
