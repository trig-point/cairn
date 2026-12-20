import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { type ToolRunner } from "./herdr-signing/mac-tools.ts";
import { createLoggedMacToolRunner } from "./setup-command-runner.ts";
import { uninstallCommandContext } from "./uninstall-command.ts";
import { pinnedMuxPath } from "./mcp-mux-runtime.ts";
import { MCP_NAMESPACE } from "./uninstall-mcp.ts";
import { contains, entryAt } from "./uninstall-files.ts";

type ProcessIdentity = Readonly<{ pid: number; parent: number; uid: number; started: string; path: string }>;
const STOP_LIMIT_MS = 30_000;

async function snapshot(run: ToolRunner, ceilingMs: number): Promise<ProcessIdentity[]> {
  const result = await run({ program: "/bin/ps", arguments: ["-axo", "pid=,ppid=,uid=,lstart=,comm="], ceilingMs });
  if (result.code !== 0 || result.stdout.trim() === "") throw new Error("cannot read MCP process identities");
  return result.stdout.trim().split("\n").map(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/u.exec(line);
    if (row === null) throw new Error("cannot read MCP process identities");
    return { pid: Number(row[1]), parent: Number(row[2]), uid: Number(row[3]), started: row[4]!, path: row[5]! };
  });
}

function sameProcess(expected: ProcessIdentity, actual: ProcessIdentity): boolean {
  return expected.pid === actual.pid && expected.uid === actual.uid && expected.started === actual.started && expected.path === actual.path;
}

const named = (processes: readonly ProcessIdentity[]) => processes.map(identity => `pid ${String(identity.pid)} ${identity.path}`).join(", ");

function ownedTree(daemon: ProcessIdentity, all: readonly ProcessIdentity[], tools: string): ProcessIdentity[] {
  const selected = [daemon];
  for (let count = 0; count < selected.length; count++) {
    for (const identity of all) if (identity.parent === selected[count]!.pid && !selected.some(known => known.pid === identity.pid)) selected.push(identity);
  }
  if (selected.some(identity => identity.uid !== process.getuid?.() || !contains(tools, identity.path))) {
    throw new Error(`MCP process ownership unverified: ${named(selected)}`);
  }
  return selected;
}

async function remaining(expected: ProcessIdentity[], run: ToolRunner, deadline: number, now: () => number, tools: string, pin: string): Promise<ProcessIdentity[]> {
  const current = await snapshot(run, Math.max(1, deadline - now()));
  const changed = current.filter(actual => expected.some(known => known.pid === actual.pid && known.started === actual.started && !sameProcess(known, actual)));
  if (changed.length > 0) throw new Error(`MCP process identity changed: ${named(changed)}`);
  for (const identity of current.filter(actual => actual.path === pin && actual.uid === process.getuid?.())) {
    if (!expected.some(known => known.pid === identity.pid)) expected.push(identity);
  }
  const unchanged = current.filter(identity => !expected.some(known => known.pid === identity.pid && !sameProcess(known, identity)));
  for (const identity of expected.filter(known => unchanged.some(actual => sameProcess(known, actual)))) {
    for (const child of ownedTree(identity, unchanged, tools)) if (!expected.some(known => known.pid === child.pid)) expected.push(child);
  }
  return expected.filter(identity => current.some(actual => sameProcess(identity, actual)));
}

async function activeDaemonPid(namespace: string, invoke: (argumentsList: readonly string[], ceilingMs: number) => ReturnType<ToolRunner>): Promise<number | undefined> {
  const status = await invoke(["status"], STOP_LIMIT_MS);
  if (status.code !== 0) throw new Error(`cannot read mcp-mux status in ${namespace}`);
  if (status.stdout.trim() === "No active mcp-mux instances found.") return undefined;
  const value = JSON.parse(status.stdout) as { daemon?: unknown; pid?: unknown } | unknown[] | null;
  if (value === null || (Array.isArray(value) && value.length === 0)) return undefined;
  if (Array.isArray(value) || value.daemon !== true || !Number.isSafeInteger(value.pid) || Number(value.pid) < 1) throw new Error(`unverified mcp-mux status in ${namespace}`);
  return Number(value.pid);
}

