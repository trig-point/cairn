#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

/** Points git at .githooks. It runs inside `pnpm install`, so it reports and never fails. */
export function enablePushHook(root: string, report: (line: string) => void): void {
  try {
    if (!existsSync(resolve(root, ".githooks/pre-push"))) return;
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    // An unpacked archive inside some other checkout must not configure that checkout.
    if (realpathSync.native(top) !== realpathSync.native(root)) return;
    const current = spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf8", windowsHide: true });
    if (current.status === 0) {
      if (current.stdout.trim() !== ".githooks") report("Push checks are off: core.hooksPath is already set to something else.");
      return;
    }
    if (current.status !== 1) throw new Error(`git config ended with ${current.status}`);
    execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"], { cwd: root, windowsHide: true });
  } catch (error) {
    report(`Push checks are off: ${(error as Error).message.split("\n")[0]}`);
  }
}
