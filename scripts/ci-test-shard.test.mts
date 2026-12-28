import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyShardLine, macosNightlyShards, readTestShard, reportsEmptyShard, selectShardFiles, shardProblems } from "./ci-test-shard.mts";

void test("an unset shard runs every file, and a malformed one refuses and names the variable", () => {
  assert.equal(readTestShard({}), undefined);
  assert.equal(readTestShard({ CAIRN_TEST_SHARD: "" }), undefined);
  assert.deepEqual(readTestShard({ CAIRN_TEST_SHARD: "2/6" }), { index: 2, total: 6 });
  for (const value of ["0/3", "4/3", "1/0", "2", "a/b", "1/3 ", "-1/3"]) {
    assert.throws(() => readTestShard({ CAIRN_TEST_SHARD: value }), /CAIRN_TEST_SHARD must be index\/total/u, value);
  }
});

void test("every file lands in exactly one shard, and sorted neighbours land in different shards", () => {
  const files = ["c.test.mts", "a.test.mts", "e.test.mts", "b.test.mts", "d.test.mts"];
  const shards = [1, 2, 3].map((index) => selectShardFiles(files, { index, total: 3 }));
  assert.deepEqual(shards, [["a.test.mts", "d.test.mts"], ["b.test.mts", "e.test.mts"], ["c.test.mts"]]);
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  assert.deepEqual(selectShardFiles(["only.test.mts"], { index: 2, total: 3 }), []);
});

void test("only the runner's own whole line reports an empty shard", () => {
  assert.equal(emptyShardLine({ index: 2, total: 6 }), "CAIRN_TEST_SHARD_EMPTY 2/6");
  assert.equal(reportsEmptyShard("$ node run\nCAIRN_TEST_SHARD_EMPTY 2/6\r\n"), true);
  assert.equal(reportsEmptyShard("echo CAIRN_TEST_SHARD_EMPTY 2/6\n"), false);
  assert.equal(reportsEmptyShard("CAIRN_TEST_SHARD_EMPTY 2/6 trailing\n"), false);
  assert.equal(reportsEmptyShard("CAIRN_TEST_SHARD_EMPTY\n"), false);
});

void test("only the macOS Nightly splits the cli package's tests, and never a job that already runs one shard", () => {
  const nightly = { CAIRN_TEST_SELECTION: "nightly" };
  assert.deepEqual(macosNightlyShards("@cairn/cli", "test", nightly, "darwin"), [{ index: 1, total: 2 }, { index: 2, total: 2 }]);
  assert.deepEqual(macosNightlyShards("@cairn/sidecar", "test", nightly, "darwin"), []);
  assert.deepEqual(macosNightlyShards("@cairn/cli", "typecheck", nightly, "darwin"), []);
  assert.deepEqual(macosNightlyShards("@cairn/cli", "test", nightly, "win32"), []);
  assert.deepEqual(macosNightlyShards("@cairn/cli", "test", { CAIRN_TEST_SELECTION: "pr" }, "darwin"), []);
  assert.deepEqual(macosNightlyShards("@cairn/cli", "test", { ...nightly, CAIRN_TEST_SHARD: "1/3" }, "darwin"), []);
});

void test("a file that finished in no shard or in two, a shard without files, and an unread list are each named", () => {
  assert.deepEqual(shardProblems(["a", "b"], [["a"], ["b"]]), []);
  assert.deepEqual(shardProblems(["a", "b", "c"], [["a"], ["b"]]), ["c finished in no part"]);
  assert.deepEqual(shardProblems(["a", "b"], [["a", "b"], ["b"]]), ["b finished more than once, in parts 1 and 2"]);
  assert.deepEqual(shardProblems(["a"], [["a"], []]), ["part 2 finished no test file"]);
  assert.deepEqual(shardProblems(["a", "b"], [["a"], undefined]), ["the list of files that part 2 finished could not be read"]);
});