async function stopNamespace(namespace: string, pin: string, home: string, run: ToolRunner, now: () => number, hasControl: boolean): Promise<"none" | "stopped" | "client"> {
  const invoke = (argumentsList: readonly string[], ceilingMs: number) => run({ program: "/usr/bin/env",
    arguments: ["-i", `HOME=${home}`, `TMPDIR=${namespace}`, `TMP=${namespace}`, `TEMP=${namespace}`, "PATH=/usr/bin:/bin", pin, ...argumentsList], ceilingMs });
  const daemonPid = hasControl ? await activeDaemonPid(namespace, invoke).catch(() => undefined) : undefined;
  const deadline = now() + STOP_LIMIT_MS;
  const all = await snapshot(run, STOP_LIMIT_MS);
  const roots = all.filter(identity => identity.path === pin && identity.uid === process.getuid?.());
  const daemon = all.find(identity => identity.pid === daemonPid) ?? roots[0];
  if (daemon === undefined) return "none";
  if (daemon.path !== pin || daemon.uid !== process.getuid?.()) throw new Error(`MCP process ownership unverified: ${named([daemon])}`);
  const tools = join(home, ".local/share/cairn/tools");
  const expected = [...new Map(roots.flatMap(root => ownedTree(root, all, tools)).map(identity => [identity.pid, identity])).values()];
  let live = expected;
  let stoppedClient = false;
  const observe = async (limit: number) => { live = await remaining(expected, run, limit, now, tools, pin); };
  const waitForExit = async (limit: number) => {
    do { await observe(limit); } while (live.length > 0 && now() < limit);
  };
  try {
    if (hasControl && (await invoke(["stop", "--force"], Math.max(1, deadline - now()))).code === 0) await waitForExit(deadline);
  } catch { /* The exact owned identities get one SIGTERM attempt below. */ }
  if (live.length > 0) {
    const fallbackDeadline = now() + STOP_LIMIT_MS;
    try {
      // Re-read each identity immediately before signalling; a reused PID belongs to someone else.
      for (const identity of expected) {
        await observe(fallbackDeadline);
        if (!live.some(actual => sameProcess(identity, actual))) continue;
        await run({ program: "/bin/kill", arguments: ["-TERM", String(identity.pid)], ceilingMs: Math.max(1, fallbackDeadline - now()) });
        if (identity.path === pin && identity.pid !== daemonPid) stoppedClient = true;
        await observe(fallbackDeadline);
      }
      await waitForExit(fallbackDeadline);
    } catch (cause) { throw new Error(`cannot confirm MCP process exit: ${named(live)}`, { cause }); }
  }
  if (live.length > 0) throw new Error(`cannot stop MCP processes: ${named(live)}`);
  return stoppedClient ? "client" : "stopped";
}

export async function stopUninstallMux(environment: Readonly<{ HOME?: string }>, platform: NodeJS.Platform, print: (line: string) => void,
  run: ToolRunner = createLoggedMacToolRunner(uninstallCommandContext()), now: () => number = Date.now): Promise<void> {
  if (platform !== "darwin") return;
  const home = environment.HOME;
  if (home === undefined) throw new Error("cannot check mcp-mux without HOME");
  const root = join(home, ".cm");
  if (await entryAt(root) === undefined) return;
  const pin = pinnedMuxPath({ environment, platform, architecture: "arm64" });
  let stopped = false;
  let stoppedClient = false;
  for (const name of await readdir(root)) {
    if (!MCP_NAMESPACE.test(name)) continue;
    const namespace = join(root, name);
    const metadata = await lstat(namespace);
    if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0 || await realpath(namespace) !== namespace) throw new Error(`mcp-mux namespace ownership unverified: ${namespace}`);
    const socket = await entryAt(join(namespace, "mcp-mux-muxd.ctl.sock"));
    const binary = await entryAt(pin);
    if (socket === undefined && binary === undefined) continue;
    if (binary !== undefined && (!binary.isFile() || binary.isSymbolicLink() || binary.uid !== process.getuid?.() || (binary.mode & 0o022) !== 0 || await realpath(pin) !== pin)) throw new Error(`mcp-mux executable ownership unverified: ${pin}`);
    const result = await stopNamespace(namespace, pin, home, run, now, socket !== undefined && binary !== undefined);
    stopped ||= result !== "none";
    stoppedClient ||= result === "client";
  }
  if (stopped) print(stoppedClient ? "Stopped Cairn MCP processes; agent sessions lose Cairn tools until restarted." : "Stopped the mcp-mux daemon and its servers.");
}
