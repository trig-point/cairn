import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isMarkedGeminiAgent } from "../src/gemini-agent-proof.ts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import { runGeminiStarter } from "../src/gemini-starter.ts";
import { expireGeminiLaunches, geminiLaunchLine, prepareGeminiWindowsLauncher, protectGeminiLaunchRoot } from "../src/gemini-windows-launcher.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const bounded = { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS };

async function fixture(context: { after(cleanup: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "cairn-launcher-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const prepare = async () => (await prepareGeminiWindowsLauncher({ root, shell: "ps", executable: process.execPath,
    args: ["-e", ""], childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), variables: { CAIRN_START_ATTEMPT: "attempt" } }))!;
  return { root, prepare };
}

const silent = () => {};

void test("cancel and the starter compete for one file, and exactly one wins", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const cancelled = await prepare();
  assert.equal(await cancelled.armed(), true);
  assert.equal(await cancelled.disarm(), true);
  assert.equal(await cancelled.armed(), false);
  assert.equal(await runGeminiStarter(cancelled.marker.script, process.env, silent), 1);
  const claimed = await prepare();
  assert.equal(await runGeminiStarter(claimed.marker.script, process.env, silent), 0);
  assert.equal(await claimed.disarm(), false);
  assert.equal(await claimed.ownerPid(), process.pid);
  let raced = cancelled;
  // Repeated, because one race can miss the moment at which both would win.
  for (let turn = 0; turn < 20; turn += 1) {
    raced = await prepare();
    const [exit, won] = await Promise.all([runGeminiStarter(raced.marker.script, process.env, silent), raced.disarm()]);
    assert.equal(won, exit === 1);
  }
  await cancelled.finish(undefined, () => true);
  await raced.finish(undefined, () => false);
  assert.ok((await readdir(root)).some(name => name.endsWith(".record.json")));
  assert.ok(!(await readdir(root)).some(name => name.startsWith(cancelled.marker.script.slice(root.length + 1, -".args.json".length))));
});

void test("the proof accepts the record the starter wrote, and reads a missing one as not yet", bounded, async context => {
  const { prepare } = await fixture(context);
  const launcher = await prepare();
  const prove = (pid: number, startedAtMs: number) => isMarkedGeminiAgent(
    { ...launcher.marker, childEnv: geminiChildEnvironment("http://127.0.0.1:18470") }, { pid, startedAtMs }, {
      platform: "win32", onDiagnostic: silent, readEnvironment: () => assert.fail("Windows never reads a process environment"),
      windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) },
    });
  assert.equal(await prove(11, 11_000), undefined);
  await runGeminiStarter(launcher.marker.script, process.env, silent);
  const record = JSON.parse(await readFile(launcher.marker.record!, "utf8")) as { processId: number; clockBeforeStartMs: number };
  assert.equal(await prove(record.processId, record.clockBeforeStartMs), true);
});

void test("only unclaimed inputs older than the limit expire", bounded, async context => {
  const { root, prepare } = await fixture(context);
  const [old, fresh, claimed] = [await prepare(), await prepare(), await prepare()];
  await runGeminiStarter(claimed.marker.script, process.env, silent);
  const kept = (await readdir(root)).filter(name => !join(root, name).startsWith(old.marker.script.slice(0, -".args.json".length))).sort();
  const nowMs = Date.now();
  await utimes(old.marker.script, new Date(nowMs - 120_000), new Date(nowMs - 120_000));
  await expireGeminiLaunches(root, 60_000, nowMs);
  assert.deepEqual((await readdir(root)).sort(), kept);
  assert.equal(await fresh.armed(), true);
});

void test("the typed line quotes paths for the pane's shell, and cmd refuses what it can't quote", bounded, async context => {
  assert.equal(geminiLaunchLine("ps", ["C:\\a b\\node.exe", "it's"]), "& 'C:\\a b\\node.exe' 'it''s'");
  assert.equal(geminiLaunchLine("cmd", ["C:\\a b\\node.exe", "x"]), "\"C:\\a b\\node.exe\" \"x\"");
  for (const path of ["C:\\100%\\x", "C:\\hi!\\x"]) assert.equal(geminiLaunchLine("cmd", [path]), undefined);
  const { root } = await fixture(context);
  assert.equal(await protectGeminiLaunchRoot(root, { makePrivateDirectory: () => Promise.resolve(false) }), undefined);
  assert.equal(await protectGeminiLaunchRoot(root, { makePrivateDirectory: () => Promise.resolve(true) }), join(root, "gemini-windows"));
});
