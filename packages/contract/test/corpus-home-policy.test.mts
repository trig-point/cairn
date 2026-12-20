import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { PathLike } from "node:fs";
import fs, { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { CorpusHomePolicyError, preflightCorpusHome } from "../src/corpus-home-policy.ts";

async function sandbox(body: (root: string) => Promise<void>): Promise<void> {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CAIRN_CORPUS_WRITE_LOCK_DB: process.env.CAIRN_CORPUS_WRITE_LOCK_DB };
  const root = await mkdtemp(join(tmpdir(), "cairn-home-policy-"));
  try { await body(await realpath(root)); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

function refusal(code: string): (error: unknown) => boolean {
  return (error) => error instanceof CorpusHomePolicyError && error.name === "CorpusHomePolicyError" && error.code === code;
}

void test("Windows home selection refuses unavailable, invalid and differing supplied homes without writes", async () => {
  await sandbox(async (root) => {
    const second = join(root, "second");
    const file = join(root, "file");
    const inaccessible = join(root, "inaccessible");
    const dangling = join(root, "dangling");
    await mkdir(second);
    await mkdir(inaccessible);
    await writeFile(file, "contents");
    await linkDirectory(join(root, "absent"), dangling);
    await chmod(inaccessible, 0);
    try {
      await assert.rejects(preflightCorpusHome({}, "win32"), refusal("HOME_UNAVAILABLE"));
      const unreadable = process.platform === "win32" ? [] : [inaccessible]; // chmod 0 has no Windows effect
      for (const invalid of ["", " ", "relative", `${root}\0bad`, join(root, "missing"), dangling, file, ...unreadable]) {
        for (const key of ["HOME", "USERPROFILE"]) {
          await assert.rejects(preflightCorpusHome({ HOME: root, USERPROFILE: root, [key]: invalid }, "win32"), refusal("HOME_INVALID"));
        }
      }
      const mismatched = { HOME: root, USERPROFILE: second };
      const originalProcessHome = process.env.HOME;
      await assert.rejects(preflightCorpusHome(mismatched, "win32"), refusal("HOME_USERPROFILE_MISMATCH"));
      assert.deepEqual(mismatched, { HOME: root, USERPROFILE: second });
      assert.equal(process.env.HOME, originalProcessHome);
      assert.deepEqual((await readdir(root)).sort(), ["dangling", "file", "inaccessible", "second"]);
    } finally { await chmod(inaccessible, 0o700); }
  });
});

void test("Windows home selection rejects distinct file IDs that round to the same number", async (context) => {
  await sandbox(async (root) => {
    const second = join(root, "second");
    await mkdir(second);
    const originalStat = fs.stat;
    const statMock = context.mock.method(fs, "stat", async (path: PathLike, options?: { bigint?: boolean }) => {
      const inode = path === root ? 6917529027654773621n : 6917529027654773622n;
      if (options?.bigint) return Object.assign(await originalStat(path, { bigint: true }), { ino: inode });
      return Object.assign(await originalStat(path), { ino: Number(inode) });
    });
    syncBuiltinESMExports();
    context.after(() => {
      statMock.mock.restore();
      syncBuiltinESMExports();
    });
    await assert.rejects(preflightCorpusHome({ HOME: root, USERPROFILE: second }, "win32"), refusal("HOME_USERPROFILE_MISMATCH"));
  });
});

void test("Windows aliases and a single supplied home normalize the supplied environment and children", async () => {
  await sandbox(async (root) => {
    const originalHome = process.env.HOME;
    const originalProfile = process.env.USERPROFILE;
    const alias = join(root, "alias");
    await linkDirectory(root, alias);
    let childEnvironment: NodeJS.ProcessEnv | undefined;
    for (const environment of [{ HOME: root }, { USERPROFILE: root }, { HOME: alias, USERPROFILE: root }]) {
      await preflightCorpusHome(environment, "win32");
      assert.equal(environment.HOME, root);
      assert.equal(environment.USERPROFILE, root);
      assert.equal(process.env.HOME, process.platform === "win32" ? root : originalHome);
      assert.equal(process.env.USERPROFILE, process.platform === "win32" ? root : originalProfile);
      childEnvironment = environment;
    }
    assert.ok(childEnvironment);
    const child = spawn(process.execPath, ["-e", "process.stdout.write(JSON.stringify([process.env.HOME,process.env.USERPROFILE,require('node:os').homedir()]))"], { stdio: ["ignore", "pipe", "pipe"], env: process.platform === "win32" ? undefined : { ...process.env, ...childEnvironment }, windowsHide: true });
    let output = "";
    let diagnostic = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { diagnostic += chunk.toString(); });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (code !== 0) reject(new Error(`child exited ${code}: ${diagnostic}`));
        else resolve();
      });
    });
    assert.deepEqual(JSON.parse(output), [root, root, root]);
    await preflightCorpusHome({ HOME: root, USERPROFILE: root }, "win32");
    assert.deepEqual(await readdir(root), ["alias"]);
  });
});

