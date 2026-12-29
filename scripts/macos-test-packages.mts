import { spawnSync } from "node:child_process";
import { changedPaths, ciEvent, isQueuePush, readPackages, selectPlatforms, type WorkspacePackage } from "./ci-package-selection.mts";

function platformPaths(environment: NodeJS.ProcessEnv): string[] | null {
  const base = environment.TURBO_SCM_BASE;
  if (base !== undefined) {
    if (!/^[0-9a-f]{40}$/u.test(base)) return null;
    // Git only needs the two trees for the diff, even when this checkout has one commit.
    const fetched = spawnSync("git", ["fetch", "--no-tags", "--depth=1", "origin", base], { stdio: "inherit", windowsHide: true });
    if (fetched.status !== 0) return null;
    return changedPaths(process.cwd(), undefined, base);
  }
  // The checkout holds one commit, so the merge commit's first parent has to be fetched; a failed fetch leaves the diff unreadable.
  if (environment.GITHUB_SHA) spawnSync("git", ["fetch", "--no-tags", "--depth=2", "origin", environment.GITHUB_SHA], { stdio: "inherit", windowsHide: true });
  return changedPaths(process.cwd(), environment.GITHUB_EVENT_NAME);
}

/** The macOS diff selects changed packages and starts with those that triggered the job. */
export function macosTestPackages(
  selected: readonly string[],
  task: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  readPaths: () => string[] | null = () => platformPaths(environment),
  readWorkspace: () => WorkspacePackage[] = () => readPackages(process.cwd()),
): readonly string[] {
  if (task !== "test" || platform !== "darwin" || (environment.GITHUB_EVENT_NAME !== "pull_request" && !isQueuePush(ciEvent(environment))) || environment.CAIRN_TEST_SELECTION !== "pr") return selected;
  if (environment.TURBO_SCM_BASE === "") return selected;
  const paths = readPaths();
  if (paths === null) {
    const change = environment.GITHUB_EVENT_NAME === "pull_request" ? "this pull request" : "the queue bundle";
    throw new Error(`Cannot read the files ${change} changed, so macOS cannot choose which packages to test`);
  }
  const workspace = readWorkspace();
  const changed = selected.flatMap(name => {
    const directory = workspace.find(entry => entry.name === name)?.directory;
    const own = paths.filter(path => path.startsWith(`${String(directory)}/`));
    return own.length > 0 ? [{ name, trigger: selectPlatforms(own).macos }] : [];
  });
  return changed.sort((left, right) => Number(right.trigger) - Number(left.trigger)).map(entry => entry.name);
}
