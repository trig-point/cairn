import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkRunTrust } from "../src/trust/muse-trust.ts";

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

void test("waiting Muse launch requires existing trust for the exact workspace", async context => {
  const sandbox = await makeSandbox(context);
  const folder = join(sandbox.spawnRoot, "worktree");
  const museTrustFile = join(sandbox.root, "trust.json");
  await mkdir(folder);
  const readTrust = () => checkRunTrust({ kind: "muse", workingDirectory: folder, spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home, museTrustFile });
  assert.equal(await readTrust(), "outside-spawn-root");
  const cases = [
    { schema_version: 1, projects: { [folder]: { decision: "trusted" } }, expected: "already-trusted" },
    { schema_version: 1, projects: { [sandbox.spawnRoot]: { decision: "trusted" } }, expected: "outside-spawn-root" },
    { schema_version: 1, projects: { [folder]: { decision: "denied" } }, expected: "outside-spawn-root" },
    { schema_version: 2, projects: { [folder]: { decision: "trusted" } }, expected: "failed" },
  ] as const;
  for (const { expected, ...record } of cases) {
    const contents = JSON.stringify(record);
    await writeFile(museTrustFile, contents);
    assert.equal(await readTrust(), expected);
    assert.equal(await readFile(museTrustFile, "utf8"), contents);
  }
});

void test("muse trust is seeded for directories strictly inside spawnRoot", async (context) => {
  const sandbox = await makeSandbox(context);
  const directChild = join(sandbox.spawnRoot, "project");
  const nestedWorktree = join(sandbox.spawnRoot, "worktrees", "lane-a");
  await mkdir(directChild, { recursive: true });
  await mkdir(nestedWorktree, { recursive: true });

  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: directChild,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "seeded");
  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: nestedWorktree,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "seeded");
});

void test("waiting Gemini reads existing trust for the exact folder even inside the spawn root", async context => {
  const sandbox = await makeSandbox(context);
  const folder = join(sandbox.spawnRoot, "worktree");
  const settings = join(sandbox.home, ".gemini", "antigravity-cli", "settings.json");
  await mkdir(folder);
  await mkdir(dirname(settings), { recursive: true });
  const check = (workingDirectory = folder) => checkRunTrust({ kind: "gemini", workingDirectory, spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home, readTrusted: true, checkOnly: true });
  assert.equal(await check(), "outside-spawn-root");
  assert.equal(await check(sandbox.home), "outside-spawn-root");
  await writeFile(settings, JSON.stringify({ trustedWorkspaces: [sandbox.spawnRoot] }));
  assert.equal(await check(), "outside-spawn-root");
  const contents = JSON.stringify({ trustedWorkspaces: [folder, sandbox.home] });
  await writeFile(settings, contents);
  assert.equal(await check(), "already-trusted");
  assert.equal(await check(sandbox.home), "already-trusted");
  assert.equal(await readFile(settings, "utf8"), contents);
  await writeFile(settings, "{}");
  assert.equal(await check(), "outside-spawn-root");
  await writeFile(settings, "{");
  await assert.rejects(check(), SyntaxError);
  await assert.rejects(check(sandbox.home), SyntaxError);
});

void test("muse trust refuses exact spawnRoot, outside paths, missing spawnRoot, and home ancestors", async (context) => {
  const sandbox = await makeSandbox(context);

  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: sandbox.spawnRoot,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: sandbox.outside,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: join(sandbox.spawnRoot, "project"),
    spawnRoot: undefined,
    homeDirectory: sandbox.home,
  }), "outside-spawn-root");
  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: sandbox.home,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "not-applicable");
  assert.equal(await checkRunTrust({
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

  assert.equal(await checkRunTrust({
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

  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: join(sandbox.spawnRoot, "missing-dir"),
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "failed");
  assert.equal(await checkRunTrust({
    kind: "muse",
    workingDirectory: filePath,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "failed");
  assert.equal(await checkRunTrust({
    kind: "codex",
    workingDirectory: sandbox.spawnRoot,
    spawnRoot: sandbox.spawnRoot,
    homeDirectory: sandbox.home,
  }), "not-applicable");
});

void test("gemini trust is per run inside spawnRoot, and outside it only agy's own exact entry counts", async (context) => {
  const sandbox = await makeSandbox(context);
  const inside = join(sandbox.spawnRoot, "project");
  const listed = join(sandbox.outside, "listed");
  const child = join(listed, "child");
  await mkdir(inside, { recursive: true });
  await mkdir(child, { recursive: true });
  const configuration = join(sandbox.home, ".gemini", "antigravity-cli", "settings.json");
  const check = (workingDirectory: string, readTrusted?: true) => checkRunTrust({
    kind: "gemini", workingDirectory, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home, readTrusted,
  });

  assert.equal(await check(inside), "seeded");
  assert.equal(await check(listed, true), "outside-spawn-root");
  await mkdir(dirname(configuration), { recursive: true });
  const contents = JSON.stringify({ trustedWorkspaces: [listed] });
  await writeFile(configuration, contents, "utf8");
  assert.equal(await check(listed, true), "already-trusted");
  assert.equal(await check(listed), "outside-spawn-root");
  assert.equal(await check(child, true), "outside-spawn-root");
  await writeFile(configuration, "{ not json", "utf8");
  await assert.rejects(check(listed, true), SyntaxError);
  assert.equal(await check(inside), "seeded");
  assert.equal(await readFile(configuration, "utf8"), "{ not json");
});

void test("gemini trust honors an exact saved entry for home or above and refuses unlisted ones", async (context) => {
  const sandbox = await makeSandbox(context);
  const configuration = join(sandbox.home, ".gemini", "antigravity-cli", "settings.json");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.home, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "not-applicable");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.root, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "not-applicable");
  await mkdir(dirname(configuration), { recursive: true });
  await writeFile(configuration, JSON.stringify({ trustedWorkspaces: [sandbox.root] }), "utf8");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.root, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "already-trusted");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.root, spawnRoot: undefined, homeDirectory: sandbox.home, readTrusted: true,
  }), "already-trusted");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.home, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "not-applicable");
  await writeFile(configuration, JSON.stringify({ trustedWorkspaces: [sandbox.home, sandbox.root] }), "utf8");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.home, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "already-trusted");
  assert.equal(await checkRunTrust({
    kind: "gemini", workingDirectory: sandbox.home, spawnRoot: undefined, homeDirectory: sandbox.home, readTrusted: true,
  }), "already-trusted");
  assert.equal(await checkRunTrust({
    kind: "muse", workingDirectory: sandbox.home, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "not-applicable");
  assert.equal(await checkRunTrust({
    kind: "muse", workingDirectory: sandbox.root, spawnRoot: sandbox.spawnRoot, homeDirectory: sandbox.home,
  }), "not-applicable");
});
