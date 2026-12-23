import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const AGENT_NAME = "probe-agent";
const READY_TIMEOUT_MS = 15_000;

export type ThrowawayHerdr = Readonly<{
  agentName: string;
  apiSocket: string;
  clientSocket: string;
  /** Names only throwaway folders, so a sidecar or connector started with it cannot reach the operator's own. */
  environment: NodeJS.ProcessEnv;
  scratch: string;
  stop: () => Promise<void>;
}>;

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
  // Built from nothing: an inherited HERDR_SOCKET_PATH would name the operator's Herdr. PATH leaves out the
  // folders agents install to, because the connector runs every agent program it finds.
  const environment: NodeJS.ProcessEnv = {
    HOME: folder("home"),
    XDG_CONFIG_HOME: folder("xdg"),
    XDG_STATE_HOME: folder("state"),
    XDG_DATA_HOME: folder("data"),
    TMPDIR: scratch,
    PATH: [folder("bin"), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    HERDR_SOCKET_PATH: apiSocket,
    HERDR_CLIENT_SOCKET_PATH: clientSocket,
  };
  for (const name of ["home", "xdg", "state", "data", "bin", "agent"]) {
    await mkdir(folder(name));
  }
  await symlink(program, join(folder("bin"), "herdr"));
  // Herdr names an agent by its foreground program, so the stand-in runs Node under the name claude.
  const claude = join(folder("agent"), "claude");
  await symlink(process.execPath, claude);

  const server = spawn(program, ["server"], { cwd: scratch, env: environment, stdio: "ignore", windowsHide: true });
  const exited = new Promise<void>((resolveExit) => {
    server.once("exit", () => resolveExit());
    server.once("error", () => resolveExit());
  });
  // A killed run never reaches stop, and a Herdr left behind keeps running until somebody finds it.
  const abandon = (): void => {
    server.kill("SIGKILL");
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  };
  process.once("exit", abandon);
  const stop = async (): Promise<void> => {
    process.off("exit", abandon);
    server.kill("SIGTERM");
    await exited;
    await rm(scratch, { recursive: true, force: true });
  };
  const herdr = (...parameters: string[]): string =>
    execFileSync(program, parameters, { env: environment, encoding: "utf8", windowsHide: true });
  try {
    await waitUntil("the throwaway Herdr opened no sockets", () => existsSync(apiSocket) && existsSync(clientSocket));
    const created = JSON.parse(herdr("workspace", "create", "--cwd", scratch, "--label", "keystroke-probe", "--no-focus")) as {
      result: { root_pane: { pane_id: string } };
    };
    const paneId = created.result.root_pane.pane_id;
    herdr("pane", "run", paneId, `${claude} ${resolve(import.meta.dirname, "stand-in-agent.mts")}`);
    await waitUntil("the stand-in agent showed no prompt", () => herdr("agent", "list").includes('"agent_status":"idle"'));
    herdr("pane", "report-agent-session", "--source", "herdr:claude", "--agent", "claude", "--agent-session-id", randomUUID(), paneId);
    herdr("agent", "rename", paneId, AGENT_NAME);
  } catch (error: unknown) {
    await stop();
    throw error;
  }
  return { agentName: AGENT_NAME, apiSocket, clientSocket, environment, scratch, stop };
}
