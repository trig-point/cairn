import assert from "node:assert/strict";
import filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";

const nativeLstat = filesystem.lstat.bind(filesystem);
let nativeReads = 0;
mock.method(filesystem, "lstat", (...argumentsList: Parameters<typeof nativeLstat>) => {
  nativeReads += 1;
  return nativeLstat(...argumentsList);
});
const { registerDarwinFixtureDirectory } = await import("../../../test-support/darwin-file-fixtures.mts");
const parent = await filesystem.mkdtemp(join(tmpdir(), "cairn-fixture-stat-"));
after(async () => filesystem.rm(parent, { recursive: true, force: true }));
const directory = join(parent, "fixture");
await filesystem.mkdir(directory, { mode: 0o700 });
await registerDarwinFixtureDirectory(directory);
const file = join(directory, "file");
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
