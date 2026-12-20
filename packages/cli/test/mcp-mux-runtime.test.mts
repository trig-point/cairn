import assert from "node:assert/strict";
import * as filesystem from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { mock } from "node:test";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const testOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const fixtureBytes = "hello";
let foreignTarget = false;
const publications: string[] = [];
const fixtureRestores: (() => void)[] = [];

function mockFetch(implementation: (...input: Parameters<typeof fetch>) => Response | Promise<Response>) {
  const replacement = mock.method(globalThis, "fetch", async (...input: Parameters<typeof fetch>) => implementation(...input));
  fixtureRestores.push(() => replacement.mock.restore());
  return replacement;
}

mock.module("../src/mcp-mux-pin.ts", { namedExports: {
  MCP_MUX_VERSION: "0.31.0", MCP_MUX_RELEASE: "https://github.com/thebtf/mcp-mux/releases/download/v0.31.0/",
  MCP_MUX_ASSETS: { "darwin/arm64": { asset: "mcp-mux-darwin-arm64", sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" } },
} });
mock.module("node:fs/promises", { namedExports: { ...filesystem,
  lstat: async (path: string) => {
    const metadata = await filesystem.lstat(path);
    if (foreignTarget && basename(path) === "mcp-mux" && metadata.isFile()) return { ...metadata, uid: metadata.uid + 1,
      isFile: () => true, isSymbolicLink: () => false };
    return metadata;
  },
  link: async (source: string, destination: string) => {
    assert.equal(await filesystem.readFile(source, "utf8"), fixtureBytes);
    assert.equal((await filesystem.lstat(source)).mode & 0o777, 0o700);
    publications.push(destination);
    await filesystem.link(source, destination);
  },
} });
const { pinnedMuxPath, preparePinnedMux, verifyPinnedMux, takeMuxInstallLock } = await import("../src/mcp-mux-runtime.ts");
const { runMcpCommand } = await import("../src/mcp-command.ts");

async function sandbox(run: (context: Parameters<typeof preparePinnedMux>[0] & { environment: { HOME: string } }, output: string[]) => Promise<void>): Promise<void> {
  const home = await filesystem.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "mux-"), { requireDeclaredMode: true }));
  const context = { environment: { HOME: home }, platform: "darwin" as const, architecture: "arm64" };
  try { await run(context, []); }
  finally {
    foreignTarget = false;
    for (const restore of fixtureRestores.splice(0).reverse()) restore();
    await filesystem.rm(home, { recursive: true, force: true });
  }
}

void test("A1 good local bytes publish only after verification, reuse offline, and owned reset is exact", testOptions, async () => {
  await sandbox(async (context, output) => {
    const target = pinnedMuxPath(context);
    assert.equal(target, join(context.environment.HOME, ".local/share/cairn/tools/mcp-mux/0.31.0/darwin-arm64/mcp-mux"));
    const progress: string[] = [];
    let now = 0;
    const timers = new Set<() => void>();
    const progressClock = { now: () => now, schedule: (callback: () => void) => { timers.add(callback); return () => { timers.delete(callback); }; } };
    const pending = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const signal = new AbortController();
    const command = { ...context, progressClock, signal: signal.signal, progress: { isTerminal: true, write: (text: string) => { progress.push(text); } }, print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
    const fetchMock = mockFetch(async (url) => {
      assert.equal(url, "https://github.com/thebtf/mcp-mux/releases/download/v0.31.0/mcp-mux-darwin-arm64");
      const entries = await filesystem.readdir(dirname(target));
      assert.equal(entries.length, 1);
      assert.equal((await filesystem.lstat(join(dirname(target), entries[0]!))).mode & 0o777, 0o600);
      reached.resolve();
      await pending.promise;
      return new Response(fixtureBytes);
    });
    const sentinel = join(context.environment.HOME, "registration.json");
    await filesystem.writeFile(sentinel, "unchanged");
    const preparing = runMcpCommand(["prepare"], command);
    await reached.promise;
    assert.equal(timers.size, 1);
    now = 2_000;
    for (const callback of [...timers]) { timers.delete(callback); callback(); }
    assert.ok(progress.at(-1)!.includes("Preparing MCP mux (2s)"));
    signal.abort();
    assert.equal(timers.size, 0);
    pending.resolve();
    assert.equal(await preparing, 0);
    assert.equal(timers.size, 0);
    assert.equal(await verifyPinnedMux(context), target);
    assert.ok(publications.includes(target));
    assert.equal(await runMcpCommand(["prepare"], command), 0);
    assert.equal(fetchMock.mock.callCount(), 1);
    const unrelated = join(dirname(target), "unrelated");
    await filesystem.writeFile(unrelated, "keep");
    const resetProgress: string[] = [];
    assert.equal(await runMcpCommand(["reset"], { ...command, progress: { isTerminal: false, write: text => { resetProgress.push(text); } } }), 0);
    assert.deepEqual(output, ["mcp-mux ready", "mcp-mux ready", "mcp-mux removed"]);
    assert.ok(progress.some(text => text.includes("Acquiring MCP install lock (0s)")));
    assert.deepEqual(resetProgress, ["cairn: Acquiring MCP install lock\n", "cairn: Acquiring MCP install lock: done\n", "cairn: Resetting MCP mux\n", "cairn: Resetting MCP mux: done\n"]);
    assert.equal(timers.size, 0);
    await assert.rejects(verifyPinnedMux(context), { code: "pin-missing" });
    assert.equal(await runMcpCommand(["reset"], command), 1);
    assert.match(output.at(-1)!, /pin-missing/u);
    assert.equal(await filesystem.readFile(unrelated, "utf8"), "keep");
    assert.equal(await filesystem.readFile(sentinel, "utf8"), "unchanged");
  });
});

void test("A1 invalid downloads refuse without publishing or executable leftovers", testOptions, async (suite) => {
  const cases = [
    ["empty", () => new Response(""), "bytes-empty"],
    ["missing body", () => new Response(null), "bytes-empty"],
    ["HTTP error", () => new Response(fixtureBytes, { status: 404 }), "download-http-error"],
    ["corrupt", () => new Response("wrong"), "checksum-mismatch"],

    ["unavailable", () => { throw new Error("private-network-details"); }, "download-unavailable"],
    ["interrupted", () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("interrupted")); } })), "download-interrupted"],
  ] as const;
  for (const [name, response, code] of cases) await suite.test(name, async () => {
    await sandbox(async (context, output) => {
      mockFetch(response);
      const timers = new Set<() => void>();
      const progress: string[] = [];
      assert.equal(await runMcpCommand(["prepare"], { ...context,
        progressClock: { now: () => 0, schedule: callback => { timers.add(callback); return () => { timers.delete(callback); }; } },
        progress: { isTerminal: true, write: text => { progress.push(text); } },
        print: line => output.push(line), warn: line => output.push(line) }), 1);
      assert.equal(timers.size, 0);
      assert.ok(progress.some(text => text.includes("Preparing MCP mux (0s)")));
      assert.deepEqual(output, [`mcp-mux 0.31.0: ${code}`]);
      assert.deepEqual(await filesystem.readdir(dirname(pinnedMuxPath(context))), []);
    });
  });
});

