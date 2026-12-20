import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const [mode, counter, ...argumentsList] = process.argv.slice(2);
appendFileSync(counter!, `${process.pid}\n`);
const descendant = () => spawn(process.execPath, ["-e", "require('net').createServer().listen(0,'127.0.0.1')"],
  { detached: true, windowsHide: true, stdio: "ignore" });
const first = mode === "tree" ? descendant() : undefined;
const ready = () => process.stdout.write(JSON.stringify({ event: "ready", pid: process.pid, descendant: first?.pid }) + "\n");
if (first === undefined) ready(); else first.once("spawn", ready);
process.stderr.write("helper-stderr-line\n");
let bytes = 0;
process.stdin.on("data", (chunk: Buffer) => { bytes += chunk.byteLength; });
process.stdin.on("end", () => {
  const cleanup = mode === "tree" ? descendant() : undefined;
  const finish = () => process.stdout.write(JSON.stringify({ event: "finished", cleanup: cleanup?.pid, bytes,
    argumentsList, environment: process.env, cwd: process.cwd() }) + "\n", () => process.exit(mode === "high-exit" ? -1073741819 : 0));
  if (cleanup === undefined) finish(); else cleanup.once("spawn", finish);
});
process.stdin.resume();
