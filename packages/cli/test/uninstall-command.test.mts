import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { createLaunchdServiceManager, serviceCommandPolicy, tryTakeRunLock } from "@cairn/host-service";
import { signedInGithub } from "../src/uninstall-legacy-corpus.ts";
import { gitGlobalConfig } from "../src/uninstall-bootstrap.ts";
import { LOCAL_TOOL_HANG_CEILING_MS, withOutsideCommands, withOutsideCommandStep } from "../src/outside-command.ts";
import { createSetupCommandRunner } from "../src/setup-command-runner.ts";
import { SteppedClock } from "./support/setup-clock.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { setupProcessTree } from "./support/setup-process-tree.mts";
import { uninstallCommandContext, withUninstallCommandContext } from "../src/uninstall-command.ts";
import { runCloudflared } from "../src/uninstall-receipt.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-plan.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/snapshot-key-marker.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import { sandbox, scratchHome, uninstallContext, uninstall, windowsServices } from "./support/uninstall-fixture.mts";

void test("uninstall discovery reports elapsed time and stops progress on settlement, error and abort", async () => {
  for (const outcome of ["settled", "error", "abort", "redirected"] as const) await sandbox(async (fixture) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<readonly string[]>();
    const callbacks = new Set<() => void>();
    let elapsed = 0;
    let scheduled = 0;
    const progress: string[] = [];
    const abort = new AbortController();
    const original = uninstallContext(fixture);
    const pending = runUninstallCommand([], { ...original, signal: abort.signal,
      progress: { isTerminal: outcome !== "redirected", write: text => { progress.push(text); } },
      clock: { now: () => elapsed, schedule: callback => { scheduled++; callbacks.add(callback); return () => { callbacks.delete(callback); }; } },
      manager: { ...fixture.launchctl.manager, inspect: async target => { entered.resolve(); await release.promise; return fixture.launchctl.manager.inspect(target); } },
      ask: () => { assert.equal(callbacks.size, 0, "confirmation has no heartbeat"); return Promise.resolve(false); },
    });
    await entered.promise;
    if (outcome === "redirected") {
      assert.equal(scheduled, 0);
      assert.deepEqual(progress, ["cairn: Discovering uninstall artifacts\n"]);
    } else {
      assert.equal(callbacks.size, 1, "one phase timer covers discovery");
      elapsed = 3000;
      for (const callback of [...callbacks]) { callbacks.delete(callback); callback(); }
      assert.ok(progress.join("").includes("Discovering uninstall artifacts (3s)"));
    }
    if (outcome === "abort") { abort.abort(); assert.equal(callbacks.size, 0); }
    if (outcome === "error") release.reject(new Error("discovery failed"));
    else release.resolve([]);
    assert.equal(await pending, 1);
    assert.equal(callbacks.size, 0);
    if (outcome === "error") assert.ok(fixture.output.some(line => line.includes("discovery failed")));
    else assert.ok(fixture.output.includes("No changes made."));
    if (outcome === "redirected") {
      assert.equal(scheduled, 0);
      assert.ok(progress.includes("cairn: Discovering uninstall artifacts: done\n"));
      assert.ok(progress.includes("cairn: Previewing uninstall: done\n"));
    }
  });
});

void test("uninstall stops a hung launchctl at the shared ceiling and names the task", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" }, async (context) => sandbox(async (fixture) => {
  const clock = new SteppedClock(); let elapsed = 0;
  const tree = await setupProcessTree(context);
  const executable = join(fixture.root, "launchctl.mjs");
  await writeFile(executable, `#!${process.execPath}\n${tree.program}`, { mode: 0o700 });
  let probe: Promise<{ exitCode: number; stdout: string; stderr: string }> | undefined;
  const pending = withOutsideCommandStep({ signal: new AbortController().signal, milliseconds: LOCAL_TOOL_HANG_CEILING_MS * 2, clock, now: () => elapsed }, () =>
    uninstall(fixture, { manager: createLaunchdServiceManager({ platform: "darwin", userId: 501, agentsDirectory: fixture.agents, runTool: (_program, argumentsList) =>
      argumentsList[1]?.endsWith("/cairn.connector") === true
        ? probe ??= createSetupCommandRunner(uninstallCommandContext())(executable, argumentsList)
        : Promise.resolve({ exitCode: 113, stdout: "", stderr: "Could not find service" }) }) }));
  await tree.connected; elapsed = LOCAL_TOOL_HANG_CEILING_MS; clock.advance(elapsed);
  await tree.waitForStopped(); clock.step();
  assert.equal(await pending, 1);
  tree.assertStopped();
  assert.match(fixture.output.join("\n"), /launchctl.*300000 ms after 300000 ms.*cairn\.connector/u);
  const log = fixture.output.find((line) => line.startsWith("Log: "))?.slice(5); assert.ok(log);
  try {
    const row = JSON.parse((await readFile(log, "utf8")).trim()) as { tool: string; arguments: string[]; limit: { kind: string; milliseconds: number }; elapsedMs: number };
    assert.deepEqual([row.tool, row.arguments, row.limit, row.elapsedMs], ["launchctl.mjs", ["print", "gui/501/cairn.connector"], { kind: "local", milliseconds: LOCAL_TOOL_HANG_CEILING_MS }, elapsed]);
  } finally { await rm(log, { force: true }); }
}));

