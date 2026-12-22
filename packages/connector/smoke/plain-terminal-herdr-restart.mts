#!/usr/bin/env node
/**
 * STOPS THIS MACHINE'S HERDR SERVER, which ends every pane on it. Run it only on a test machine
 * that holds no live work. It reports what a restart does to a plain terminal's label, pane ID and
 * terminal_id, then closes the workspace it made.
 *
 *   node packages/connector/smoke/plain-terminal-herdr-restart.mts --test-machine <this hostname>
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
export async function restartRun(argv: readonly string[], host: string,
  load: () => Promise<Harnesses> = () => import("./plain-terminal-harness.mts")): Promise<number> {
  const flag = argv.indexOf("--test-machine");
  if (flag === -1 || argv[flag + 1] !== host) {
    process.stderr.write("Refused: pass --test-machine with this test machine's hostname. This stops Herdr and ends every pane.\n");
    return 2;
  }
  const { startHarness, waitFor } = await load();
  // The stop must reach the Herdr the harness reads, never one a surrounding pane names in its environment.
  const config = await loadConfig();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32") {
    delete env.HERDR_SESSION;
    delete env.HERDR_CLIENT_SOCKET_PATH;
    env.HERDR_SOCKET_PATH = decodeUnixSocketPath(config.daemon.stateFeedUrl);
  }
  process.stdout.write(`INFO stopping the Herdr at ${env.HERDR_SOCKET_PATH ?? "its default socket"}\n`);

  async function withHarness<Value>(run: (harness: Harness) => Promise<Value>): Promise<Value> {
    const harness = await startHarness();
    try { return await run(harness); } finally { await harness.stop(); }
  }

  const id = randomUUID();
  const pane = await withHarness(async (harness) => {
    const reply = await harness.action("terminal.open", { id, workingDirectory: homedir() });
    if (reply.result === undefined) throw new Error(`terminal.open: ${JSON.stringify(reply.reason)}`);
    return reply.result as { workspaceId: string; paneId: string; terminalId: string };
  });
  process.stdout.write(`INFO before restart: pane ${pane.paneId} terminal ${pane.terminalId}\n`);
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
    const listed = await harness.action("terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] });
    const terminals = (listed.result?.terminals ?? []) as Row[];
    const restored = terminals.find((terminal) => terminal.id === id);
    process.stdout.write(`INFO label after restart: ${restored === undefined ? "gone" : "kept"}\n`);
    process.stdout.write(`INFO pane ID after restart: ${restored === undefined ? "none" : restored.paneId === pane.paneId ? "same" : `new ${String(restored.paneId)}`}\n`);
    process.stdout.write(`INFO terminal_id after restart: ${restored === undefined ? "none" : restored.terminalId === pane.terminalId ? "same" : "new"}\n`);
    process.stdout.write(`INFO the recorded pane reads: ${JSON.stringify(listed.result?.panes ?? listed.reason)}\n`);
    if (restored !== undefined) {
      await harness.daemonClient.request(harness.nodeId, "workspace.close", { workspace_id: restored.workspaceId }, "ok");
    }
  });
  return 0;
}

if (import.meta.main) process.exitCode = await restartRun(process.argv, hostname());
