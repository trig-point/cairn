import { randomBytes } from "node:crypto";
import { fstatSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startFakeModelServer, type FakeModelKind } from "./server.ts";

const VALID_KINDS = new Set<FakeModelKind>(["claude", "codex"]);

export function parseFakeModelArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { token: string; passWord: string; kind: FakeModelKind; port: number } {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !flag.startsWith("--") || flag.includes("=") || value === undefined || value.startsWith("--")) {
      const label = flag?.startsWith("--") ? flag.split("=")[0] : `at position ${index + 1}`;
      throw new Error(`Invalid argument: ${label}`);
    }
    options.set(flag.slice(2), value);
  }
  const rawKind = options.get("kind");
  if (rawKind === "gemini" || rawKind === "muse") {
    throw new Error(`${rawKind} support is not included yet; --kind must be claude or codex`);
  }
  if (rawKind === undefined || !VALID_KINDS.has(rawKind as FakeModelKind)) {
    throw new Error("--kind must be claude or codex");
  }
  const token = options.get("token") ?? env.CAIRN_FAKE_MODEL_TOKEN;
  if (token === undefined || token.trim().length === 0) {
    throw new Error("Missing required --token (or CAIRN_FAKE_MODEL_TOKEN)");
  }
  const passWord = options.get("pass-word") ?? env.CAIRN_FAKE_MODEL_PASS_WORD ?? `CAIRN_FAKE_${randomBytes(8).toString("hex")}`;
  const port = Number(options.get("port") ?? "0");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid --port: must be an integer from 0 to 65535");
  return { token, passWord, kind: rawKind as FakeModelKind, port };
}

function parentAlive(parentPid: number): boolean {
  if (parentPid <= 1) return false;
  try {
    process.kill(parentPid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

function isParentInputPipe(): boolean {
  try {
    // Windows pipes report false for every fstat flag; /dev/null and TTYs are character devices.
    return !fstatSync(0).isCharacterDevice();
  } catch (error) {
    console.error(`stand-in-model stdin check: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function main(): Promise<void> {
  const { token, passWord, kind, port } = parseFakeModelArgs(process.argv.slice(2));
  const handle = await startFakeModelServer({ token, passWord, kind, port });
  const parentPid = process.ppid;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watch);
    await handle.stop();
    if (process.connected) process.disconnect();
  };
  const watch = setInterval(() => {
    let alive = false;
    try {
      alive = parentAlive(parentPid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error(error);
    }
    if (!alive) void shutdown().finally(() => { process.exitCode = 0; });
  }, 500);
  watch.unref();
  if (isParentInputPipe()) {
    process.stdin.once("end", () => { void shutdown(); });
    process.stdin.once("close", () => { void shutdown(); });
    process.stdin.resume();
    (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
  }
  process.on("disconnect", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
  process.stdout.write(`${JSON.stringify({ ready: true, url: handle.url, port: handle.port })}\n`);
  process.send?.({ ready: true, url: handle.url, port: handle.port });
}

if (process.argv[1] !== undefined && process.argv[1] !== "" && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  void main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
