/** One CI shard of the package test files, from CAIRN_TEST_SHARD ("index/total", 1-based). */
export type TestShard = Readonly<{ index: number; total: number }>;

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

/** Packages that outgrew the macOS Nightly's limit for one run, with the number of shards that run one after the other. */
const MACOS_NIGHTLY_SHARDS: ReadonlyMap<string, number> = new Map([["@cairn/cli", 2]]);

/** Empty when the package runs in one go. A job that already runs one shard is never split again. */
export function macosNightlyShards(packageName: string, task: string, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): TestShard[] {
  if (task !== "test" || platform !== "darwin" || environment.CAIRN_TEST_SELECTION !== "nightly" || readTestShard(environment) !== undefined) return [];
  const total = MACOS_NIGHTLY_SHARDS.get(packageName) ?? 0;
  return Array.from({ length: total }, (_unused, position) => ({ index: position + 1, total }));
}

/** Why the shards of one run are not known to have finished every expected file exactly once; empty when they did. An undefined list could not be read. */
export function shardProblems(expected: readonly string[], finished: readonly (readonly string[] | undefined)[]): string[] {
  const unread = finished.flatMap((files, position) => files === undefined ? [`the list of files that part ${String(position + 1)} finished could not be read`] : []);
  if (unread.length > 0) return unread;
  const lists = finished.map((files) => files ?? []);
  const empty = lists.flatMap((files, position) => files.length === 0 ? [`part ${String(position + 1)} finished no test file`] : []);
  const misplaced = expected.flatMap((file) => {
    const parts = lists.flatMap((files, position) => files.filter((name) => name === file).map(() => String(position + 1)));
    if (parts.length === 1) return [];
    return [parts.length === 0 ? `${file} finished in no part` : `${file} finished more than once, in parts ${parts.join(" and ")}`];
  });
  return [...empty, ...misplaced];
}
