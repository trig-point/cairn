import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const reader = (source: string) => (path: string) => spawn(process.execPath, ["-e", source, path], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
const OBEDIENT = `const fs = require("node:fs"), path = process.argv[1]; fs.appendFileSync(path, "on\\n");
setInterval(() => { if (fs.existsSync(path + ".stop")) { fs.appendFileSync(path, "off\\n"); process.exit(0); } }, 10);`;
const until = async (condition: () => boolean) => { while (!condition()) await new Promise(resolve => { setImmediate(resolve); }); };

void test("the reader runs beside a stage and has ended when the stage has, green or red", { timeout: HANG_CEILING_MS }, async context => {
  const folder = await temporary(context), failure = new Error("stage failed");
  for (const red of [false, true]) {
    const path = activityLog(folder, "7-1", red ? "reinstall" : "uninstall")!;
    const stage = withActivityLog(path, async () => {
      assert.match(await readFile(path, "utf8"), /^\S+\treader\treader started\n/u);
      await until(() => readFileSync(path, "utf8").endsWith("on\n"));
      if (red) throw failure;
      return "done";
    }, reader(OBEDIENT));
    if (red) await assert.rejects(stage, error => error === failure); else assert.equal(await stage, "done");
    assert.deepEqual((await readFile(path, "utf8")).split("\n").slice(1), ["on", "off", ""]);
  }
  assert.equal(activityLog(folder, "7-1", "verify"), undefined);
});

void test("a reader that fails is named in its log and the stage keeps its result", { timeout: HANG_CEILING_MS }, async context => {
  const folder = await temporary(context), failure = new Error("stage failed");
  const cases: [string, Parameters<typeof withActivityLog>[2], RegExp][] = [
    ["missing", () => spawn(join(folder, "no-such-program"), { stdio: "ignore", windowsHide: true }), /ENOENT/u],
    ["refused", () => { throw new Error("start refused"); }, /start refused/u],
    ["early", reader("console.error('made-up\\nreason'); process.exitCode = 3"), /ended with 3 made-up reason$/u],
  ];
  for (const [name, startReader, reason] of cases) {
    const path = join(folder, `${name}.txt`);
    assert.equal(await withActivityLog(path, () => Promise.resolve("done"), startReader), "done", name);
    await assert.rejects(withActivityLog(path, () => Promise.reject(failure), startReader), error => error === failure, name);
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    assert.equal(lines.length, 4, name);
    for (const line of [lines[1]!, lines[3]!]) assert.match(line, reason, name);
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
  await until(() => ["not ended after 30 s", "ended with SIGTERM"].every(text => readFileSync(path, "utf8").includes(text)));
});

void test("a reader that can't be ended doesn't hold the stage", { timeout: HANG_CEILING_MS, skip: process.platform === "win32" && "Windows ends a process whatever its SIGTERM handler says" }, async context => {
  const path = join(await temporary(context), "deaf.txt");
  let deaf: ChildProcess | undefined;
  context.after(() => { deaf?.kill("SIGKILL"); });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stage = withActivityLog(path, async () => { await until(() => readFileSync(path, "utf8").endsWith("deaf\n")); return "done"; }, started => {
    deaf = reader(`process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); require("node:fs").appendFileSync(process.argv[1], "deaf\\n");`)(started);
    return deaf;
  });
  await until(() => existsSync(`${path}.stop`));
  context.mock.timers.tick(30_000);
  assert.equal(await stage, "done");
  assert.equal(deaf?.exitCode, null);
  assert.equal(deaf?.signalCode, null);
});

void test("a stop file that can't be written ends the reader and is named", { timeout: HANG_CEILING_MS }, async context => {
  const path = join(await temporary(context), "blocked.txt");
  assert.equal(await withActivityLog(path, async () => { await mkdir(`${path}.stop`); return "done"; }, reader("setInterval(() => {}, 1000)")), "done");
  assert.match(await readFile(path, "utf8"), /stop file: EISDIR.*; ended with SIGTERM\n$/u);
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
