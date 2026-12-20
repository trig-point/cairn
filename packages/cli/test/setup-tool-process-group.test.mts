import assert from "node:assert/strict";
import * as childProcesses from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { mock, test } from "node:test";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { SteppedClock } from "./support/setup-clock.mts";

let root: childProcesses.ChildProcess;
let sudoLaunchOptions: childProcesses.SpawnOptions | undefined;
let onSpawn: ((child: childProcesses.ChildProcess) => void) | undefined;
const rejectListing = false;
const heldListing = false;
mock.module("node:child_process", { namedExports: { ...childProcesses,
  spawn: (...argumentsList: Parameters<typeof childProcesses.spawn>) => {
    const [program, args, options] = argumentsList;
    const isSudo = program === "/usr/bin/sudo";
    if (isSudo) sudoLaunchOptions = options;
    root = childProcesses.spawn(isSudo ? process.execPath : program, isSudo ? ["-e", "process.stdout.write('authorized')"] : args, options);
    onSpawn?.(root);
    return root;
  },
  spawnSync: (...argumentsList: Parameters<typeof childProcesses.spawnSync>) => {
    if (rejectListing && argumentsList[0] === "ps") throw new Error("Injected ps rejection");
    if (heldListing && argumentsList[0] === "ps") return { status: 0, stdout: `${root.pid} ${root.pid} S\n` };
    return childProcesses.spawnSync(...argumentsList);
  },
} });
const { createSetupCommandRunner } = await import("../src/setup-command-runner.ts");
const { captureToolProcess } = await import("../src/setup-tool-process.ts");
const { captureReadinessProgram } = await import("../src/setup-readiness-runtime.ts");
const { setupProcessTree } = await import("./support/setup-process-tree.mts");
const { isAlive } = await import("./support/processes.mts");

await test("a failed stdin close after exit leaves an input-free tool successful", async context => {
  const fault = Object.assign(new Error("Fixture stdin closed"), { code: "EPIPE" });
  const scope = { platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal };
  const program = ["-e", "process.exit(0)"];
  let endArguments: unknown[] | undefined;
  onSpawn = child => {
    const stdin = child.stdin;
    assert.ok(stdin);
    const end = stdin.end.bind(stdin);
    context.mock.method(stdin, "end", (...args: unknown[]) => {
      endArguments = args;
      child.once("exit", () => stdin.emit("error", fault));
      return end();
    });
  };
  context.after(() => { onSpawn = undefined; });
  const result = process.platform === "win32" ? await createSetupCommandRunner(scope)(process.execPath, program)
    : await captureToolProcess(scope, process.execPath, program, process.env, { closeStdin: true });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(endArguments, []);
});

await test("the macOS service runner keeps sudo attached to the caller terminal", { skip: process.platform === "win32" }, async () => {
  const scope = { platform: "darwin" as const, architecture: process.arch, environment: process.env, signal: new AbortController().signal };
  const result = await createSetupCommandRunner(scope)("/usr/bin/sudo", ["-n", "-v"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "authorized");
  assert.equal(sudoLaunchOptions?.detached, false);
});

for (const mode of ["abort", "timeout"] as const) {
  for (const killGraceMs of [0, 1000]) {
    await test(`${mode} with grace ${killGraceMs} waits for a descendant after root close`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" }, async context => {
      const tree = await setupProcessTree(context, { ignoreSigterm: true });
      const controller = new AbortController();
      const clock = new SteppedClock();
      const originalKill = process.kill.bind(process);
      context.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -root.pid! && signal === "SIGKILL") return originalKill(root.pid!, signal);
        return originalKill(pid, signal);
      });
      context.after(() => {
        if (root.pid === undefined) return;
        try { originalKill(-root.pid, "SIGKILL"); }
        catch (error) { assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH"); }
      });
      const captured = captureReadinessProgram({ platform: process.platform, architecture: process.arch, environment: process.env, signal: controller.signal }, process.execPath, ["--input-type=module", "-e", tree.program], { clock, killGraceMs });
      let settled = false;
      const rejected = assert.rejects(captured, (error: Error) => {
        assert.match(error.message, /cancelled|stopped at/u);
        assert.doesNotMatch(error.message, /unconfirmed/u);
        return true;
      }).then(() => { settled = true; });
      await tree.connected;
      tree.expectInterruption();
      const closed = once(root, "close");
      if (mode === "abort") controller.abort();
      else clock.step();
      if (killGraceMs > 0) clock.step();
      await closed;
      clock.step();
      await setImmediate();
      assert.ok(tree.messages.some(message => message.pid !== root.pid && isAlive(message.pid)), "the held descendant must still be alive");
      assert.equal(settled, false, "capture settled while the descendant was deliberately held alive");
      originalKill(-root.pid!, "SIGKILL");
      await tree.waitForStopped();
      clock.step();
      await rejected;
      tree.assertStopped();
    });
  }
}
