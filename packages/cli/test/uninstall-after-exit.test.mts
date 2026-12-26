import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { existsSync, watch } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { afterExitScript, startAfterExit } from "../src/uninstall-after-exit.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { removeAfterExitScratch, waitForAfterExitHelpers } from "./support/uninstall-after-exit-windows.mts";
import { NO_LAUNCHD_JOBS } from "./support/fake-launchd.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { receiptPath, recordReceipt } from "@cairn/contract/install-receipt";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { absentCorpusSyncServiceManager } from "./support/corpus-sync-service-manager.mts";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { finishTests, test as sharedTest } from "./support/shared-test-powershell.mts";
import { domain, request, type Fixture, sandbox, scratchHome, put, windowsServices, plantInventory } from "./support/uninstall-fixture.mts";

const root = "D:\\data 100%\\Cairn";
const removal = { tools: win32.join(root, "tools"), bin: win32.join(root, "bin"), root, launchers: [win32.join(root, "bin", "cairn.cmd"), win32.join(root, "bin", "cairn.mjs")] };

/** Every double-quoted operand in the script, so a test can see each path it acts on. */
function quoted(script: string): string[] {
  return [...script.matchAll(/"([^"]*)"/gu)].map((match) => match[1]!);
}

void test("CAI-3187: the after-exit script acts on the two bootstrap folders, the owned launchers and the empty Cairn root, and nothing else", () => {
  const script = afterExitScript(removal, [{ pid: 4321, image: "node.exe" }]);
  const doubled = (path: string) => path.replaceAll("%", "%%");
  const allowed = new Set([...[removal.tools, `${removal.tools}\\`, removal.bin, removal.root, ...removal.launchers].map(doubled), "%~f0"]);
  const cleanup = script.split("\r\n").filter(line => /\b(?:del|rmdir)\b/iu.test(line)).join("\r\n");
  assert.deepEqual(quoted(cleanup).filter((operand) => !allowed.has(operand)), [], script);
  assert.deepEqual(script.split("\r\n").filter((line) => /rmdir \/s/iu.test(line)), [`if exist "${doubled(removal.tools)}\\" rmdir /s /q "${doubled(removal.tools)}" 2>nul`]);
  assert.ok(script.includes(`rmdir "${doubled(removal.bin)}" 2>nul`) && script.includes(`rmdir "${doubled(removal.root)}" 2>nul`), script);
  assert.equal(quoted(script).some((operand) => operand.replaceAll("%%", "").replace(/%(?:~f0|[12])/gu, "").includes("%")), false, "every literal % is doubled");
});

void test("after-exit teardown retries a busy scratch folder", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const scratch = await mkdtemp(join(process.env.CAIRN_TEST_SCRATCH_ROOT ?? tmpdir(), "after-exit-busy-"));
  const remove = () => rm(scratch, { recursive: true, force: true });
  context.after(remove);
  let attempts = 0;
  await removeAfterExitScratch(async () => {
    if (++attempts === 1) throw Object.assign(new Error("scratch folder is busy"), { code: "EBUSY" });
    await remove();
  }, context.signal);
  assert.equal(existsSync(scratch), false);
});

void test("CAI-4474: the after-exit wait counts a PID another principal now owns as gone and waits while a helper lives", {
  skip: process.platform !== "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const temporary = await mkdtemp(join(process.env.CAIRN_TEST_SCRATCH_ROOT ?? tmpdir(), "after-exit-wait-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  // PID 4 is the System process, which this user cannot open: where a recycled helper PID can land.
  // This live test process stands in for a helper until the third read, when the helper is logged as gone.
  let reads = 0;
  const readPids = () => Promise.resolve(new Set(++reads < 3 ? [4, process.pid] : [4]));
  assert.deepEqual(await waitForAfterExitHelpers(temporary, readPids, context.signal), new Set([4]));
  assert.equal(reads, 3, "the wait returned while a helper was still alive");
});

