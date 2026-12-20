import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";

type SpawnCall = Readonly<{ program: string; argumentsList: readonly string[]; options: SpawnOptions }>;
const calls: SpawnCall[] = [];
let startupFailure: "missing" | "blocked" | "unconfirmed" | undefined;
mock.module("node:child_process", { namedExports: {
  ChildProcess, exec, execFile, execFileSync, execSync, fork, spawnSync,
  spawn: (program: string, argumentsList: readonly string[], options: SpawnOptions) => {
    calls.push({ program, argumentsList, options });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => {
      if (program === "/bin/ps") {
        child.stdout.emit("data", Buffer.from(`1 0 ${String(process.getuid?.())} Wed Nov 11 01:00:00 2026 /unrelated\n`));
        child.emit("close", 0, null); return;
      }
      if (startupFailure === "missing") { child.emit("error", new Error("spawn wscript.exe ENOENT")); return; }
      child.emit("spawn");
      if (startupFailure === undefined || startupFailure === "blocked") child.stdout.emit("data", Buffer.from("cairn-after-exit-started\r\n"));
      const code = startupFailure === "blocked" ? 1 : 0;
      child.emit("exit", code, null);
      child.emit("close", code, null);
    });
    return child;
  },
} });
const { startAfterExit } = await import("../src/uninstall-after-exit.ts");

const SYSTEM_ROOT = "C:\\Windows";
const HOST = win32.join(SYSTEM_ROOT, "System32", "wscript.exe");

void test("CAI-3292: the after-exit script starts detached and hidden, so the job that ends with Node never holds it", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-after-exit-"));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, cwd: process.cwd() };
  context.after(async () => {
    for (const name of ["TMPDIR", "TEMP", "TMP"] as const) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    process.chdir(saved.cwd);
    await rm(folder, { recursive: true, force: true });
  });
  process.env.TMPDIR = folder;
  process.env.TEMP = folder;
  process.env.TMP = folder;
  process.chdir(folder);

  await startAfterExit({ SystemRoot: SYSTEM_ROOT })("@echo off\r\n");

  const name = calls[0]?.argumentsList.at(-1) ?? "";
  assert.deepEqual(calls.map(({ program, argumentsList, options }) => ({ program, argumentsList, detached: options.detached, cwd: options.cwd, stdio: options.stdio, windowsHide: options.windowsHide })), [{
    program: HOST,
    argumentsList: ["//B", "//E:JScript", name],
    detached: true,
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }]);
  assert.match(name, /^cairn-uninstall-[0-9a-f-]{36}\.cmd$/u);
  assert.deepEqual(await readdir(folder), [name], "the script is the one file in the temp folder");
  const command = JSON.stringify(`"${win32.join(SYSTEM_ROOT, "System32", "cmd.exe")}" /d /c .\\${name}`);
  assert.equal(await readFile(join(folder, name), "utf8"), `@if (@CodeSection == @Batch) @then\r\n@echo off\r\n@end\r\nnew ActiveXObject("WScript.Shell").Run(${command},0,false);\r\nnew ActiveXObject("Scripting.FileSystemObject").GetStandardStream(1).WriteLine("cairn-after-exit-started");\r\n`);
});

void test("uninstall logs the default mux process probe at the shared ceiling", { skip: process.platform === "win32" }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-mux-log-")));
  try {
    const { stopUninstallMux } = await import("../src/uninstall-mux.ts");
    const { pinnedMuxPath } = await import("../src/mcp-mux-runtime.ts");
    const { withOutsideCommands } = await import("../src/outside-command.ts");
    const { withUninstallCommandContext } = await import("../src/uninstall-command.ts");
    const scope = { platform: "darwin" as const, environment: { HOME: home }, architecture: "arm64" };
    const pin = pinnedMuxPath(scope); const log = join(home, "commands.jsonl");
    await mkdir(join(home, ".cm", "12345678"), { recursive: true, mode: 0o700 });
    await mkdir(dirname(pin), { recursive: true }); await writeFile(pin, "", { mode: 0o700 });
    await withOutsideCommands(scope, () => withUninstallCommandContext(scope,
      () => stopUninstallMux(scope.environment, scope.platform, () => undefined)), { path: log, recordReceipt: false });
    const rows = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { tool: string; limit: { milliseconds: number } });
    assert.deepEqual(rows.map(row => [row.tool, row.limit.milliseconds]), [["/bin/ps", 300000]]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
