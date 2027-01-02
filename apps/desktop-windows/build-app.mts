#!/usr/bin/env node
// Runs cargo at low priority so local builds do not slow the PC.
import { spawnSync } from "node:child_process";
import { constants, setPriority } from "node:os";

setPriority(constants.priority.PRIORITY_LOW);
const result = spawnSync("cargo", process.argv.slice(2), {
  stdio: "inherit",
  cwd: import.meta.dirname,
  windowsHide: true,
});
if (result.error) {
  process.stderr.write(`Failed to start cargo: ${result.error.message}\n`);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
