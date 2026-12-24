import { execFile } from "node:child_process";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { readProcessEnvironment } from "./gemini-launch-env.ts";

export type HerdrConfigLocation = Readonly<{ path: string } | { problem: string }>;
export type HerdrConfigLocator = (installedPath: string) => Promise<HerdrConfigLocation>;

export type HerdrServerReads = Readonly<{
  platform: NodeJS.Platform;
  /** The shell of any pane of the running Herdr; undefined where no pane has one. */
  shellPid(): Promise<number | undefined>;
  parentOf(pid: number): Promise<Readonly<{ pid: number; command: string }> | undefined>;
  environmentOf(pid: number): Promise<readonly string[]>;
}>;

/** The one daemon call the locator makes; importing the executor's client type would close an import cycle. */
type DaemonRequests = Readonly<{
  request(nodeId: string, method: string, params: Readonly<Record<string, unknown>>, expectedResultType: string): Promise<Readonly<Record<string, unknown>>>;
}>;

const USED = ["HERDR_CONFIG_PATH", "XDG_CONFIG_HOME", "HOME"] as const;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

/**
 * The config file a Herdr with this environment loads. The entries can hold keys, so only the three
 * names are read and nothing else leaves here.
 */
export function herdrConfigFromEnvironment(entries: readonly string[], platform: NodeJS.Platform): HerdrConfigLocation {
  const values = new Map<string, string>();
  for (const name of USED) {
    const at = entries.flatMap((entry, index) => entry.startsWith(`${name}=`) ? [index] : []);
    if (at.length === 0) continue;
    // `ps` separates entries by spaces, so a following word without an assignment belongs to this value.
    const following = entries[at[0]! + 1];
    const value = entries[at[0]!]!.slice(name.length + 1);
    if (at.length > 1 || !isAbsolute(value) || (platform !== "linux" && following !== undefined && !ASSIGNMENT.test(following))) {
      return { problem: `the Herdr server's ${name} cannot be read without doubt` };
    }
    values.set(name, value);
  }
  const set = values.get("HERDR_CONFIG_PATH");
  if (set !== undefined) return { path: set };
  const home = values.get("HOME");
  const configHome = values.get("XDG_CONFIG_HOME") ?? (home === undefined ? undefined : join(home, ".config"));
  return configHome === undefined ? { problem: "the Herdr server's environment did not show its config folder" }
    : { path: join(configHome, "herdr", "config.toml") };
}

/** Finds the running server as the parent of a pane's shell, and reads which config its environment names. */
export function herdrConfigLocator(reads: HerdrServerReads): HerdrConfigLocator {
  return async (installedPath) => {
    // Windows cannot read another process's environment; the install sets HERDR_CONFIG_PATH for the whole user.
    if (reads.platform === "win32") return { path: installedPath };
    try {
      const shell = await reads.shellPid();
      const server = shell === undefined ? undefined : await reads.parentOf(shell);
      if (server === undefined || !basename(server.command).startsWith("herdr")) return { problem: "the running Herdr server was not found" };
      return herdrConfigFromEnvironment(await reads.environmentOf(server.pid), reads.platform);
    } catch (error) {
      // A failed `ps` carries the environment in its error, so only the code is kept.
      const code = (error as NodeJS.ErrnoException).code;
      return { problem: `the Herdr server could not be read (${code ?? "no code"})` };
    }
  };
}

const run = promisify(execFile);

async function parentOf(pid: number): Promise<Readonly<{ pid: number; command: string }> | undefined> {
  const ps = async (field: string, of: number) => (await run("/bin/ps", ["-o", `${field}=`, "-p", String(of)], {
    timeout: 2_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, windowsHide: true,
  })).stdout.trim();
  const parent = Number(await ps("ppid", pid));
  return Number.isInteger(parent) && parent > 1 ? { pid: parent, command: await ps("comm", parent) } : undefined;
}

/** The locator for this machine's Herdr, asked over its daemon socket. */
export function daemonHerdrConfigLocator(client: DaemonRequests, nodeId: string,
  platform: NodeJS.Platform = process.platform): HerdrConfigLocator {
  return herdrConfigLocator({
    platform, parentOf,
    environmentOf: async (pid) => await readProcessEnvironment(pid, 2_000),
    shellPid: async () => {
      const { panes } = await client.request(nodeId, "pane.list", {}, "pane_list");
      let failed: unknown;
      // A pane can have closed since the list, or hold no shell, so the next one is asked.
      for (const pane of Array.isArray(panes) ? panes as { pane_id?: unknown }[] : []) {
        if (typeof pane?.pane_id !== "string") continue;
        try {
          const info = await client.request(nodeId, "pane.process_info", { pane_id: pane.pane_id }, "pane_process_info");
          const shell = (info.process_info as { shell_pid?: unknown } | undefined)?.shell_pid;
          if (typeof shell === "number") return shell;
        } catch (error) {
          failed = error;
        }
      }
      if (failed !== undefined) throw failed as Error;
      return undefined;
    },
  });
}
