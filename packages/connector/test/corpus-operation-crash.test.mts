import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

function probe(root: string, mode: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./corpus-operation-crash-probe.mts", import.meta.url)), root, mode], {stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines: string[] = [];
  let stderr = "";
  const barrier = Promise.withResolvers<void>();
  const input = createInterface({input: child.stdout});
  input.on("line", (line) => { lines.push(line); if (line === "PUBLISH-BARRIER") barrier.resolve(); });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const finished = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0 || signal === "SIGKILL") resolve();
      else reject(new Error(`probe exited ${String(code)}: ${stderr}`));
      if (!lines.includes("PUBLISH-BARRIER")) barrier.reject(new Error(`no publisher barrier: ${stderr}`));
    });
  });
  barrier.promise.catch(() => undefined);
  const ceiling = setTimeout(() => child.kill("SIGKILL"), CONNECTOR_TEST_HANG_CEILING_MS);
  finished.finally(() => { clearTimeout(ceiling); child.stdin.end(); }).catch(() => undefined);
  return {child, lines, finished, barrier: barrier.promise};
}

void test("real crash: committed reservation recovers ambiguous, retry sends no success and never publishes", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-crash-"));
  context.after(async () => await rm(root, {recursive: true, force: true}));
  const first = probe(root, "crash");
  context.after(() => first.child.kill("SIGKILL"));
  await first.barrier;
  const reserved = new DatabaseSync(join(root, "corpus-operations.db"));
  assert.equal(reserved.prepare("SELECT settlement FROM corpus_operations").get()?.settlement, null);
  reserved.close();
  first.child.kill("SIGKILL");
  await first.finished;
  assert.equal(first.lines.some((line) => line.startsWith("REPLY ")), false);
  const restarted = probe(root, "replay");
  await restarted.finished;
  assert.ok(restarted.lines.includes("CALLS 0"));
  const reply = JSON.parse(restarted.lines.find((line) => line.startsWith("REPLY "))!.slice(6)) as {outcome: string; result: {outcome: string}};
  assert.equal(reply.outcome, "ok");
  assert.equal(reply.result.outcome, "delivery-unconfirmed");
  const recovered = new DatabaseSync(join(root, "corpus-operations.db"));
  const row = recovered.prepare("SELECT settlement FROM corpus_operations").get();
  assert.match(String(row?.settlement), /delivery-unconfirmed/u);
  recovered.close();
});

void test("acknowledged operation replays in a fresh executor process without publishing", {timeout: CONNECTOR_TEST_HANG_CEILING_MS}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-replay-"));
  context.after(async () => await rm(root, {recursive: true, force: true}));
  const first = probe(root, "acknowledge");
  await first.finished;
  assert.ok(first.lines.includes("CALLS 1"));
  const second = probe(root, "replay");
  await second.finished;
  assert.ok(second.lines.includes("CALLS 0"));
  const firstReply = JSON.parse(first.lines.find((line) => line.startsWith("REPLY "))!.slice(6)) as {outcome: string; result: {outcome: string}};
  const replay = JSON.parse(second.lines.find((line) => line.startsWith("REPLY "))!.slice(6)) as {outcome: string; result: unknown};
  assert.equal(firstReply.outcome, "ok");
  assert.equal(firstReply.result.outcome, "written");
  assert.equal(replay.outcome, firstReply.outcome);
  assert.deepEqual(replay.result, firstReply.result);
});