void test("Darwin leaves HOME alone unless a lock override requires its identity", async () => {
  await sandbox(async (root) => {
    const original = process.env.HOME;
    for (const home of [undefined, "", "relative", root]) {
      const environment = { HOME: home };
      await preflightCorpusHome(environment, "darwin");
      assert.equal(environment.HOME, home);
      assert.equal(process.env.HOME, original);
    }
    await assert.rejects(preflightCorpusHome({ CAIRN_CORPUS_WRITE_LOCK_DB: join(root, "lock.db") }, "darwin"), refusal("HOME_UNAVAILABLE"));
    await assert.rejects(preflightCorpusHome({ HOME: "", CAIRN_CORPUS_WRITE_LOCK_DB: join(root, "lock.db") }, "darwin"), refusal("HOME_INVALID"));
  });
});

void test("lock override permits only the default real parent identity and rejects unsafe paths", async (context) => {
  await sandbox(async (root) => {
    const originalProcessLock = process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
    const expected = join(root, ".local", "state", "cairn", "corpus-write-lock.db");
    const alias = join(root, "alias");
    await linkDirectory(root, alias);
    for (const override of [expected, join(alias, ".local", "state", "cairn", "corpus-write-lock.db")]) {
      const environment = { HOME: alias, CAIRN_CORPUS_WRITE_LOCK_DB: override };
      await preflightCorpusHome(environment, "darwin");
      assert.equal(environment.HOME, alias);
      assert.equal(environment.CAIRN_CORPUS_WRITE_LOCK_DB, expected);
      assert.equal(process.env.CAIRN_CORPUS_WRITE_LOCK_DB, process.platform === "darwin" ? expected : originalProcessLock);
    }
    assert.deepEqual(await readdir(root), ["alias"]);
    for (const override of ["", " ", "relative.db", `${root}\0bad`, join(root, "other.db")]) {
      await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: override }, "linux"), (error) => refusal("CORPUS_WRITE_LOCK_OVERRIDE")(error) && (error as Error).message.includes("unset CAIRN_CORPUS_WRITE_LOCK_DB"));
    }
    await mkdir(join(root, ".local", "state", "cairn"), { recursive: true });
    await linkDirectory(join(root, "missing"), expected);
    await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin"), refusal("CORPUS_WRITE_LOCK_OVERRIDE"));
    await rm(expected);
    await context.test("a symlink to a real file is refused", { skip: fileSymlinkSkip }, async () => {
      await writeFile(join(root, "target"), "data");
      await symlink(join(root, "target"), expected);
      await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin"), refusal("CORPUS_WRITE_LOCK_OVERRIDE"));
      await rm(expected);
    });
    await mkdir(expected);
    await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin"), refusal("CORPUS_WRITE_LOCK_OVERRIDE"));
    await rm(expected, { recursive: true });
    await writeFile(expected, "database");
    await preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin");
    await rm(join(root, ".local"), { recursive: true });
    await mkdir(join(root, ".local"));
    await rm(join(root, ".local"), { recursive: true });
    await linkDirectory(join(root, "missing"), join(root, ".local"));
    await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin"), refusal("CORPUS_WRITE_LOCK_OVERRIDE"));
    await rm(join(root, ".local"));
    await writeFile(join(root, ".local"), "not a directory");
    await assert.rejects(preflightCorpusHome({ HOME: root, CAIRN_CORPUS_WRITE_LOCK_DB: expected }, "darwin"), refusal("CORPUS_WRITE_LOCK_OVERRIDE"));
  });
});

void test("native preflight applies the normalized lock to the supplied and process environments", async () => {
  await sandbox(async (root) => {
    const originalHome = process.env.HOME;
    const originalProfile = process.env.USERPROFILE;
    const alias = join(root, "alias");
    await linkDirectory(root, alias);
    const expectedLock = join(root, ".local", "state", "cairn", "corpus-write-lock.db");
    const environment: NodeJS.ProcessEnv = { HOME: alias, CAIRN_CORPUS_WRITE_LOCK_DB: join(alias, ".local", "state", "cairn", "corpus-write-lock.db") };
    await preflightCorpusHome(environment, process.platform);
    assert.equal(environment.CAIRN_CORPUS_WRITE_LOCK_DB, expectedLock);
    assert.equal(process.env.CAIRN_CORPUS_WRITE_LOCK_DB, expectedLock);
    assert.equal(environment.HOME, process.platform === "win32" ? root : alias);
    assert.equal(environment.USERPROFILE, process.platform === "win32" ? root : undefined);
    assert.equal(process.env.HOME, process.platform === "win32" ? root : originalHome);
    assert.equal(process.env.USERPROFILE, process.platform === "win32" ? root : originalProfile);
    assert.deepEqual(await readdir(root), ["alias"]);
  });
});