void test("uninstall ends with its command log path or a reason no log was written", async () => {
  for (const withLog of [true, false]) await sandbox(async (fixture) => {
    let scoped = false;
    const overrides = withLog ? { git: gitGlobalConfig(fixture.context.environment) }
      : { manager: { ...fixture.launchctl.manager, inspect: () => { scoped = serviceCommandPolicy()?.environment === fixture.context.environment; return Promise.reject(new Error("Inspection refused")); } } };
    assert.equal(await uninstall(fixture, overrides), withLog ? 0 : 1);
    const line = fixture.output.at(-1)!;
    if (!withLog) { assert.equal(scoped, true); assert.equal(line, "Command log: none (no commands ran)"); return; }
    assert.ok(line.startsWith("Command log: "), line);
    const log = line.slice("Command log: ".length);
    try { assert.ok(isAbsolute(log)); assert.ok((await readFile(log, "utf8")).length > 0); }
    finally { await rm(log, { force: true }); }
  });
});

void test("uninstall retries transient network results and refuses permanent results", { skip: process.platform === "win32" }, async () => scratchHome(async ({ root, environment }) => {
  for (const [caller, transient, activeStep] of [["gh", true, false], ["gh", false, false], ["cloudflared", true, false], ["cloudflared", false, false], ["gh", true, true]] as const) {
    const counter = join(root, `${caller}-${String(transient)}-${String(activeStep)}`); const log = `${counter}.jsonl`; const waits: number[] = [];
    const executable = join(root, caller);
    await writeFile(executable, `#!${process.execPath}\nconst fs=require('node:fs');const file=${JSON.stringify(counter)};const attempt=fs.existsSync(file)?2:1;fs.writeFileSync(file,String(attempt));if(attempt===1){process.stderr.write(${JSON.stringify(transient ? "connection reset" : "permission denied")});process.exitCode=1;}else console.log('deleted');`, { mode: 0o700 });
    const scope = { platform: process.platform, environment: { ...environment, PATH: root }, downloadDelay: (milliseconds: number) => { waits.push(milliseconds); return Promise.resolve(); } };
    const run = () => withUninstallCommandContext(scope, async () => caller === "gh"
      ? await signedInGithub(scope.environment)(["api", "test"]) : await runCloudflared(executable, ["tunnel", "delete", "--force", "test-id"]));
    const result = await withOutsideCommands(scope, () => activeStep
      ? withOutsideCommandStep({ signal: new AbortController().signal, milliseconds: LOCAL_TOOL_HANG_CEILING_MS, clock: new SteppedClock(), now: Date.now }, run)
      : run(), { path: log, recordReceipt: false });
    assert.deepEqual([result.exitCode, await readFile(counter, "utf8"), waits], transient ? [0, "2", [5000]] : [1, "1", []], caller);
    const rows = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { exitCode: number; limit: { kind: string; milliseconds: number } });
    assert.deepEqual(rows.map((row) => [row.exitCode, row.limit.kind]), transient ? [[1, "step"], [0, "step"]] : [[1, "step"]]);
    if (activeStep) assert.deepEqual(rows.map((row) => row.limit.milliseconds), [LOCAL_TOOL_HANG_CEILING_MS, LOCAL_TOOL_HANG_CEILING_MS]);
  }
}));

void test("CAI-3923 win32: a busy install lock refuses before any owned service stops", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const busy = await tryTakeRunLock(fixture.paths.lockPath); assert.equal(busy.kind, "held");
  try {
    assert.equal(await runUninstallCommand(["--yes"], windows.context), 1);
    assert.equal(windows.running.size, 3); assert.equal(windows.disabled.size, 0);
    assert.match(fixture.output.filter(line => !line.startsWith("Command log: ")).at(-1)!, /cannot take install lock: busy/u);
  } finally { busy.lock.release(); }
}));

await finishTests();
