/** One CI shard of the package test files, from CAIRN_TEST_SHARD ("index/total", 1-based). */
type TestShard = Readonly<{ index: number; total: number }>;

/** Written beside the coverage reports by a sharded test step, which the check cannot otherwise tell from a whole run. */
export const SHARDED_MARKER = "test-shard.txt";

/** Printed by run-package-tests when a shard holds none of a package's files; package-task-report counts it as a pass. */
const EMPTY_SHARD_PREFIX = "CAIRN_TEST_SHARD_EMPTY";

/** Unset or empty means no sharding; a malformed value refuses rather than running every file. */
export function readTestShard(environment: NodeJS.ProcessEnv = process.env): TestShard | undefined {
  const value = environment.CAIRN_TEST_SHARD;
  if (value === undefined || value === "") return undefined;
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
  if (match === null || Number(match[1]) > Number(match[2])) throw new Error(`CAIRN_TEST_SHARD must be index/total with 1 <= index <= total, got "${value}"`);
  return { index: Number(match[1]), total: Number(match[2]) };
}

export function formatTestShard(shard: TestShard): string {
  return `${String(shard.index)}/${String(shard.total)}`;
}

/** Round-robin over the sorted list, so alphabetically clustered heavy files spread across shards. */
export function selectShardFiles(files: readonly string[], shard: TestShard): string[] {
  return [...files].sort().filter((_file, position) => position % shard.total === shard.index - 1);
}

export function emptyShardLine(shard: TestShard): string {
  return `${EMPTY_SHARD_PREFIX} ${formatTestShard(shard)}`;
}

/** True only for a whole output line in the exact form emptyShardLine writes. */
export function reportsEmptyShard(output: string): boolean {
  return new RegExp(`^${EMPTY_SHARD_PREFIX} [1-9]\\d*/[1-9]\\d*\\r?$`, "mu").test(output);
}
