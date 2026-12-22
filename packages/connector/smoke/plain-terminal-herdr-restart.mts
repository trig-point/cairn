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

const flag = process.argv.indexOf("--test-machine");
if (flag === -1 || process.argv[flag + 1] !== hostname()) {
  process.stderr.write("Refused: pass --test-machine with this test machine's hostname. This stops Herdr and ends every pane.\n");
  process.exit(2);
}
// Imported after the refusal, so a refused run touches nothing.
const { startHarness, waitFor } = await import("./plain-terminal-harness.mts");
type Row = Record<string, unknown>;

async function withHarness<Value>(run: (harness: Awaited<ReturnType<typeof startHarness>>) => Promise<Value>): Promise<Value> {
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
execFileSync("herdr", ["server", "stop"], { windowsHide: true, stdio: "inherit" });

const running = () => {
  try {
    return /status: running/u.test(execFileSync("herdr", ["status"], { windowsHide: true, encoding: "utf8" })) ? true : undefined;
  } catch { return undefined; }
};
// A Cairn member's service manager starts Herdr again; without one it is started here.
if (await waitFor(running) === undefined) spawn("herdr", ["server"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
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
