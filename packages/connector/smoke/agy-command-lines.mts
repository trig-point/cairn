// The real Windows read of agy command lines, with copies of node.exe named agy.exe. Run by hand on Windows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readWindowsCommandLines } from "../src/windows-command-lines.ts";

const root = await mkdtemp(join(tmpdir(), "agy-read-"));
const agy = join(root, "agy.exe");
await copyFile(process.execPath, agy);
const idle = "setInterval(() => {}, 1000)";
const own = spawn(agy, ["-e", idle, "own-child-agy"], { stdio: "ignore" });
// One started by another process is not the caller's own child, so the read must find it.
const between = spawn(process.execPath, ["-e", `const child = require("node:child_process").spawn(${JSON.stringify(agy)},
  ["-e", ${JSON.stringify(idle)}, "other-agy"], { stdio: "ignore" }); child.on("spawn", () => console.log(child.pid));`],
  { stdio: ["ignore", "pipe", "ignore"] });
let other: number | undefined;
try {
  await once(own, "spawn");
  other = Number(String((await once(between.stdout, "data"))[0]).trim());
  const lines = await readWindowsCommandLines(30_000, 4 * 1024 * 1024, new AbortController().signal, console.log, "agy");
  const found = ["other-agy", "own-child-agy", "smoke"].map((word) => lines?.some((line) => line.includes(word)));
  console.log(`found [another's agy, own child, a node.exe]: ${JSON.stringify(found)}`);
  assert.deepEqual(found, [true, false, false]);
} finally {
  const closed = once(own, "exit");
  own.kill();
  between.kill();
  if (other !== undefined) process.kill(other);
  await closed;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