void test("CAI-3547: cleanup waits for verified exits and survives its parent, also when cmd skips the current folder", {
  skip: process.platform !== "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async (context) => {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS)]);
  const scratch = await mkdtemp(join(process.env.CAIRN_TEST_SCRATCH_ROOT ?? tmpdir(), "after-exit-"));
  const temporary = join(scratch, "temp %OS% é");
  await mkdir(temporary);
  const ownedRoot = join(scratch, "owned 100%", "Cairn");
  const owned = { tools: join(ownedRoot, "tools"), bin: join(ownedRoot, "bin"), root: ownedRoot,
    launchers: [join(ownedRoot, "bin", "cairn.cmd"), join(ownedRoot, "bin", "cairn.mjs")] };
  const executable = join(owned.tools, "node.exe");
  const sentinel = join(scratch, "keep.txt");
  const probeLog = join(scratch, "probes.jsonl");
  await writeFile(sentinel, "unrelated");
  const watcher = watch(scratch, { recursive: true });
  const changes = on(watcher, "change", { signal });
  const children: { closeEvents: Promise<unknown[]>[]; releaseTarget?: () => void } = { closeEvents: [] };
  const prepare = async (binary: boolean) => {
    await mkdir(owned.tools, { recursive: true }); await mkdir(owned.bin, { recursive: true });
    await writeFile(join(owned.tools, "keep.txt"), "bootstrap");
    for (const launcher of owned.launchers) await writeFile(launcher, "owned launcher");
    if (binary) await copyFile(process.execPath, executable);
  };
  const retained = async (reason: string) => {
    assert.equal(existsSync(owned.tools), true, reason);
    assert.equal(await readFile(join(owned.tools, "keep.txt"), "utf8"), "bootstrap", reason);
    for (const launcher of owned.launchers) assert.equal(await readFile(launcher, "utf8"), "owned launcher", reason);
    assert.equal(await readFile(sentinel, "utf8"), "unrelated");
  };
  const observe = async (condition: () => Promise<boolean> | boolean) => {
    while (!await condition()) { assert.equal((await changes.next()).done, false, "fixture watcher ended"); }
  };
  const preload = `import {appendFileSync} from 'node:fs';const originalKill=process.kill;
process.kill=(pid,signal)=>{if(signal!==0)return originalKill(pid,signal);let result;let failure;
try{if(process.env.CAIRN_PROBE_ERROR)throw Object.assign(new Error('owned query failure'),{code:process.env.CAIRN_PROBE_ERROR});result=originalKill(pid,signal);}catch(error){failure=error;}
appendFileSync(process.env.CAIRN_PROBE_LOG,JSON.stringify({pid,workerPid:process.pid,parentPid:process.ppid,result,error:failure?.code})+'\\n');
if(failure)throw failure;return result;};`;
  const environment = { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary, NoDefaultCurrentDirectoryInExePath: "1",
    CAIRN_PROBE_LOG: probeLog, NODE_OPTIONS: `--import=data:text/javascript;base64,${Buffer.from(preload).toString("base64")}` };
  type Probe = { pid: number; workerPid: number; parentPid: number; result?: boolean; error?: string };
  const records = async (): Promise<Probe[]> => {
    if (!existsSync(probeLog)) return [];
    return (await readFile(probeLog, "utf8")).split("\n").slice(0, -1).map(line => JSON.parse(line) as Probe);
  };
  context.after(async () => {
    children.releaseTarget?.(); watcher.close(); await changes.return?.();
    await Promise.all(children.closeEvents);
    const readPids = async () => new Set((await records()).flatMap(row => [row.workerPid, row.parentPid]));
    const ownedPids = await waitForAfterExitHelpers(temporary, readPids, signal);
    await removeAfterExitScratch(() => rm(scratch, { recursive: true, force: true }), signal);
    context.diagnostic(JSON.stringify({ ownedPids: [...ownedPids], orphanedHelpers: 0 }));
  });
  const refused = async (mode: string, protects: string) => {
    const keys = ["TMPDIR", "TEMP", "TMP", "NoDefaultCurrentDirectoryInExePath", "CAIRN_PROBE_LOG", "NODE_OPTIONS", "CAIRN_PROBE_ERROR"] as const;
    const saved = keys.map(key => [key, process.env[key]] as const);
    Object.assign(process.env, { TMPDIR: temporary, TEMP: temporary, TMP: temporary, NoDefaultCurrentDirectoryInExePath: "1",
      CAIRN_PROBE_LOG: probeLog, NODE_OPTIONS: environment.NODE_OPTIONS, CAIRN_PROBE_ERROR: mode });
    try { await startAfterExit(process.env)(afterExitScript(owned, [{ pid: process.pid, image: "node.exe" }])); }
    finally { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
    await observe(async () => (await records()).some(row => row.pid === process.pid && row.error === mode));
    await observe(async () => !(await readdir(temporary)).some(name => name.endsWith(".cmd")));
    await retained(protects);
  };
  await prepare(true);
  const alive = spawn(executable, ["--input-type=module", "--eval", "process.once('message',()=>process.disconnect());process.send({pid:process.pid});"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  });
  let released = false;
  const release = () => { if (alive.connected && !released) { released = true; alive.send("exit"); } };
  children.releaseTarget = release;
  const aliveClosed = once(alive, "close"); children.closeEvents.push(aliveClosed);
  await once(alive, "message");
  const moduleUrl = new URL("../dist/uninstall-after-exit.js", import.meta.url).href;
  const parentCode = `import {afterExitScript,startAfterExit} from ${JSON.stringify(moduleUrl)};
await startAfterExit(process.env)(afterExitScript(${JSON.stringify(owned)},[{pid:process.pid,image:'node.exe'},{pid:${String(alive.pid)},image:'node.exe'}]));`;
  const parent = spawn(executable, ["--input-type=module", "--eval", parentCode], {
    env: environment, stdio: "ignore", windowsHide: true,
  });
  const parentClosed = once(parent, "close"); children.closeEvents.push(parentClosed);
  assert.deepEqual(await parentClosed, [0, null], "parent exit is observed independently of helper spawn");
  await observe(async () => (await records()).some(row => row.pid === alive.pid && row.result === true));
  assert.equal(process.kill(alive.pid!, 0), true, "the second target is still alive");
  await retained("an alive launcher target must retain every cleanup target");
  const scripts = (await readdir(temporary)).filter(name => name.endsWith(".cmd"));
  assert.equal(scripts.length, 1, "the real helper script still exists while the target is alive");
  release(); assert.deepEqual(await aliveClosed, [0, null]);
  await observe(() => !existsSync(owned.root) && !existsSync(join(temporary, scripts[0]!)));
  assert.equal(await readFile(sentinel, "utf8"), "unrelated");
  await prepare(false);
  for (const [mode, protects] of [["EPERM", "an existing process cannot be opened"], ["EIO", "the process query fails"]] as const) {
    await refused(mode, protects);
  }
  context.diagnostic(JSON.stringify({ parentExited: parent.pid, aliveTargetExited: alive.pid, targetsRemovedAfterExit: true, retainedWhileAlive: true, failedQueriesRetainedTargets: true, sentinelRetained: true }));
});

void sharedTest("CAI-3838 win32: without an install record, a run from the bundled Node leaves tools and bin to the after-exit removal", async () => scratchHome(async ({ environment: base, home }) => {
  const environment = { ...base, LOCALAPPDATA: join(home, "AppData", "Local") };
  const root = dirname(receiptPath(environment, "win32")!);
  const [tools, bin] = [join(root, "tools"), join(root, "bin")];
  const node = join(tools, "node-v22.23.4", "node.exe");
  await put(node, "bundled node");
  await put(join(bin, "cairn.cmd"), "launcher");
  for (const path of [tools, bin]) await recordReceipt(environment, "win32", "bootstrap", { kind: "folder", path }, "created");
  const output: string[] = [];
  const scripts: string[] = [];
  assert.equal(await runUninstallCommand(["--yes"], { environment, platform: "win32", manager: absentCorpusSyncServiceManager, discoverLaunchdLabels: NO_LAUNCHD_JOBS,
    discoverWindowsTasks: (namePrefix) => Promise.resolve({ outcome: "no-matching-tasks", namePrefix, message: "none" }), docker: ABSENT_DOCKER, print: (line) => output.push(line),
    runningProgram: node, runningProcess: { pid: 4321, parent: 99 }, removeAfterExit: (script) => { scripts.push(script); return Promise.resolve(); } }), 0, output.join("\n"));
  for (const path of [node, join(bin, "cairn.cmd")]) assert.ok(await readFile(path, "utf8"), path);
  assert.equal(scripts.length, 1, output.join("\n"));
  assert.ok(output.includes(`Removing ${tools} and ${bin} after this uninstall exits.`), output.join("\n"));
}));

/** A Windows uninstall run from the bootstrap's own Node, with the after-exit start replaced by `start`. */
async function fromBootstrapNode(fixture: Fixture, start: (script: string) => Promise<void>) {
  const local = join(fixture.root, "local");
  const windows = await windowsServices(fixture);
  await plantInventory(fixture, "win32", local);
  // Test contract corrected because: CAI-3202 stops the run when an unreadable corpus record sits beside the authoring checkout.
  await writeFile(fixture.paths.corpusBootstrapPath, JSON.stringify({ nodeId: request.nodeId, root: fixture.paths.authoringRoot }));
  const node = join(local, "Cairn", "tools", "node-v22.23.4", "node.exe");
  const tools = join(local, "Cairn", "tools");
  const bin = join(local, "Cairn", "bin");
  const launcher = join(bin, "cairn.cmd");
  const context: UninstallContext = { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: local, CAIRN_LAUNCHER: launcher }, runningProgram: node,
    removeAfterExit: start, runningProcess: { pid: 4321, parent: 99 } };
  return { windows, local, node, tools, bin, launcher, context };
}

