#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const includeName = "cairn-push-hook.gitconfig";
const includeMark = "# Written by scripts/enable-push-hook.mts (pnpm install).";

/** Points git at .githooks. It runs inside `pnpm install`, so it reports and never fails. */
export function enablePushHook(root: string, report: (line: string) => void): void {
  try {
    if (!existsSync(resolve(root, ".githooks/pre-push"))) return;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    const read = (...args: string[]) => {
      const run = spawnSync("git", ["config", ...args], { cwd: root, encoding: "utf8", windowsHide: true });
      if (run.status !== 0 && run.status !== 1) throw new Error(`git config ended with ${run.status}`);
      return run.stdout.trim();
    };
    const real = (path: string) => {
      const found = realpathSync.native(path);
      return process.platform === "win32" ? found.toLowerCase() : found;
    };
    // An unpacked archive inside some other checkout must not configure that checkout.
    if (real(git("rev-parse", "--show-toplevel")) !== real(root)) return;

    // A full path into this clone is what Claude Code writes when it makes a worktree; anything else is somebody's choice.
    const ownFullPath = (value: string) => isAbsolute(value) && existsSync(value) && git("worktree", "list", "--porcelain").split(/\r?\n/u)
      .some((line) => line.startsWith("worktree ") && existsSync(resolve(line.slice(9), ".githooks")) && real(resolve(line.slice(9), ".githooks")) === real(value));
    const shared = read("--local", "--no-includes", "--get", "core.hooksPath");
    const chosen = shared || read("--get", "core.hooksPath");
    const file = resolve(root, git("rev-parse", "--git-common-dir"), includeName);
    const ours = !existsSync(file) || readFileSync(file, "utf8").startsWith(includeMark);
    // Git lists the shared file in its own order, and takes the last value.
    const order = read("--local", "--no-includes", "--get-regexp", "^(core\\.hookspath|include\\.path)$").split(/\r?\n/u);
    const at = order.lastIndexOf(`include.path ${includeName}`);
    const included = at >= 0;
    const wins = included && at > order.findLastIndex((line) => line.startsWith("core.hookspath "));
    const drop = () => git("config", "--local", "--unset-all", "include.path", `^${includeName.replaceAll(".", "\\.")}$`);

    if (chosen !== "" && chosen !== ".githooks" && !ownFullPath(chosen)) {
      if (ours && included) drop();
      if (ours) rmSync(file, { force: true });
      report("Push checks are off: core.hooksPath is already set to something else.");
      return;
    }
    if (shared !== ".githooks") git("config", "--local", "core.hooksPath", ".githooks");
    if (shared !== "" && shared !== ".githooks") report("Push checks: core.hooksPath named this clone's hooks by a full path; it is .githooks again.");
    if (!ours) {
      report(`Push checks can be switched off by a new worktree: ${file} is not ours, so it was left alone.`);
      return;
    }
    // An include after [core] beats a full path written there later, in every worktree.
    writeFileSync(file, `${includeMark}\n[core]\n\thooksPath = .githooks\n`);
    if (included && !wins) drop();
    if (!wins) git("config", "--local", "--add", "include.path", includeName);
    if (read("--get", "core.hooksPath") !== ".githooks") report("Push checks are off: core.hooksPath is already set to something else.");
  } catch (error) {
    report(`Push checks are off: ${(error as Error).message.split("\n")[0]}`);
  }
}
