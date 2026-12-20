import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

try {
  const [, , path, digest, handler, tool] = process.argv;
  if (path === undefined || digest === undefined || handler === undefined || tool === undefined) {
    throw new Error("Missing policy pin.");
  }
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    const expected = JSON.stringify({ handler }) + "\n";
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o400 || info.size !== Buffer.byteLength(expected)) {
      throw new Error("Unsafe policy file.");
    }
    const bytes = readFileSync(descriptor);
    if (!bytes.equals(Buffer.from(expected)) || createHash("sha256").update(bytes).digest("hex") !== digest) {
      throw new Error("Policy bytes changed.");
    }
  } finally {
    closeSync(descriptor);
  }
  const input = JSON.parse(readFileSync(process.stdin.fd, "utf8")) as Record<string, unknown>;
  if (input["hook_event_name"] !== "PreToolUse" || input["tool_name"] !== tool) throw new Error("Unexpected hook input.");
  process.stderr.write("Cairn profile denied this tool.\n");
} catch {
  process.stderr.write("Cairn profile could not verify its hook policy.\n");
}
process.exitCode = 2;
