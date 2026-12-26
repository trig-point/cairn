import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readBootstrapUrl, readReleaseBuild, releaseReadsRegistryV2 } from "../src/config.ts";
import { RELEASE_BUILD_UNKNOWN } from "../src/fleet.ts";

const IDENTITY = { GIT_AUTHOR_NAME: "Cairn Test", GIT_AUTHOR_EMAIL: "cairn-test", GIT_COMMITTER_NAME: "Cairn Test", GIT_COMMITTER_EMAIL: "cairn-test" };

function git(checkout: string, ...argumentsList: string[]): string {
  return execFileSync("git", ["-C", checkout, ...argumentsList],
    { encoding: "utf8", env: { ...process.env, ...IDENTITY }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
}

function commit(checkout: string, message: string): string {
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(checkout, "rev-parse", "HEAD");
}

/** A git checkout of a workspace whose stamp the bootstrap would write; it never commits the stamp. */
function checkout(context: TestContext): { root: string; read: () => string; stamp: (build: string) => void; warnings: string[] } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-release-head-")));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  git(root, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  git(root, "add", "pnpm-workspace.yaml");
  commit(root, "initial");
  const moduleDirectory = join(root, "packages", "connector", "dist");
  mkdirSync(moduleDirectory, { recursive: true });
  const warnings: string[] = [];
  return {
    root,
    warnings,
    read: () => readReleaseBuild(moduleDirectory, (message) => warnings.push(message)),
    stamp: (build) => { writeFileSync(join(root, "SOURCE_SHA.txt"), `${build}\n`); },
  };
}

void test("a stamp in a checkout with a detached HEAD holds only while HEAD is the stamped commit", (context) => {
  const { root, read, stamp, warnings } = checkout(context);
  const installed = commit(root, "the installed commit");
  git(root, "checkout", "--quiet", "--detach", installed);
  stamp(installed);
  assert.equal(read(), installed);
  assert.deepEqual(warnings, []);

  // A hand checkout after the bootstrap leaves the stamp naming the old commit.
  const moved = commit(root, "checked out by hand");
  assert.equal(read(), RELEASE_BUILD_UNKNOWN);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", new RegExp(`names ${installed} but .* is at ${moved}`, "u"));
});

void test("a stamp in a checkout on a branch reads the branch's commit from packed refs", (context) => {
  const { root, read, stamp, warnings } = checkout(context);
  const installed = commit(root, "the installed commit");
  git(root, "pack-refs", "--all", "--prune");
  stamp(installed);
  assert.equal(read(), installed);
  assert.deepEqual(warnings, []);

  // A hand pull moves the branch, so the stamp is no longer this checkout's release.
  commit(root, "pulled by hand");
  git(root, "pack-refs", "--all", "--prune");
  assert.equal(read(), RELEASE_BUILD_UNKNOWN);
  assert.equal(warnings.length, 1);
});

void test("a stamp in a linked worktree follows the gitdir file to that worktree's HEAD", (context) => {
  const { root } = checkout(context);
  const linked = join(realpathSync(mkdtempSync(join(tmpdir(), "cairn-release-linked-"))), "linked");
  context.after(() => { rmSync(join(linked, ".."), { recursive: true, force: true }); });
  git(root, "worktree", "add", "--quiet", "-b", "release", linked);
  const installed = commit(linked, "the installed commit");
  git(root, "pack-refs", "--all", "--prune");
  const warnings: string[] = [];
  const read = (): string => readReleaseBuild(join(linked, "packages", "connector", "dist"), (message) => warnings.push(message));
  writeFileSync(join(linked, "SOURCE_SHA.txt"), `${installed}\n`);
  assert.equal(read(), installed);
  assert.deepEqual(warnings, []);

  commit(linked, "checked out by hand");
  assert.equal(read(), RELEASE_BUILD_UNKNOWN);
  assert.equal(warnings.length, 1);
});

void test("a release reads the v2 fleet store as a host only when its sidecar stamp says so", (context) => {
  const release = checkout(context);
  const head = git(release.root, "rev-parse", "HEAD");
  release.stamp(head);
  for (const [sidecar, reads] of [[[], false], [["registry-v2"], true]] as const) {
    writeFileSync(join(release.root, "BUILD_CAPABILITIES.json"), JSON.stringify({ build: head, relay: ["registry-v2"], sidecar }));
    assert.equal(releaseReadsRegistryV2(release.root, "relay"), true);
    assert.equal(releaseReadsRegistryV2(release.root, "host"), reads);
  }
});

void test("a release names its installer's address only for its own exact build and only as a plain https address", (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-release-address-"));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  const build = "a".repeat(40);
  const extension = [".tar", "gz"].join(".");
  const address = `https://downloads/builds/cairn-bootstrap-${build}${extension}`;
  const warnings: string[] = [];
  const read = (asked = build) => readBootstrapUrl(root, asked, (message) => warnings.push(message));
  const stamp = (text: string) => writeFileSync(join(root, "BOOTSTRAP_URL.txt"), text);
  assert.equal(read(), undefined, "no stamp");
  stamp(`${address}\n`);
  assert.equal(read(), address);
  assert.equal(read("unknown"), undefined, "a checkout's build is unknown");
  assert.deepEqual(warnings, []);
  const refused = ["\n", address.replaceAll("a".repeat(40), "b".repeat(40)), address.replace("https:", "http:"),
    `https://downloads/x-${build}./cairn-bootstrap-${"b".repeat(40)}${extension}`, `https://x/'; calc; '-${build}${extension}`];
  for (const text of refused) {
    stamp(text);
    assert.equal(read(), undefined, text);
  }
  assert.equal(warnings.length, refused.length);
});
