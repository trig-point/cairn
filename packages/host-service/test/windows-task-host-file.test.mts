import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { taskHostFiles } from "../src/windows-task-host-file.ts";

const BYTES = Buffer.from("the packaged task host");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const NAME = `cairn-task-host-${DIGEST}.exe`;

async function inDirectory(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cai3087-host-"));
  try { await body(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

void test("a missing host file is written through a temp file and nothing else is left", async () => {
  await inDirectory(async (directory) => {
    const files = taskHostFiles(DIGEST, () => Promise.resolve(BYTES));
    assert.deepEqual(await files.write(join(directory, "launchers", NAME)), { created: true });
    assert.deepEqual(await readFile(join(directory, "launchers", NAME)), BYTES);
    assert.deepEqual(await readdir(join(directory, "launchers")), [NAME]);
  });
});

void test("an intact host file is reused without a write", async () => {
  await inDirectory(async (directory) => {
    const path = join(directory, NAME);
    await writeFile(path, BYTES);
    const before = await stat(path);
    let read = 0;
    const files = taskHostFiles(DIGEST, () => { read += 1; return Promise.resolve(BYTES); });
    assert.deepEqual(await files.write(path), { created: false });
    assert.equal(read, 0, "the packaged bytes are not even read");
    assert.equal((await stat(path)).ino, before.ino);
    assert.deepEqual(await readdir(directory), [NAME]);
  });
});

void test("a file with the wrong bytes at the name is renamed aside and the right bytes are written beside it", async () => {
  await inDirectory(async (directory) => {
    const path = join(directory, NAME);
    await writeFile(path, "quarantined and restored wrong");
    const result = await taskHostFiles(DIGEST, () => Promise.resolve(BYTES)).write(path);
    assert.equal(result.created, true);
    assert.ok(result.alteredAside?.startsWith(`${path}.altered-`), String(result.alteredAside));
    assert.equal(await readFile(result.alteredAside!, "utf8"), "quarantined and restored wrong");
    assert.deepEqual(await readFile(path), BYTES);
  });
});

void test("removal deletes a file and keeps, without throwing, one it cannot delete", async () => {
  await inDirectory(async (directory) => {
    const files = taskHostFiles(DIGEST, () => Promise.resolve(BYTES));
    const path = join(directory, NAME);
    await writeFile(path, BYTES);
    assert.equal(await files.remove(path), "removed");
    assert.deepEqual(await readdir(directory), []);
    await mkdir(join(directory, NAME));
    await writeFile(join(directory, NAME, "held"), "x");
    assert.equal(await files.remove(join(directory, NAME)), "kept");
  });
});

void test("candidates are the digest-named files whose bytes match their name, minus the one to keep", async () => {
  await inDirectory(async (directory) => {
    const other = Buffer.from("an older packaged host");
    const otherDigest = createHash("sha256").update(other).digest("hex");
    await writeFile(join(directory, NAME), BYTES);
    await writeFile(join(directory, `cairn-task-host-${otherDigest}.exe`), other);
    await writeFile(join(directory, `cairn-task-host-${"0".repeat(64)}.exe`), "bytes that do not match their name");
    await writeFile(join(directory, `${NAME}.altered-x`), "kept evidence");
    await writeFile(join(directory, "notes.txt"), "unrelated");
    for (const near of [`cairn-task-host-${otherDigest}-exe`, `cairn-task-host-${otherDigest}.exe.bak`, `cairn-task-host-${otherDigest}xexe`]) await writeFile(join(directory, near), other);
    const files = taskHostFiles(DIGEST, () => Promise.resolve(BYTES));
    assert.deepEqual(await files.candidates(directory, join(directory, NAME)), [join(directory, `cairn-task-host-${otherDigest}.exe`)]);
    assert.deepEqual((await files.candidates(directory, undefined)).length, 2);
    assert.deepEqual(await files.candidates(join(directory, "absent"), undefined), []);
  });
});

void test("a wrong file is left at its name when the packaged bytes cannot be loaded or do not match", async () => {
  await inDirectory(async (directory) => {
    const path = join(directory, NAME);
    await writeFile(path, "wrong but in use by a sibling");
    await assert.rejects(taskHostFiles(DIGEST, () => Promise.reject(new Error("asset unreadable"))).write(path), /asset unreadable/u);
    await assert.rejects(taskHostFiles(DIGEST, () => Promise.resolve(Buffer.from("tampered"))).write(path), /pinned digest/u);
    assert.equal(await readFile(path, "utf8"), "wrong but in use by a sibling");
    assert.deepEqual(await readdir(directory), [NAME]);
  });
});
