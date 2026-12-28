import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { writeRunEvidence } from "../support/install-macos.mts";
import { collectUninstallEvidence } from "../support/install-windows.mts";
import { HANG_CEILING_MS } from "../support/processes.mts";
import { activityEvidence, activityLog, withActivityLog } from "../support/windows-activity-log.mts";

const temporary = async (context: TestContext) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-activity-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
};
const reader = (source: string) => (path: string) => spawn(process.execPath, ["-e", source, path], { stdio: "ignore", windowsHide: true });
const OBEDIENT = `const fs = require("node:fs"), path = process.argv[1]; fs.appendFileSync(path, "on\\n");
setInterval(() => { if (fs.existsSync(path + ".stop")) { fs.appendFileSync(path, "off\\n"); process.exit(0); } }, 10);`;
const until = async (condition: () => boolean) => { while (!condition()) await new Promise(resolve => { setImmediate(resolve); }); };

void test("the reader runs beside a stage and has ended when the stage has, green or red", { timeout: HANG_CEILING_MS }, async context => {
  const folder = await temporary(context), failure = new Error("stage failed");
  for (const red of [false, true]) {
    const path = activityLog(folder, "7-1", red ? "reinstall" : "uninstall")!;
    const stage = withActivityLog(path, async () => { await until(() => existsSync(path)); if (red) throw failure; return "done"; }, reader(OBEDIENT));
    if (red) await assert.rejects(stage, error => error === failure); else assert.equal(await stage, "done");
    assert.equal(await readFile(path, "utf8"), "on\noff\n");
  }
  assert.equal(activityLog(folder, "7-1", "verify"), undefined);
});

void test("a reader that fails is named in its log and the stage keeps its result", { timeout: HANG_CEILING_MS }, async context => {
  const folder = await temporary(context), failure = new Error("stage failed");
  const cases: [string, Parameters<typeof withActivityLog>[2], RegExp][] = [
    ["missing", () => spawn(join(folder, "no-such-program"), { stdio: "ignore", windowsHide: true }), /ENOENT/u],
    ["refused", () => { throw new Error("start refused"); }, /start refused/u],
    ["early", reader("process.exit(3)"), /ended with 3/u],
  ];
  for (const [name, startReader, reason] of cases) {
    const path = join(folder, `${name}.txt`);
    assert.equal(await withActivityLog(path, () => Promise.resolve("done"), startReader), "done", name);
    await assert.rejects(withActivityLog(path, () => Promise.reject(failure), startReader), error => error === failure, name);
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2, name);
    for (const line of lines) assert.match(line, reason, name);
  }
  assert.equal(await withActivityLog(join(folder, "no-such-folder", "log.txt"), () => Promise.resolve("done"), reader("process.exit(3)")), "done");
});

void test("a reader that doesn't end when asked is stopped after its ceiling", { timeout: HANG_CEILING_MS }, async context => {
  const path = join(await temporary(context), "stuck.txt");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stage = withActivityLog(path, () => Promise.resolve("done"), reader("setInterval(() => {}, 1000)"));
  await until(() => existsSync(`${path}.stop`));
  context.mock.timers.tick(30_000);
  assert.equal(await stage, "done");
  assert.match(await readFile(path, "utf8"), /reader: ended with SIGTERM\n$/u);
});

void test("the evidence carries each stage's activity log, and a missing one is named without a problem", async context => {
  const folder = await temporary(context), time = { started: "2026-01-01T00:00:00.000Z", ms: 1, exit: 0 };
  await writeFile(activityLog(folder, "7-1", "install")!, "install lines");
  await writeFile(activityLog(folder, "7-1", "uninstall")!, "uninstall lines");
  const state = { run: "7-1", started: false, outcomes: {}, stageTimes: { reinstall: time } };
  await writeRunEvidence(join(folder, "guest"), state, activityEvidence(state, folder, ["install", "reinstall"]));
  assert.equal(await readFile(join(folder, "guest", "activity-install.txt"), "utf8"), "install lines");
  assert.match(await readFile(join(folder, "guest", "collection-errors.txt"), "utf8"), /activity-reinstall\.txt: ENOENT/u);
  const { problems } = await collectUninstallEvidence(state, true, join(folder, "staging"), join(folder, "upload"), ["made-up-secret"], "kept", undefined, activityEvidence(state, folder, ["uninstall"]));
  assert.deepEqual(problems, []);
  assert.equal(await readFile(join(folder, "upload", "activity-uninstall.txt"), "utf8"), "uninstall lines");
  assert.deepEqual(activityEvidence(undefined, folder, ["install"]), {});
});