// Test contract corrected because: CAI-3187 removes the two folders once the uninstall exits instead of leaving them for the person.
void sharedTest("CAI-3187 win32: uninstall run through the launcher removes the tools and launcher folders after it exits", async () => sandbox(async (fixture) => {
  const scripts: string[] = [];
  const callbacks = new Set<() => void>();
  const progress: string[] = [];
  const run = await fromBootstrapNode(fixture, (script) => { assert.equal(callbacks.size, 0, "after-exit start has no foreground timer"); scripts.push(script); return Promise.resolve(); });
  assert.equal(await runUninstallCommand(["--yes"], { ...run.context,
    progress: { isTerminal: true, write: text => { progress.push(text); } },
    clock: { now: () => 0, schedule: callback => { callbacks.add(callback); return () => { callbacks.delete(callback); }; } },
  }), 0, fixture.output.join("\n"));
  assert.equal(callbacks.size, 0);
  assert.equal(progress.some(text => /after.exit/iu.test(text)), false);
  assert.ok(await readFile(run.node) && await readFile(run.launcher), "both stay until the uninstall exits");
  assert.equal(scripts.length, 1);
  assert.match(scripts[0]!, /call :wait 4321 node\.exe [^\r]*\r\ncall :wait 99 cmd\.exe /u);
  const output = fixture.output.join("\n");
  assert.ok(fixture.output.includes(`Removing ${run.tools} and ${run.bin} after this uninstall exits.`), output);
  assert.equal(/remove it after it exits|Nothing to remove/u.test(output), false, output);
  const completion = fixture.output.filter(line => !line.startsWith("Command log: ") && !line.startsWith("Delete this yourself: Cloudflare ")).at(-1);
  assert.equal(completion, "Cairn uninstall completed.", output);
}));

