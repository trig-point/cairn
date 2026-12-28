import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ESLint } from "eslint";
import { enablePushHook } from "./enable-push-hook.mts";
import { runCheck } from "./push-checks.mts";
import { lintFindings, untypedEngine } from "./push-lint.mts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// Stand-ins for the two checks: each says which files it got and reports one that holds its marker.
const fakeCheck = (name: string, marker: string) => `
import { existsSync, readFileSync } from "node:fs";
const files = readFileSync(0, "utf8").split("\\0").filter(Boolean);
process.stderr.write("");
if (existsSync("break-${name}")) throw new Error("${name} is broken");
const hits = files.filter((file) => existsSync(file) && readFileSync(file, "utf8").includes("${marker}"));
for (const file of hits) process.stdout.write(file + ":1: ${name}-rule\\n");
process.stdout.write("files read: " + files.filter((file) => !file.startsWith("skipped-by-${name}")).length + "\\n");
if (files.length > 0) (await import("node:fs")).appendFileSync("seen-${name}", files.join(",") + "\\n");
process.exitCode = hits.length > 0 ? 3 : 0;
`;

function repository(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "cairn push "));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const work = join(directory, "work");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "--quiet", "--bare", join(directory, "remote.git")], { windowsHide: true });
  execFileSync("git", ["init", "--quiet", work], { windowsHide: true });
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.invalid"], ["core.autocrlf", "false"]] as const) git("config", key, value);
  mkdirSync(join(work, ".githooks"));
  mkdirSync(join(work, "scripts"));
  for (const path of [".githooks/pre-push", "scripts/push-checks.mts", "scripts/main-module.mts"]) copyFileSync(join(root, path), join(work, path));
  execFileSync("git", ["update-index", "--add", "--chmod=+x", ".githooks/pre-push"], { cwd: work, windowsHide: true });
  writeFileSync(join(work, "scripts/push-lint.mts"), fakeCheck("eslint", "LINT-ERROR"));
  writeFileSync(join(work, "scripts/check-config-guard.mts"), fakeCheck("guard", "GUARD-HIT"));
  writeFileSync(join(work, "old.ts"), "old\n");
  execFileSync("git", ["add", "old.ts"], { cwd: work, windowsHide: true });
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
    git("add", "--", ".githooks", "scripts/*.mts", ...Object.keys(files));
    git("commit", "--quiet", "--allow-empty", "-m", "change");
  };
  commit({});
  git("remote", "add", "origin", join(directory, "remote.git"));
  git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  git("config", "core.hooksPath", ".githooks");
  const push = (...args: string[]) => {
    const run = spawnSync("git", ["push", "origin", ...(args.length > 0 ? args : ["HEAD:refs/heads/topic"])], { cwd: work, encoding: "utf8", windowsHide: true });
    return { status: run.status, output: run.stderr };
  };
  const seen = (name: string) => {
    try { return readFileSync(join(work, `seen-${name}`), "utf8").trim().split(","); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return { work, git, commit, push, seen };
}

for (const [name, marker] of [["eslint", "LINT-ERROR"], ["guard", "GUARD-HIT"]] as const) {
  void test(`a ${name} finding stops the push and names the file and the rule`, (context) => {
    const { commit, push } = repository(context);
    commit({ "new.ts": marker });
    const result = push();
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, new RegExp(`new\\.ts:1: ${name}-rule`, "u"));
  });
}

void test("a push of only text files skips ESLint and prints one line", (context) => {
  const { commit, push, seen } = repository(context);
  commit({ "notes.md": "words\n" });
  const result = push();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(seen("eslint"), []);
  assert.deepEqual(seen("guard"), ["notes.md"]);
  assert.equal(result.output.split("\n").filter((line) => line.startsWith("push checks passed: config guard (")).length, 1, result.output);
});

void test("a deleted file is not linted, and the guard still hears of it", (context) => {
  const { work, git, commit, push, seen } = repository(context);
  unlinkSync(join(work, "old.ts"));
  git("rm", "--quiet", "--cached", "old.ts");
  git("commit", "--quiet", "-m", "delete");
  commit({ "kept.ts": "fine\n" });
  writeFileSync(join(work, "kept.ts"), "edited since\n");
  const result = push();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(seen("eslint"), ["kept.ts"]);
  assert.deepEqual(seen("guard"), ["kept.ts", "old.ts"]);
  assert.match(result.output, /uncommitted changes: kept\.ts/u);
});

