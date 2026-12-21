import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import type { prepareWindowsToolJob as prepare } from "../src/setup-tool-windows-job.ts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";

void test("packaged Windows job launcher native proof", { skip: process.platform !== "win32", timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-job-package-"));
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const packagesDirectory = fileURLToPath(new URL("../../", import.meta.url));
  const cli = join(directory, "packages", "cli", "dist");
  const host = join(directory, "node_modules", "@cairn", "host-service");
  await mkdir(cli, { recursive: true });
  await mkdir(host, { recursive: true });
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  await cp(join(packagesDirectory, "cli", "dist", "setup-tool-windows-job.js"), join(cli, "setup-tool-windows-job.js"));
  await cp(join(packagesDirectory, "host-service", "package.json"), join(host, "package.json"));
  await cp(join(packagesDirectory, "host-service", "dist"), join(host, "dist"), { recursive: true });
  for (const name of ["contract", "agent-environment"]) await linkDirectory(join(packagesDirectory, name), join(directory, "node_modules", "@cairn", name));
  const packaged = await import(pathToFileURL(join(cli, "setup-tool-windows-job.js")).href) as { prepareWindowsToolJob: typeof prepare };
  const assetModule = await import(pathToFileURL(join(host, "dist", "windows-atomic-asset.js")).href) as Pick<typeof import("@cairn/host-service"), "windowsAtomicAsset">;
  const asset = await assetModule.windowsAtomicAsset();
  assert.ok(fileURLToPath(asset.url).startsWith(host));
  const helper = fileURLToPath(new URL("./support/setup-windows-job-helper.mts", import.meta.url));
  const environment: NodeJS.ProcessEnv = windowsChildVariables(process.env);
  for (const name of ["WINDIR", "COMSPEC", "PATHEXT", "PATH", "TEMP", "TMP", "USERPROFILE", "ProgramData"]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  const canonical = (values: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(values)
    .map(([name, value]): [string, string | undefined] => [name.toUpperCase(), value]).sort());
  const clean = { cancelled: false, timedOut: false, forced: false };
  let sequence = 0;
  async function launch(mode = "plain", extra: string[] = [], env = environment) {
    const counter = join(directory, `launch-${sequence++}.txt`);
    const job = await packaged.prepareWindowsToolJob(process.execPath, [helper, mode, counter, ...extra], env, directory);
    return { job, counter };
  }
  async function run(prepared: Awaited<ReturnType<typeof launch>>, mutate?: () => Promise<void>, tree = false) {
    const { job, counter } = prepared;
    const child = job.start();
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.once("close", (code, signal) => resolve([code, signal]));
      child.once("error", reject);
    });
    const lines: Record<string, unknown>[] = [];
    let stdout = ""; let stderr = ""; let inputError: Error | undefined;
    const ready = Promise.withResolvers<void>();
    if (mutate !== undefined) child.once("close", () => ready.reject(new Error("Wrapper closed before the helper was ready")));
    child.stdin.on("error", (error) => { inputError = error; });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes('"event":"ready"')) ready.resolve();
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const abort = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
    context.signal.addEventListener("abort", abort, { once: true });
    context.diagnostic(`wrapper PID ${String(child.pid)} receipts ${job.directory}`);
    try {
      if (mutate !== undefined) { await ready.promise; await mutate(); }
      child.stdin.end("abc");
      const [code] = await closed;
      if (code === 0) assert.equal(inputError, undefined);
      for (const line of stdout.trim().split("\n").filter(Boolean)) lines.push(JSON.parse(line) as Record<string, unknown>);
      const settlement = await job.settle(clean);
      context.diagnostic(JSON.stringify({ wrapper: child.pid, code, cleanupConfirmed: settlement.cleanupConfirmed,
        identities: lines.map(({ pid, descendant, cleanup }) => ({ pid, descendant, cleanup })) }));
      if (tree) for (const entry of lines) for (const name of ["pid", "descendant", "cleanup"]) {
        const pid = entry[name];
        if (typeof pid === "number") assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
      return { code, lines, stderr, settlement, counter, job };
    } finally {
      context.signal.removeEventListener("abort", abort);
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await closed; }
      try { await job.settle(clean); } catch { /* Keep cleanup available after an assertion fails following settlement. */ }
      await job.dispose();
    }
  }
  try {
    await context.test("condition 2: on Windows the wrapper is spawned with detached false, windowsHide true and stdin, stdout and stderr piped; POSIX keeps detached true", async () => {
      const prepared = await launch("tree");
      assert.deepEqual({ detached: prepared.job.invocation.options.detached, windowsHide: prepared.job.invocation.options.windowsHide,
        stdio: prepared.job.invocation.options.stdio }, { detached: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const completed = await run(prepared, undefined, true);
      assert.equal(completed.code, 0); assert.equal(completed.settlement.cleanupConfirmed, true);
      assert.match(completed.stderr, /helper-stderr-line/u);
      assert.equal(completed.lines[1]?.bytes, 3);
      assert.equal(typeof completed.lines[0]?.descendant, "number");
      assert.equal(typeof completed.lines[1]?.cleanup, "number");
    });
    await context.test("condition 7: keep -ExecutionPolicy Bypass and compare-and-restore PSExecutionPolicyPreference and PSModulePath before Create; native environment equality and quoting", async () => {
      const values = ["", "spaces here", 'quote"here', "tail\\", "path space\\", "\t", "雪", "-e", "--flag=value", "%", "^&|<>"];
      for (const env of [environment, { ...environment, PSExecutionPolicyPreference: "Restricted",
        PSModulePath: win32.join(environment.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "Modules") }]) {
        const prepared = await launch("plain", values, env);
        assert.deepEqual(prepared.job.invocation.argumentsList.slice(2, 4), ["-ExecutionPolicy", "Bypass"]);
        const completed = await run(prepared);
        assert.equal(completed.code, 0); assert.equal(completed.settlement.cleanupConfirmed, true);
        assert.deepEqual(completed.lines[1]?.argumentsList, values);
        assert.deepEqual(canonical(completed.lines[1]?.environment as NodeJS.ProcessEnv), canonical(env));
        assert.equal(completed.lines[1]?.cwd, directory);
      }
    });
    await context.test("unsigned helper crash status survives wrapper exit without corrupting stderr", async () => {
      const completed = await run(await launch("high-exit"));
      assert.equal(completed.code, 0xc0000005); assert.equal(completed.settlement.cleanupConfirmed, true);
      assert.equal(completed.stderr.trim(), "helper-stderr-line");
      assert.equal(completed.settlement.completed.kind, "present");
      if (completed.settlement.completed.kind === "present") assert.equal(completed.settlement.completed.value.helperExit, 0xc0000005);
    });
    await context.test("pre-marker digest refusal never starts the helper and proves absence before allowing fallback", async () => {
      const prepared = await launch();
      const stagedAsset = join(prepared.job.directory, "atomic-job.bin");
      const bytes = await readFile(stagedAsset); bytes[0] = bytes[0]! ^ 1;
      await writeFile(stagedAsset, bytes);
      const completed = await run(prepared);
      assert.equal(completed.code, 1); assert.match(completed.stderr, /asset digest mismatch/u);
      assert.deepEqual(completed.lines, []); assert.equal(completed.settlement.contained.kind, "absent");
      assert.equal(completed.settlement.fallbackAllowed, true); assert.equal(completed.settlement.cleanupConfirmed, false);
      await assert.rejects(readFile(prepared.counter), { code: "ENOENT" });
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
