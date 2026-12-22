#!/usr/bin/env node
/**
 * STOPS THIS MACHINE'S HERDR SERVER, which ends every pane on it. Run it only on a test machine
 * that holds no live work. It reports what a restart does to a plain terminal's label, pane ID and
 * terminal_id, then closes the workspace it made.
 *
 *   node packages/connector/smoke/plain-terminal-herdr-restart.mts --test-machine <this hostname> [--server-pid <pid>]
 *
 * macOS and Linux only. --server-pid stops nothing unless that process alone holds the socket to be stopped.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { loadConfig } from "@cairn/contract/config";
import { decodeUnixSocketPath } from "@cairn/herdr-client";

type Harnesses = typeof import("./plain-terminal-harness.mts");
type Harness = Awaited<ReturnType<Harnesses["startHarness"]>>;
type Row = Record<string, unknown>;

/** Returns the exit code. A refused run loads no harness, so it touches nothing. */
export async function restartRun(argv: readonly string[], host: string, platform: NodeJS.Platform = process.platform,
  load: () => Promise<Harnesses> = () => import("./plain-terminal-harness.mts")): Promise<number> {
  const flag = argv.indexOf("--test-machine");
  const unknown = argv.some((arg, index) => index % 2 === 0 && arg !== "--test-machine" && arg !== "--server-pid");
  if (platform === "win32" || unknown || flag === -1 || argv[flag + 1] !== host) {
    process.stderr.write(platform === "win32" ? "Refused: this run is for macOS and Linux only.\n"
      : "Refused: pass only --test-machine <this hostname> and --server-pid <pid>. This stops Herdr and ends every pane.\n");
    return 2;
  }
  const { startHarness, waitFor } = await load();
  // The stop must reach the Herdr the harness reads, never one a surrounding pane names in its environment.
  const config = await loadConfig();
  const socket = decodeUnixSocketPath(config.daemon.stateFeedUrl);
  const env: NodeJS.ProcessEnv = { ...process.env, HERDR_SOCKET_PATH: socket };
  delete env.HERDR_SESSION;
  delete env.HERDR_CLIENT_SOCKET_PATH;
  const holders = execFileSync("lsof", ["-t", socket], { windowsHide: true, encoding: "utf8" }).trim().split("\n").join(",");
  process.stdout.write(`INFO stopping the Herdr at ${socket}, held by process ${holders}\n`);
  const expected = argv.indexOf("--server-pid");
  if (expected !== -1 && argv[expected + 1] !== holders) {
    process.stderr.write("Refused: another process holds that socket.\n");
    return 2;
  }

  async function withHarness<Value>(run: (harness: Harness) => Promise<Value>): Promise<Value> {
    const harness = await startHarness();
    try { return await run(harness); } finally { await harness.stop(); }
  }

  type Pane = { workspaceId: string; paneId: string; terminalId: string };
  const openTerminal = async (harness: Harness, id: string): Promise<Pane> => {
    const reply = await harness.action("terminal.open", { id, workingDirectory: homedir() });
    if (reply.result === undefined) throw new Error(`terminal.open: ${JSON.stringify(reply.reason)}`);
    return reply.result as Pane;
  };
  const id = randomUUID();
  const renamed = `cairn-smoke-renamed-${id}`;
  const before = await withHarness(async (harness) => {
    const plain = await openTerminal(harness, id);
    const other = await openTerminal(harness, randomUUID());
    execFileSync("herdr", ["workspace", "rename", other.workspaceId, renamed], { env, windowsHide: true });
    return [{ name: "plain", label: `cairn-terminal-${id}`, pane: plain }, { name: "renamed", label: renamed, pane: other }];
  });
  for (const { name, pane } of before) process.stdout.write(`INFO before restart, ${name}: pane ${pane.paneId} terminal ${pane.terminalId}\n`);
  execFileSync("herdr", ["server", "stop"], { env, windowsHide: true, stdio: "inherit" });

  const running = () => {
    try {
      return /status: running/u.test(execFileSync("herdr", ["status"], { env, windowsHide: true, encoding: "utf8" })) ? true : undefined;
    } catch { return undefined; }
  };
  // A Cairn member's service manager starts Herdr again; without one it is started here.
  if (await waitFor(running) === undefined) spawn("herdr", ["server"], { env, detached: true, stdio: "ignore", windowsHide: true }).unref();
  if (await waitFor(running) === undefined) throw new Error("Herdr did not come back");

  await withHarness(async (harness) => {
    const list = async (method: "workspace.list" | "pane.list", type: string, key: string) =>
      (await harness.daemonClient.request(harness.nodeId, method, {}, type))[key] as Row[];
    const listed = await harness.action("terminal.list", { panes: before.map(({ pane }) => ({ paneId: pane.paneId, terminalId: pane.terminalId })) });
    process.stdout.write(`INFO the recorded panes read: ${JSON.stringify(listed.result?.panes ?? listed.reason)}\n`);
    for (const { name, label, pane } of before) {
      const workspace = (await list("workspace.list", "workspace_list", "workspaces")).find((row) => row.label === label);
      const restored = (await list("pane.list", "pane_list", "panes")).find((row) => row.workspace_id === workspace?.workspace_id);
      const shell = restored === undefined ? undefined : await waitFor(async () => {
        const { process_info } = await harness.daemonClient.request(harness.nodeId, "pane.process_info", { pane_id: restored.pane_id }, "pane_process_info");
        const names = ((process_info as { foreground_processes?: Row[] } | undefined)?.foreground_processes ?? []).map((row) => String(row.name));
        return names.length === 0 ? undefined : names.join(",");
      });
      const same = (now: unknown, then: string) => now === undefined ? "none" : now === then ? "same" : `new ${typeof now === "string" ? now : JSON.stringify(now)}`;
      process.stdout.write(`INFO after restart, ${name}: label ${workspace === undefined ? "gone" : "kept"}, pane ID ${same(restored?.pane_id, pane.paneId)}, `
        + `terminal_id ${same(restored?.terminal_id, pane.terminalId)}, foreground ${shell ?? "none"}\n`);
      if (workspace !== undefined) await harness.daemonClient.request(harness.nodeId, "workspace.close", { workspace_id: workspace.workspace_id }, "ok");
    }
  });
  return 0;
}

if (import.meta.main) process.exitCode = await restartRun(process.argv.slice(2), hostname());
