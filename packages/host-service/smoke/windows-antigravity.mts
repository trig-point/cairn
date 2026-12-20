import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import type { ServiceInspectionOptions, ServiceSpec } from "../src/index.ts";
import { runScript, runToolProcess } from "../src/windows-powershell.ts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

const smokeOptions = { skip: process.platform !== "win32", timeout: HOST_SERVICE_SMOKE_HANG_CEILING_MS };
void test("the packaged Limited task proves every Antigravity start", smokeOptions, context => exerciseFixture(context, "startup"));
void test("a Limited task names an executable replaced after apply and starts no child", smokeOptions, context => exerciseFixture(context, "swapped-executable"));
void test("a Limited task survives an unwritable log across child starts", smokeOptions, context => exerciseFixture(context, "unwritable-log"));
void test("failed guarded replacement restores the owned pair and clearing ends that instance", smokeOptions, context => exerciseFixture(context, "rollback"));

async function exerciseFixture(context: TestContext, scenario: "startup" | "swapped-executable" | "unwritable-log" | "rollback"): Promise<void> {
  await withAtomicPackage(async ({ indexUrl }) => {
    const api = await import(indexUrl.href) as typeof import("../src/index.ts");
    await api.withSharedPowerShell(async () => {
      const scratch = await mkdtemp(join(tmpdir(), "cai4770-"));
      const root = join(scratch, "owned");
      const target = { kind: "windows-task", taskName: "cairn-cai4770-" + randomUUID() } as const;
      const evidence = join(root, target.taskName + ".ps1.startup");
      const working = join(root, "cwd");
      const earlier = join(root, "earlier");
      const tools = join(root, "registered tools");
      const program = join(root, "service.mjs");
      const launches = join(root, "launches.txt");
      const binaryName = "cai4770-agy.exe";
      const paths = { binary: join(tools, binaryName), launcher: join(tools, "cai4770-launcher.exe") };
      const challenge = "fixture-first-attempt";
      const system = join(process.env.SystemRoot!, "System32");
      const plain: ServiceSpec = { target, workingDirectory: working, program: process.execPath, arguments: [program],
        environment: {}, agentCommands: ["fixture"], run: { kind: "always", restartThrottleSeconds: 10 } };
      const fixture: ServiceSpec = { ...plain, antigravityPaths: paths };
      const options = { launcherDirectory: root,
        resolveAgentCli: (command: string) => Promise.resolve({ found: true as const, command, directory: earlier }) };
      const service = api.createWindowsTaskServiceManager(options);
      const read = async (name: string) => JSON.parse(await readFile(join(evidence, name + ".json"), "utf8")) as Record<string, unknown>;
      const write = (name: string, record: unknown) => writeFile(join(evidence, name + ".json"), JSON.stringify(record));
      const current = async (detail?: ServiceInspectionOptions) => {
        const result = await service.inspect(target, detail);
        assert.equal(result.status, "present", JSON.stringify(result));
        return result;
      };
      const remove = async () => {
        const cleanup = await service.remove(target);
        assert.ok(cleanup.outcome === "removed" || cleanup.outcome === "refused" && cleanup.reason === "not-registered", JSON.stringify(cleanup));
      };
      const poll = async (accept: Awaited<ReturnType<typeof current>>["startupReceipt"], signal: AbortSignal) => {
        for (;;) {
          signal.throwIfAborted();
          const { running, startupReceipt: receipt } = await current();
          assert.ok(running, "The task stopped before the next startup receipt");
          if (receipt !== undefined && receipt.startId !== accept?.startId) return receipt;
        }
      };
      try {
        await api.securePrivateDirectory(root);
        for (const directory of [working, earlier, tools]) await mkdir(directory);
        await copyFile(join(system, "whoami.exe"), paths.binary);
        await copyFile(join(system, "hostname.exe"), paths.launcher);
        await writeFile(program, `import { appendFileSync } from 'node:fs';
  console.log('fixture started');
  appendFileSync(${JSON.stringify(launches)}, process.pid + '\\n');
  setInterval(() => {}, 1000);`);
        if (scenario === "unwritable-log") {
          const result = await service.register({ ...fixture, logPath: working }, { attemptChallenge: challenge });
          assert.equal(result.outcome, "registered", JSON.stringify(result));
          const first = (await current()).startupReceipt;
          assert.ok(first);
          const { launcherPid } = await read("receipt");
          assert.equal(typeof launcherPid, "number");
          process.kill(first.pid);
          await poll(first, context.signal);
          assert.equal((await read("receipt")).launcherPid, launcherPid);
          return;
        }
        if (scenario === "swapped-executable") {
          const host = api.packagedTaskHost();
          const swappingService = api.createWindowsTaskServiceManager({ ...options, taskHost: { ...host, files: {
            ...host.files,
            async write(hostPath) {
              const placed = await host.files.write(hostPath);
              const accepted = paths.binary + ".accepted";
              await rename(paths.binary, accepted);
              await copyFile(accepted, paths.binary);
              return placed;
            },
          } } });
          const result = await swappingService.register(fixture, { attemptChallenge: "changed-executable" });
          assert.equal(result.outcome, "failed", JSON.stringify(result));
          assert.ok(result.message.includes(binaryName), result.message);
          assert.equal((await read("lookup")).verified, false);
          await assert.rejects(readFile(launches, "utf8"), { code: "ENOENT" });
          return;
        }
        if (scenario === "startup") await context.test("a failed Limited-task lookup spawns no service child", async () => {
          for (const directory of [working, earlier]) {
            const shadow = join(directory, binaryName);
            await copyFile(join(system, "hostname.exe"), shadow);
            try {
              const result = await service.register(fixture, { attemptChallenge: "collision-" + directory });
              await assert.rejects(readFile(launches, "utf8"), { code: "ENOENT" });
              assert.equal((await read("lookup")).verified, false);
              assert.equal(result.outcome, "failed", JSON.stringify(result));
            } finally {
              await remove();
              await rm(shadow);
            }
          }
        });
        await link(paths.binary, join(earlier, binaryName));
        await chmod(paths.binary, 0o444);
        try {
          const registered = await service.register(fixture, { attemptChallenge: challenge });
          assert.equal(registered.outcome, "registered", JSON.stringify(registered));
        } finally { await chmod(paths.binary, 0o666); }
        const first = await current();
        const original = first.startupReceipt;
        assert.ok(original);
        assert.equal(original.challenge, challenge);
        assert.equal(original.sessionId, 1);
        context.diagnostic(`Observed Limited task session id ${original.sessionId}`);
        if (scenario === "rollback") {
          const { definitions } = await current();
          const rejected = await service.replace(fixture, undefined, { attemptChallenge: "invalid-ownership",
            expectedDefinitions: definitions.slice(1) });
          assert.equal(rejected.outcome, "refused");
          const rejectedCwd = join(root, "rejected-cwd");
          await mkdir(rejectedCwd);
          const collision = join(rejectedCwd, binaryName);
          const { bytes } = await api.windowsTaskHostAsset();
          const replacementBytes = Buffer.concat([bytes, Buffer.from("CAI-4770 smoke fixture")]);
          const digest = createHash("sha256").update(replacementBytes).digest("hex");
          assert.notEqual(digest, api.packagedTaskHost().digest);
          const replacement = api.createWindowsTaskServiceManager({ ...options,
            taskHost: { digest, files: api.taskHostFiles(digest, () => Promise.resolve(replacementBytes)) } });
          const failed = await replacement.replace({ ...fixture, workingDirectory: rejectedCwd }, undefined, {
            expectedDefinitions: definitions, attemptChallenge: "failed-attempt",
            revalidate: async () => { await copyFile(join(system, "hostname.exe"), collision); return undefined; },
          });
          await rm(collision, { force: true });
          assert.equal(failed.outcome, "failed", JSON.stringify(failed));
          const recovered = await current();
          assert.deepEqual(recovered.definitions, definitions);
          assert.equal(recovered.startupReceipt?.challenge, challenge);
          assert.equal(recovered.startupReceipt?.sessionId, original.sessionId);
          assert.equal(failed.previousJob, "restored", JSON.stringify(failed));
          assert.equal((await service.replace(plain, undefined, { expectedDefinitions: recovered.definitions })).outcome, "replaced");
          assert.throws(() => process.kill(recovered.startupReceipt!.pid, 0), { code: "ESRCH" });
          assert.equal((await current()).startupReceipt, undefined);
          return;
        }
        const path = String((await read("lookup")).path).split(";");
        assert.deepEqual(path.slice(0, 2), [dirname(process.execPath), earlier]);
        assert.ok(path.length > 3);
        assert.equal(path.at(-1), tools);

        await context.test("readiness matches the intended Antigravity paths and PATH", async () => {
          const installed = { paths, path: path.join(";") };
          assert.equal((await current({ antigravity: installed })).antigravityReady, true);
          for (const intended of [
            { ...installed, paths: { ...paths, binary: join(earlier, binaryName) } },
            { ...installed, paths: { ...paths, launcher: join(earlier, "cai4770-launcher.exe") } },
            { ...installed, path: path.slice(1).join(";") },
          ]) {
            const inspection = await current({ antigravity: intended });
            assert.equal(inspection.startupReceipt?.startId, original.startId);
            assert.equal(inspection.antigravityReady, false);
          }
        });

        await context.test("a receipt from an earlier start, boot or attempt fails readiness", async () => {
          const saved = await read("receipt");
          const lookup = await read("lookup");
          for (const patch of [{ startId: randomUUID() }, { bootIdentity: "1/2026-01-01T00:00:00.0000000Z" }]) {
            try {
              await write("receipt", { ...saved, ...patch });
              assert.equal((await current()).startupReceipt, undefined);
            } finally { await write("receipt", saved); }
          }
          try {
            await write("lookup", { ...lookup, challenge: "earlier-attempt" });
            await write("receipt", { ...saved, challenge: "earlier-attempt" });
            assert.equal((await current()).startupReceipt, undefined);
          } finally {
            await write("lookup", lookup);
            await write("receipt", saved);
          }
        });

        await context.test("readiness requires the live child in the task's job and restarts issue a new receipt", async () => {
          const outsider = await runScript(runToolProcess, "fixture-process", `
  $child = Get-Process -Id ${process.pid}
  $description = Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.pid}'
  $parent = Get-Process -Id $description.ParentProcessId
  if ($parent.SessionId -ne $child.SessionId) { throw 'fixture process and parent must share a session' }
  Emit @{ pid = $child.Id; launcherPid = $parent.Id; sessionId = $child.SessionId;
    processStartTime = $child.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() }`);
          assert.ok("answer" in outsider, JSON.stringify(outsider));
          const { processIds } = await current({ processIds: true });
          assert.ok(processIds);
          assert.ok(processIds.includes(original.pid));
          assert.ok(!processIds.includes(Number(outsider.answer.pid)));
          assert.ok(!processIds.includes(Number(outsider.answer.launcherPid)));
          const saved = await read("receipt");
          try {
            await write("receipt", { ...saved, ...outsider.answer });
            assert.equal((await current()).startupReceipt, undefined);
          } finally { await write("receipt", saved); }
          process.kill(original.pid);
          const restarted = await poll(original, context.signal);
          assert.equal(restarted.challenge, challenge);
          assert.notEqual(restarted.processStartTime, original.processStartTime);
          const next = await read("receipt");
          try {
            await write("receipt", { ...next, processStartTime: saved.processStartTime });
            assert.equal((await current()).startupReceipt, undefined);
          } finally { await write("receipt", next); }
        });
      } finally {
        await remove();
        await rm(scratch, { recursive: true });
      }
    });
  });
}
