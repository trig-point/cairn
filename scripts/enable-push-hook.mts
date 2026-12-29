#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const includeName = "cairn-push-hook.gitconfig";
const includeMark = "# Written by scripts/enable-push-hook.mts (pnpm install).";

function gitAt(root: string) {
  const run = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const read = (...args: string[]) => {
    const result = spawnSync("git", ["config", ...args], { cwd: root, encoding: "utf8", windowsHide: true });
    if (result.status !== 0 && result.status !== 1) throw new Error(`git config ended with ${result.status}`);
    return result.stdout.trim();
  };
  return { run, read };
}
type Git = ReturnType<typeof gitAt>;

function real(path: string): string {
  const found = realpathSync.native(path);
  return process.platform === "win32" ? found.toLowerCase() : found;
}

// A full path into this clone is what Claude Code writes when it makes a worktree; anything else is somebody's choice.
function ownFullPath(git: Git, value: string): boolean {
  if (!isAbsolute(value) || !existsSync(value)) return false;
  return git.run("worktree", "list", "--porcelain").split(/\r?\n/u).filter((line) => line.startsWith("worktree "))
    .map((line) => resolve(line.slice(9), ".githooks")).some((hooks) => existsSync(hooks) && real(hooks) === real(value));
}

// Git lists the shared file in its own order and takes the last value.
function includePosition(git: Git) {
  const order = git.read("--local", "--no-includes", "--get-regexp", "^(core\\.hookspath|include\\.path)$").split(/\r?\n/u);
  const at = order.lastIndexOf(`include.path ${includeName}`);
  return { included: at >= 0, wins: at >= 0 && at > order.findLastIndex((line) => line.startsWith("core.hookspath ")) };
}

// Under a full path that Claude Code wrote, a person's own global or system folder still counts.
function outsideValue(git: Git, shared: string): string {
  if (!ownFullPath(git, shared)) return "";
  const lines = git.read("--show-scope", "--get-all", "core.hooksPath").split(/\r?\n/u);
  return lines.filter((line) => /^(global|system)\t/u.test(line)).at(-1)?.split("\t")[1] ?? "";
}

function keepChoice(git: Git, file: string, ours: boolean, outside: string): void {
  if (outside) git.run("config", "--local", "--unset-all", "core.hooksPath");
  if (!ours) return;
  if (includePosition(git).included) dropInclude(git);
  rmSync(file, { force: true });
}

function dropInclude(git: Git): void {
  git.run("config", "--local", "--unset-all", "include.path", `^${includeName.replaceAll(".", "\\.")}$`);
}

// An include after [core] beats a full path written there later, in every worktree.
function writeInclude(git: Git, file: string, report: (line: string) => void): void {
  const content = `${includeMark}\n[core]\n\thooksPath = .githooks\n`;
  if (!existsSync(file) || readFileSync(file, "utf8") !== content) writeFileSync(file, content);
  const { included, wins } = includePosition(git);
  if (included && !wins) dropInclude(git);
  if (!wins) git.run("config", "--local", "--add", "include.path", includeName);
  if (git.read("--get", "core.hooksPath") !== ".githooks") report("Push checks are off: core.hooksPath is already set to something else.");
  else if (!includePosition(git).wins) report("Push checks can be switched off by a new worktree: an [include] section above [core] takes ours in.");
}

/** Points git at .githooks. It runs inside `pnpm install`, so it reports and never fails. */
export function enablePushHook(root: string, report: (line: string) => void): void {
  try {
    if (!existsSync(resolve(root, ".githooks/pre-push"))) return;
    const git = gitAt(root);
    // An unpacked archive inside some other checkout must not configure that checkout.
    if (real(git.run("rev-parse", "--show-toplevel")) !== real(root)) return;

    const shared = git.read("--local", "--no-includes", "--get", "core.hooksPath");
    const outside = outsideValue(git, shared);
    const chosen = outside || shared || git.read("--get", "core.hooksPath");
    const file = resolve(root, git.run("rev-parse", "--git-common-dir"), includeName);
    const ours = !existsSync(file) || readFileSync(file, "utf8").startsWith(includeMark);
    if (chosen !== "" && chosen !== ".githooks" && !ownFullPath(git, chosen)) {
      keepChoice(git, file, ours, outside);
      report("Push checks are off: core.hooksPath is already set to something else.");
      return;
    }
    if (shared !== ".githooks") git.run("config", "--local", "core.hooksPath", ".githooks");
    if (shared !== "" && shared !== ".githooks") report("Push checks: core.hooksPath named this clone's hooks by a full path; it is .githooks again.");
    if (ours) writeInclude(git, file, report);
    else report(`Push checks can be switched off by a new worktree: ${file} is not ours, so it was left alone.`);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    report(`Push checks are off: ${(failure.stderr?.trim() || failure.message).split("\n")[0]}`);
  }
}