void test("a push that deletes a branch or carries no commit of its own says nothing", (context) => {
  const { push, seen } = repository(context);
  const same = push();
  const removal = push(":refs/heads/topic");
  for (const result of [same, removal]) {
    assert.equal(result.status, 0, result.output);
    assert.doesNotMatch(result.output, /push checks|NOT CHECKED/u);
  }
  assert.deepEqual(seen("guard"), []);
});

for (const [name, check, other] of [["eslint", "ESLint", "config guard"], ["guard", "config guard", "ESLint"]] as const) {
  void test(`a ${name} check that read none of the pushed files is not named as passed`, (context) => {
    const { commit, push } = repository(context);
    commit({ [`skipped-by-${name}.ts`]: "fine\n" });
    const result = push();
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, new RegExp(`^${check} read none of the pushed files$`, "mu"));
    assert.match(result.output, new RegExp(`^push checks passed: ${other} \\(`, "mu"));
  });
}

void test("a pushed file that is not in the working folder is named, with no passed line", (context) => {
  const { git, commit, push, seen } = repository(context);
  git("checkout", "--quiet", "-b", "other");
  commit({ "elsewhere.ts": "LINT-ERROR" });
  git("checkout", "--quiet", "-");
  const result = push("other");
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /NOT CHECKED: ESLint: not in the working folder: elsewhere\.ts/u);
  assert.match(result.output, /NOT CHECKED: config guard: not in the working folder: elsewhere\.ts/u);
  assert.doesNotMatch(result.output, /push checks passed/u);
  assert.deepEqual(seen("eslint"), []);
});

void test("two equal warnings beside an error still leave the error to stop the push", () => {
  const warning = { ruleId: "fixture/warning", severity: 1 as const, message: "same words", line: 1, column: 1 };
  const error = { ruleId: "fixture/error", severity: 2 as const, message: "broken", line: 3, column: 1 };
  const result = { filePath: resolve(root, "scripts/push-lint.mts"), messages: [warning, { ...warning, line: 2 }, error] };
  assert.ok(lintFindings([result as ESLint.LintResult], "HEAD").includes("scripts/push-lint.mts:3: fixture/error"));
});

void test("a check that cannot run says so and the push goes through", (context) => {
  const { work, commit, push } = repository(context);
  writeFileSync(join(work, "break-eslint"), "");
  commit({ "new.ts": "fine\n" });
  const result = push();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /NOT CHECKED: ESLint: Error: eslint is broken/u);
});

void test("without origin/main the push says it was not checked", (context) => {
  const { git, commit, push } = repository(context);
  git("update-ref", "-d", "refs/remotes/origin/main");
  commit({ "new.ts": "LINT-ERROR" });
  const result = push();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /NOT CHECKED: the changed files could not be read/u);
});

void test("a check still running at the ceiling is ended and reported", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-push-hang-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "hang.mts"), 'process.stdout.write("started\\n");\nsetInterval(() => {}, 1000);\n');
  const ceiling = new AbortController();
  const result = await runCheck(directory, { name: "ESLint", script: "hang.mts", files: [] }, "HEAD", ceiling.signal, () => ceiling.abort());
  assert.deepEqual(result, { name: "ESLint", findings: [], notChecked: "ESLint did not finish in time" });
});

void test("ESLint without types names a real error and asks for no built package", async () => {
  const results = await untypedEngine().lintText(
    'import { missing } from "@cairn/not-built";\nexport const value: any = missing.field();\n',
    { filePath: resolve(root, "scripts/push-lint.mts") },
  );
  assert.deepEqual(lintFindings(results, "HEAD"), ["scripts/push-lint.mts:2: @typescript-eslint/no-explicit-any"]);
});

void test("pnpm install switches the hook on, leaves another hooks path alone and never fails", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-enable-hook-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, ".githooks"));
  writeFileSync(join(directory, ".githooks/pre-push"), "");
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.match(scripts.prepare ?? "", /enablePushHook\(/u);
  const said: string[] = [];
  const hooksPath = () => spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], { cwd: directory, encoding: "utf8", windowsHide: true }).stdout.trim();
  // No git checkout here: an install from an archive.
  enablePushHook(directory, (line) => said.push(line));
  assert.equal(said.length, 1);
  execFileSync("git", ["init", "--quiet"], { cwd: directory, windowsHide: true });
  enablePushHook(directory, (line) => said.push(line));
  assert.equal(hooksPath(), ".githooks");
  execFileSync("git", ["config", "core.hooksPath", "mine"], { cwd: directory, windowsHide: true });
  enablePushHook(directory, (line) => said.push(line));
  assert.equal(hooksPath(), "mine");
  assert.equal(said.length, 2);
});

