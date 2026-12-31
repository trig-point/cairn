import assert from "node:assert/strict";
import filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";

const nativeLstat = filesystem.lstat.bind(filesystem);
let nativeReads = 0;
let fixtureFile: string | undefined;
let unsafeIdentity: "inode" | "device" | undefined;
mock.method(filesystem, "lstat", async (...argumentsList: Parameters<typeof nativeLstat>) => {
  nativeReads += 1;
  const metadata = await nativeLstat(...argumentsList);
  if (argumentsList[0] !== fixtureFile) return metadata;
  const inode = typeof metadata.ino === "bigint" ? 42n : unsafeIdentity === "inode" ? Number.MAX_SAFE_INTEGER + 1 : 42;
  const device = typeof metadata.dev === "number" && unsafeIdentity === "device" ? Number.MAX_SAFE_INTEGER + 1 : metadata.dev;
  const mode = typeof metadata.mode === "number" && unsafeIdentity !== undefined ? (metadata.mode & ~0o777) | 0o666 : metadata.mode;
  return Object.assign(Object.create(metadata) as typeof metadata, { ino: inode, dev: device, mode });
});
const { registerDarwinFixtureDirectory, unregisterDarwinFixtureDirectory } = await import("../../../test-support/darwin-file-fixtures.mts");
const parent = await filesystem.mkdtemp(join(tmpdir(), "cairn-fixture-stat-"));
after(async () => filesystem.rm(parent, { recursive: true, force: true }));
const directory = join(parent, "fixture");
await filesystem.mkdir(directory, { mode: 0o700 });
await registerDarwinFixtureDirectory(directory);
const file = join(directory, "file");
fixtureFile = file;
await filesystem.writeFile(file, "fixture\n", { mode: 0o600 });

void test("Darwin fixtures read outside paths once", async () => {
  const before = nativeReads;
  await filesystem.lstat(parent);
  assert.equal(nativeReads - before, 1);
});

void test("Darwin fixtures read bigint identities once and preserve the mode", async () => {
  const before = nativeReads;
  const metadata = await filesystem.lstat(file, { bigint: true });
  assert.equal(nativeReads - before, 1);
  assert.equal(metadata.mode & 0o777n, 0o600n);
});

void test("Darwin fixtures read safe numeric identities once and preserve the mode", async () => {
  const before = nativeReads;
  const metadata = await filesystem.lstat(file);
  assert.equal(nativeReads - before, 1);
  assert.equal(metadata.mode & 0o777, 0o600);
});

void test("Darwin fixtures use bigint for unsafe numeric identities", async () => {
  try {
    for (const variant of ["inode", "device"] as const) {
      unsafeIdentity = variant;
      const before = nativeReads;
      const metadata = await filesystem.lstat(file);
      if (process.platform === "win32") assert.equal(metadata.mode & 0o777, 0o600, variant);
      assert.equal(nativeReads - before, process.platform === "win32" ? 2 : 1, variant);
    }
  } finally { unsafeIdentity = undefined; }
});

void test("Darwin fixtures forget removed directories", async () => {
  await filesystem.rm(directory, { recursive: true, force: true });
  unregisterDarwinFixtureDirectory(directory);
  await filesystem.mkdir(directory);
  await filesystem.writeFile(file, "replacement\n");
  unsafeIdentity = "inode";
  try {
    const before = nativeReads;
    await filesystem.lstat(file);
    assert.equal(nativeReads - before, 1);
  } finally { unsafeIdentity = undefined; }
});

void test("Darwin fixtures keep other registrations for the same directory", async () => {
  const shared = join(parent, "shared");
  await filesystem.mkdir(shared);
  await registerDarwinFixtureDirectory(shared);
  await registerDarwinFixtureDirectory(shared, { requireDeclaredMode: true });
  fixtureFile = join(shared, "file");
  await filesystem.writeFile(fixtureFile, "fixture\n", { mode: 0o600 });
  unsafeIdentity = "inode";
  try {
    unregisterDarwinFixtureDirectory(shared);
    let before = nativeReads;
    const metadata = await filesystem.lstat(fixtureFile);
    if (process.platform === "win32") assert.equal(metadata.mode & 0o777, 0o600);
    assert.equal(nativeReads - before, process.platform === "win32" ? 2 : 1);
    unregisterDarwinFixtureDirectory(shared);
    before = nativeReads;
    await filesystem.lstat(fixtureFile);
    assert.equal(nativeReads - before, 1);
  } finally { unsafeIdentity = undefined; fixtureFile = file; }
});

void test("Darwin fixtures reject unknown directory cleanup on Windows", () => {
  const cleanup = () => unregisterDarwinFixtureDirectory(join(parent, "missing"));
  if (process.platform === "win32") assert.throws(cleanup, /directory was not registered/u);
  else assert.doesNotThrow(cleanup);
});