void test("A2 installed missing, corrupt, nonregular, symlink and foreign targets refuse unchanged", testOptions, async (suite) => {
  for (const kind of ["deleted", "corrupt", "empty", "directory", "symlink", "foreign", "non-executable"]) await suite.test(kind, { skip: kind === "symlink" ? fileSymlinkSkip : false }, async () => {
    await sandbox(async (context, output) => {
      mockFetch(() => Promise.resolve(new Response(fixtureBytes)));
      const lock = await takeMuxInstallLock(context);
      try { await preparePinnedMux(context); } finally { lock.release(); }
      const target = pinnedMuxPath(context);
      const before = publications.length;
      await filesystem.unlink(target);
      if (kind === "corrupt" || kind === "empty") await filesystem.writeFile(target, kind === "empty" ? "" : "foreign bytes", { mode: 0o700 });
      if (kind === "directory") await filesystem.mkdir(target);
      if (kind === "symlink") await filesystem.symlink(join(context.environment.HOME, "absent"), target);
      if (kind === "foreign" || kind === "non-executable") await filesystem.writeFile(target, fixtureBytes, { mode: kind === "foreign" ? 0o700 : 0o600 });
      foreignTarget = kind === "foreign";
      const codes = new Map([["deleted", "pin-missing"], ["corrupt", "checksum-mismatch"], ["empty", "bytes-empty"],
        ["directory", "target-nonregular"], ["symlink", "target-symlink"], ["foreign", "target-foreign-owner"], ["non-executable", "pin-not-executable"]]);
      await assert.rejects(verifyPinnedMux(context), { code: codes.get(kind) });
      assert.equal(await runMcpCommand(["reset"], { ...context, print: line => output.push(line), warn: line => output.push(line) }), 1);
      if (kind !== "deleted") await assert.rejects(preparePinnedMux(context), { code: codes.get(kind) });
      assert.equal(publications.length, before);
    });
  });
});

void test("A1 unsafe parent directories and a competing publication never overwrite existing bytes", testOptions, async () => {
  await sandbox(async (context, output) => {
    const command = { ...context, print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
    const target = pinnedMuxPath(context);
    mockFetch(async () => {
      await filesystem.writeFile(target, "competing bytes", { mode: 0o600 });
      return new Response(fixtureBytes);
    });
    assert.equal(await runMcpCommand(["prepare"], command), 1);
    assert.equal(await filesystem.readFile(target, "utf8"), "competing bytes");
    assert.deepEqual(await filesystem.readdir(dirname(target)), ["mcp-mux"]);
    await filesystem.unlink(target);
    await filesystem.rm(dirname(target), { recursive: true });
    await linkDirectory(context.environment.HOME, dirname(target));
    assert.equal(await runMcpCommand(["prepare"], command), 1);
    assert.match(output.at(-1)!, /directory-unsafe/u);
    await assert.rejects(verifyPinnedMux(context), { code: "directory-unsafe" });
  });
});
