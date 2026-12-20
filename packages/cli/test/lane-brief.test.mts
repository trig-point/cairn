import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import filesystem, { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readLaneBrief } from "../src/lane-brief.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

async function sandbox(context: TestContext): Promise<string> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lane-brief-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  return root;
}

function fakeFile(context: TestContext, size: number, contents: Buffer): { reads: number[]; closed: () => boolean } {
  const reads: number[] = [];
  let closed = false;
  let position = 0;
  context.mock.method(filesystem, "open", (_path: string, flags: number) => {
    assert.equal(flags, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
    return Promise.resolve({
      stat: () => Promise.resolve({ isFile: () => true, size }),
      read: (buffer: Buffer, offset: number, length: number) => {
        reads.push(length);
        assert.ok(length <= 65536 - position);
        const bytesRead = Math.min(length, contents.length - position, 8192);
        contents.copy(buffer, offset, position, position + bytesRead);
        position += bytesRead;
        return Promise.resolve({ bytesRead, buffer });
      },
      close: () => { closed = true; return Promise.resolve(); },
    });
  });
  context.mock.method(filesystem, "readFile", () => Promise.reject(new Error("unbounded-read-attempted")));
  syncBuiltinESMExports();
  return { reads, closed: () => closed };
}

void test("lane brief refuses a real FIFO without waiting for a writer", { ...options, skip: process.platform === "win32" }, async context => {
  const root = await sandbox(context);
  const path = join(root, "fifo");
  execFileSync("mkfifo", [path]);
  context.mock.method(filesystem, "readFile", () => Promise.reject(new Error("unbounded-fifo-read-attempted")));
  syncBuiltinESMExports();
  await assert.rejects(readLaneBrief(path), { kind: "not-regular-file" });
});

void test("lane brief refuses 65536-byte metadata without reading and closes the handle", options, async context => {
  await sandbox(context);
  const fixture = fakeFile(context, 65536, Buffer.from("private brief"));
  await assert.rejects(readLaneBrief("oversize"), { kind: "invalid-size" });
  assert.deepEqual(fixture.reads, []);
  assert.equal(fixture.closed(), true);
});

void test("lane brief reads past a short read and closes an accepted handle", options, async context => {
  await sandbox(context);
  const text = "run a task ".repeat(1000);
  const fixture = fakeFile(context, Buffer.byteLength(text), Buffer.from(text));
  assert.equal(await readLaneBrief("short-reads"), text);
  assert.ok(fixture.reads.length > 1);
  assert.equal(fixture.closed(), true);
});

void test("lane brief rejects empty and whitespace-only regular files", options, async context => {
  const root = await sandbox(context);
  for (const [name, contents] of [["empty", ""], ["whitespace", " \n\t"]] as const) {
    const path = join(root, name);
    await writeFile(path, contents);
    await assert.rejects(readLaneBrief(path), { kind: "empty" });
  }
});

void test("lane brief preserves missing-file errno", options, async context => {
  const root = await sandbox(context);
  await assert.rejects(readLaneBrief(join(root, "missing")), { code: "ENOENT" });
});