function installed(context: TestContext) {
  const { work, git } = repository(context);
  const said: string[] = [];
  const install = () => enablePushHook(work, (line) => said.push(line));
  const linked = join(dirname(work), "linked");
  git("worktree", "add", "--quiet", "-b", "linked", linked);
  const effective = () => git("-C", linked, "config", "--get", "core.hooksPath").trim();
  const config = () => readFileSync(join(work, ".git/config"), "utf8");
  return { work, linked, git, said, install, effective, config, file: join(work, ".git/cairn-push-hook.gitconfig") };
}

void test("after the install a full path written into the shared config changes nothing for a worktree", (context) => {
  const { work, linked, git, said, install, effective, config } = installed(context);
  install();
  for (const tree of [work, linked]) {
    git("config", "core.hooksPath", join(tree, ".githooks"));
    assert.equal(effective(), ".githooks");
    install();
    assert.doesNotMatch(config(), /hooksPath = .*work|hooksPath = .*linked/u);
  }
  assert.equal(said.length, 2);
  assert.match(said[0] ?? "", /full path; it is \.githooks again/u);
});

void test("a foreign hooks path wins after the next install, and a file that is not ours stays", (context) => {
  const { git, said, install, effective, file } = installed(context);
  install();
  git("config", "core.hooksPath", "mine");
  install();
  assert.equal(effective(), "mine");
  assert.equal(existsSync(file), false);
  writeFileSync(file, "# somebody else's\n");
  install();
  assert.equal(readFileSync(file, "utf8"), "# somebody else's\n");
  assert.deepEqual(said, Array(2).fill("Push checks are off: core.hooksPath is already set to something else."));
});

void test("a second install adds nothing, and an include that no longer wins is put right", (context) => {
  const { work, git, said, install, effective, config, file } = installed(context);
  install();
  const once = config();
  utimesSync(file, 0, 0);
  install();
  assert.equal(config(), once);
  assert.equal(statSync(file).mtimeMs, 0);
  const include = "[include]\n\tpath = cairn-push-hook.gitconfig\n";
  writeFileSync(join(work, ".git/config"), include + once.replace(include, "").replace("hooksPath = .githooks", `hooksPath = ${join(work, ".githooks").replaceAll("\\", "/")}`));
  install();
  git("config", "core.hooksPath", join(work, ".githooks"));
  assert.equal(effective(), ".githooks");
  assert.equal(git("config", "--get-all", "include.path"), "cairn-push-hook.gitconfig\n");
  assert.equal(said.length, 1);
});

void test("a failure in Git during the install only prints one line", (context) => {
  const { work, said, install } = installed(context);
  writeFileSync(join(work, ".git/config.lock"), "");
  assert.doesNotThrow(install);
  assert.equal(said.length, 1);
  assert.match(said[0] ?? "", /^Push checks are off: .*could not lock config file/u);
});

void test("a global hooks folder wins over a full path written into the shared config", (context) => {
  const { work, git, said, install, effective } = installed(context);
  const before = process.env.GIT_CONFIG_GLOBAL;
  context.after(() => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  });
  install();
  process.env.GIT_CONFIG_GLOBAL = join(dirname(work), "global.gitconfig");
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, "[core]\n\thooksPath = theirs\n");
  git("config", "core.hooksPath", join(work, ".githooks"));
  install();
  assert.equal(effective(), "theirs");
  assert.deepEqual(said, ["Push checks are off: core.hooksPath is already set to something else."]);
});

void test("an include section above core is reported as one a new worktree can get past", (context) => {
  const { work, git, said, install, effective, config } = installed(context);
  git("config", "--unset", "core.hooksPath");
  writeFileSync(join(work, ".git/config"), `[include]\n\tpath = theirs.gitconfig\n${config()}`);
  install();
  assert.equal(effective(), ".githooks");
  assert.equal(said.length, 1);
  assert.match(said[0] ?? "", /a new worktree/u);
});