void sharedTest("CAI-3187 win32: when the after-exit removal cannot start, both folders are named with their command and the run is incomplete", async () => sandbox(async (fixture) => {
  const run = await fromBootstrapNode(fixture, () => Promise.reject(new Error("cmd.exe missing")));
  const line = `Delete this yourself: Cloudflare DNS record browser.${domain}, in the zone's DNS > Records.`;
  const beforeRemove: number[] = [];
  run.windows.control.beforeRemove = () => { beforeRemove.push(fixture.output.filter(notice => notice === line).length); };
  assert.equal(await runUninstallCommand(["--yes"], run.context), 1, fixture.output.join("\n"));
  const output = fixture.output.join("\n");
  for (const path of [run.tools, run.bin]) assert.ok(fixture.output.some((line) => line.startsWith(`Kept ${path}: `) && line.includes("Remove-Item -LiteralPath")), output);
  await assert.rejects(readFile(fixture.paths.configPath), { code: "ENOENT" });
  assert.ok(beforeRemove.length > 0, output);
  assert.ok(beforeRemove.every(count => count === 1), output);
  const failureAt = fixture.output.findIndex(notice => notice.includes("cmd.exe missing"));
  assert.equal(fixture.output.filter(notice => notice === line).length, 2, output);
  assert.ok(failureAt >= 0 && fixture.output.lastIndexOf(line) > failureAt, output);
  assert.match(output, /cmd\.exe missing/u);
  assert.equal(output.includes("Cairn uninstall completed."), false, output);
}));

void sharedTest("CAI-3187 win32: a run that stops on a problem never starts the after-exit removal", async () => sandbox(async (fixture) => {
  let started = 0;
  const run = await fromBootstrapNode(fixture, () => { started += 1; return Promise.resolve(); });
  run.windows.control.failedRemoval = "cairn.sidecar";
  assert.equal(await runUninstallCommand(["--yes"], run.context), 1, fixture.output.join("\n"));
  assert.equal(started, 0);
  assert.ok(await readFile(run.node));
}));

await finishTests();
