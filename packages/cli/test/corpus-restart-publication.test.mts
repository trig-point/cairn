import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { tryTakeRunLock } from "@cairn/host-service";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { captureCorpusPublication } from "../src/corpus-restart-publication.ts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("publication accepts a hard-linked bundle and refuses an unrelated server entry", async (context) => {
  const root = await scratch(context), dist = join(root, "packages/mcp/dist");
  await mkdir(dist, { recursive: true });
  const bundle = "server-abcdef123-20261110T000000000Z.mjs", entry = join(dist, "server.mjs");
  await writeFile(join(dist, bundle), "export {};\n");
  await link(join(dist, bundle), entry);
  assert.equal((await captureCorpusPublication(root)).bundleName, bundle);
  await rm(entry); await writeFile(entry, "export {};\n");
  await assert.rejects(captureCorpusPublication(root), /stamped bundle/u);
});

async function scratch(context: { after(callback: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cairn-restart-publication-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

void test("R4 a holder killed with SIGKILL releases the publication lock (red: a live holder keeps competitors out)", options, async (context) => {
  const root = await scratch(context);
  const lockPath = join(root, "install-lock.db");
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `import { tryTakeRunLock } from "@cairn/host-service"; const attempt = await tryTakeRunLock(${JSON.stringify(lockPath)}); console.log(attempt.kind); setInterval(() => undefined, 1 << 30);`],
  { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const closed = new Promise<void>(resolve => holder.once("close", () => resolve()));
  context.after(async () => { holder.kill("SIGKILL"); await closed; });
  const [line] = await new Promise<string[]>(resolve => createInterface({ input: holder.stdout }).once("line", value => resolve([value])));
  assert.equal(line, "held");
  assert.equal((await tryTakeRunLock(lockPath)).kind, "busy");
  holder.kill("SIGKILL"); await closed;
  const reacquired = await tryTakeRunLock(lockPath);
  assert.equal(reacquired.kind, "held"); if (reacquired.kind === "held") reacquired.lock.release();
});
