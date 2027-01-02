import { randomBytes } from "node:crypto";
import { startFakeModelServer, type FakeModelKind } from "./server.ts";

function parseArgs(argv: readonly string[]): { token: string; passWord: string; kind: FakeModelKind; port: number } {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) continue;
    options.set(flag.slice(2), value);
  }
  const token = options.get("token") ?? process.env.CAIRN_FAKE_MODEL_TOKEN ?? randomBytes(24).toString("base64url");
  const passWord = options.get("pass-word") ?? process.env.CAIRN_FAKE_MODEL_PASS_WORD ?? `CAIRN_FAKE_${randomBytes(8).toString("hex")}`;
  const rawKind = options.get("kind") ?? "codex";
  const kind: FakeModelKind = rawKind === "claude" || rawKind === "gemini" || rawKind === "muse" ? rawKind : "codex";
  const port = Number(options.get("port") ?? "0");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`Invalid port: ${port}`);
  return { token, passWord, kind, port };
}

function parentAlive(parentPid: number): boolean {
  if (parentPid <= 1) return false;
  try {
    process.kill(parentPid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function main(): Promise<void> {
  const { token, passWord, kind, port } = parseArgs(process.argv.slice(2));
  const handle = await startFakeModelServer({ token, passWord, kind, port });
  const parentPid = process.ppid;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(watch);
    await handle.stop();
  };
  const watch = setInterval(() => {
    let alive = false;
    try {
      alive = parentAlive(parentPid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") console.error(error);
    }
    if (!alive) void shutdown().finally(() => { process.exitCode = 0; });
  }, 500);
  watch.unref();
  process.on("disconnect", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });
  process.stdout.write(`${JSON.stringify({ ready: true, url: handle.url, port: handle.port })}\n`);
  process.send?.({ ready: true, url: handle.url, port: handle.port });
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
