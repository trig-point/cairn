import assert from "node:assert/strict";
import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReplacingCommit, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigFileBaseline } from "../src/config-writer.ts";

function refusal(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: rename refused`), { code });
}

/** A rename that refuses the first `refusals` calls with `code`, then moves the file for real. */
function refusingRename(refusals: number, code: string) {
  const state = { calls: 0 };
  const renameFile = async (fromPath: string, toPath: string): Promise<void> => {
    state.calls += 1;
    if (state.calls <= refusals) throw refusal(code);
    await rename(fromPath, toPath);
  };
  return { state, renameFile };
}

function steppedWait() {
  const waits: number[] = [];
  return { waits, wait: (milliseconds: number): Promise<void> => { waits.push(milliseconds); return Promise.resolve(); } };
}

async function withDirectory(body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-config-replace-"));
  try { await body(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  void test(`a Windows replace recovers when the rename is refused with ${code} for a moment`, async () => {
    await withDirectory(async (directory) => {
      const target = join(directory, "corpus-bootstrap.json");
      const operations = { ...nodeConfigWriteOperations };
      const { state, renameFile } = refusingRename(3, code);
      const { waits, wait } = steppedWait();
      operations.commitReplacing = createReplacingCommit({ platform: "win32", renameFile, wait });
      await writeFile(target, "old\n");
      await writeConfigFileAtomically(target, "new\n", { replaceExisting: true }, operations);
      assert.equal(await readFile(target, "utf8"), "new\n");
      assert.deepEqual(await readdir(directory), ["corpus-bootstrap.json"]);
      assert.equal(state.calls, 4);
      assert.deepEqual(waits, [50, 100, 200]);
    });
  });
}

void test("a Windows replace that stays refused gives up after six retries with the original error and no temporary file", async () => {
  await withDirectory(async (directory) => {
    const target = join(directory, "corpus-bootstrap.json");
    const { state, renameFile } = refusingRename(Number.POSITIVE_INFINITY, "EPERM");
    const { waits, wait } = steppedWait();
    const operations = { ...nodeConfigWriteOperations, commitReplacing: createReplacingCommit({ platform: "win32", renameFile, wait }) };
    await writeFile(target, "old\n");
    await assert.rejects(writeConfigFileAtomically(target, "new\n", { replaceExisting: true }, operations), { code: "EPERM" });
    assert.equal(state.calls, 7);
    assert.deepEqual(waits, [50, 100, 200, 400, 800, 1600]);
    assert.equal(await readFile(target, "utf8"), "old\n");
    assert.deepEqual(await readdir(directory), ["corpus-bootstrap.json"]);
  });
});

void test("a rename refused for another reason, or on another platform, fails at once without waiting", async () => {
  for (const [platform, code] of [["win32", "ENOENT"], ["win32", "EEXIST"], ["linux", "EPERM"], ["darwin", "EACCES"]] as const) {
    const { state, renameFile } = refusingRename(Number.POSITIVE_INFINITY, code);
    const { waits, wait } = steppedWait();
    await assert.rejects(createReplacingCommit({ platform, renameFile, wait })("from", "to"), { code });
    assert.equal(state.calls, 1, `${platform} ${code}`);
    assert.deepEqual(waits, [], `${platform} ${code}`);
  }
});

void test("a Windows replacing commit uses the supplied baseline reader", async () => {
  await withDirectory(async directory => {
    const target = join(directory, "config.json");
    const temporary = join(directory, "staged.tmp");
    const baseline = { identity: "1:0:2", digest: "1".repeat(64) };
    let liveBaseline: ConfigFileBaseline = baseline;
    const readSnapshot: NonNullable<typeof nodeConfigWriteOperations.readSnapshot> = path => {
      assert.equal(path, target);
      return Promise.resolve({ baseline: liveBaseline, text: undefined, links: 1 });
    };
    await writeFile(target, "old");
    await writeFile(temporary, "new");
    const replacing = createReplacingCommit({ platform: "win32", readSnapshot });
    await replacing(temporary, target, baseline);
    assert.equal(await readFile(target, "utf8"), "new");

    await writeFile(temporary, "second");
    liveBaseline = { ...baseline, digest: "2".repeat(64) };
    await assert.rejects(replacing(temporary, target, baseline), { outcome: "confirmed-refused", message: "Config baseline changed at " + target });
    await assert.rejects(createReplacingCommit({ platform: "win32" })(temporary, target, baseline), {
      outcome: "confirmed-refused", message: /Windows.*native no-follow snapshot reader/u,
    });
    assert.equal(await readFile(target, "utf8"), "new");
    assert.equal(await readFile(temporary, "utf8"), "second");
  });
});

void test("a failed removal of the temporary file never replaces the rename's own error", async () => {
  await withDirectory(async (directory) => {
    const target = join(directory, "corpus-bootstrap.json");
    const renameError = refusal("EPERM");
    const { waits, wait } = steppedWait();
    const operations = {
      ...nodeConfigWriteOperations,
      commitReplacing: createReplacingCommit({ platform: "win32", renameFile: () => Promise.reject(renameError), wait }),
      removeFile: () => Promise.reject(refusal("EPERM")),
    };
    await writeFile(target, "old\n");
    await assert.rejects(writeConfigFileAtomically(target, "new\n", { replaceExisting: true }, operations), (error: unknown) => {
      assert.equal(error, renameError);
      return true;
    });
    assert.equal(waits.length, 6);
    assert.equal(await readFile(target, "utf8"), "old\n");
  });
});

void test("only a write that asks for it flushes the folder, after the move, and a failed flush is unconfirmed with the new file in place", async () => {
  await withDirectory(async (directory) => {
    const target = join(directory, "record.json");
    const seen: string[] = [];
    const operations = { ...nodeConfigWriteOperations, async flushFolder(folder: string) { seen.push(`${folder}: ${await readFile(target, "utf8")}`); } };
    await writeConfigFileAtomically(target, "first", { replaceExisting: false, flushFolder: true }, operations);
    await writeConfigFileAtomically(target, "second", { replaceExisting: true, flushFolder: true }, operations);
    assert.deepEqual(seen, [`${directory}: first`, `${directory}: second`]);
    const failing = (code: string) => ({ ...nodeConfigWriteOperations, flushFolder: () => Promise.reject(refusal(code)) });
    await writeConfigFileAtomically(target, "third", { replaceExisting: true }, failing("EIO"));
    for (const code of ["EACCES", "EPERM", "EINVAL", "ENOTSUP"]) await writeConfigFileAtomically(target, code, { replaceExisting: true, flushFolder: true }, failing(code));
    await assert.rejects(writeConfigFileAtomically(target, "fourth", { replaceExisting: true, flushFolder: true }, failing("EIO")), { outcome: "unconfirmed" });
    assert.equal(await readFile(target, "utf8"), "fourth");
    assert.deepEqual(await readdir(directory), ["record.json"]);
  });
});

void test("the real flush syncs the folder, and a folder that is not there makes it fail", { skip: process.platform === "win32" && "Node can't flush a folder on Windows" }, async (context) => {
  await withDirectory(async (directory) => {
    const handle = await open(directory, "r");
    const sync = context.mock.method(Object.getPrototypeOf(handle) as typeof handle, "sync");
    await handle.close();
    await nodeConfigWriteOperations.flushFolder!(directory);
    assert.equal(sync.mock.callCount(), 1);
    await assert.rejects(nodeConfigWriteOperations.flushFolder!(join(directory, "missing")), { code: "ENOENT" });
  });
});
