import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkMuseTrust } from "../src/index.ts";

type Sandbox = Readonly<{
  root: string;
  home: string;
  spawnRoot: string;
  outside: string;
}>;

async function makeSandbox(context: test.TestContext): Promise<Sandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-muse-trust-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const spawnRoot = join(home, "spawn");
  const outside = join(root, "outside");
  await mkdir(spawnRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  return { root, home, spawnRoot, outside };
}

void test("muse trust is seeded for directories strictly inside spawnRoot", async (context) => {
  const sandbox = await makeSandbox(context);
  const directChild = join(sandbox.spawnRoot, "project");
  const nestedWorktree = join(sandbox.spawnRoot, "worktrees", "lane-a");
  await mkdir(directChild, { recursive: true });
  await mkdir(nestedWorktree, { recursive: true });

  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: directChild,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "seeded");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: nestedWorktree,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "seeded");
});

void test("muse trust refuses exact spawnRoot, outside paths, missing spawnRoot, and home ancestors", async (context) => {
  const sandbox = await makeSandbox(context);

  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: sandbox.spawnRoot,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: sandbox.outside,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: join(sandbox.spawnRoot, "project"),
    spawnRoot: undefined,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: sandbox.home,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "not-applicable");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: dirname(sandbox.home),
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "not-applicable");
});

void test("muse trust refuses a symlink inside spawnRoot whose real target escapes spawnRoot", async (context) => {
  const sandbox = await makeSandbox(context);
  const escapeLink = join(sandbox.spawnRoot, "escape-link");
  await symlink(sandbox.outside, escapeLink, process.platform === "win32" ? "junction" : "dir");

  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: escapeLink,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
});

void test("muse trust fails closed for missing or non-directory paths and ignores other kinds", async (context) => {
  const sandbox = await makeSandbox(context);
  const filePath = join(sandbox.spawnRoot, "plain-file.txt");
  await writeFile(filePath, "hello\n", "utf8");

  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: join(sandbox.spawnRoot, "missing-dir"),
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "failed");
  assert.equal(await checkMuseTrust({
    kind: "muse",
    workingDirectory: filePath,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "failed");
  assert.equal(await checkMuseTrust({
    kind: "codex",
    workingDirectory: sandbox.spawnRoot,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "not-applicable");
});
