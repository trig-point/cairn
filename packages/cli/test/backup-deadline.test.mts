import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { GROUP_POLL_MILLISECONDS } from "../src/backup/deadline-controller.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { endOwnedGroups, isAlive, processRecord, stopOwnedChild, waitFor } from "./support/processes.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const posixOptions = { ...options, skip: process.platform === "win32" ? "Requires POSIX process groups and signals" : false };
const GROUP_POLL = `after-${String(GROUP_POLL_MILLISECONDS)}`;

async function startSteppedController(context: TestContext, mode: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-deadline-")));
  const owned: ReturnType<typeof processRecord>[] = [];
  const held: { controller?: ChildProcess } = {};
  let cleaned: Promise<void> | undefined;
  let closed = Promise.resolve();
  const cleanup = () => cleaned ??= (async () => {
    if (held.controller !== undefined) await stopOwnedChild(held.controller, closed, async () => {
      assert.ok(owned.length > 0, "fixture group identity was not recorded");
      await endOwnedGroups(owned);
    });
    await rm(directory, { recursive: true, force: true });
  })();
  context.after(cleanup);
  const control = join(directory, "control");
  const log = join(directory, "log");
  await writeFile(control, "");
  await writeFile(log, "");
  const fixture = fileURLToPath(new URL("./fixtures/stepped-controller.mts", import.meta.url));
  const controller: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fixture, mode, control, log], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  held.controller = controller;
  closed = new Promise<void>((resolveClosed) => controller.once("close", () => resolveClosed()));
  assert.ok(controller.pid);
  owned.push(processRecord(controller.pid, "controller"));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((settle) => {
    controller.on("exit", (code, signal) => settle({ code, signal }));
  });
  const readLog = () => readFile(log, "utf8");
  const pidAfter = async (label: string): Promise<number> => {
    const text = await waitFor(async () => {
      const current = await readLog();
      return new RegExp(`^${label} \\d+$`, "mu").test(current) ? current : undefined;
    }, `${label} started`);
    const pid = Number(new RegExp(`^${label} (\\d+)$`, "mu").exec(text)?.[1]);
    if (isAlive(pid)) owned.push(processRecord(pid, "member"));
    return pid;
  };
  const fire = (name: string) => appendFile(control, `fire ${name}\n`);
  let pollsFired = 0;
  const scheduledPolls = async () => (await readLog()).split("\n").filter((line) => line === `scheduled ${GROUP_POLL}`).length;
  /** The controller re-reads its group only when the test fires the poll, so a busy host read cannot strand it. */
  const nextStop = async (): Promise<"poll" | "exit"> => {
    const stop = new AbortController();
    const poll = waitFor(async () => (await scheduledPolls()) > pollsFired ? "poll" as const : undefined, "the controller's next group poll", stop.signal);
    poll.catch(() => undefined);
    try {
      return await Promise.race([exited.then(() => "exit" as const), poll]);
    } finally {
      stop.abort();
    }
  };
  const firePoll = async () => {
    pollsFired += 1;
    await fire(GROUP_POLL);
  };
  const driveUntilExit = async () => {
    while ((await nextStop()) === "poll") await firePoll();
    return exited;
  };
  return { controller, exited, readLog, pidAfter, fire, nextStop, firePoll, driveUntilExit, cleanup };
}

void test("a worker that completes cancels the deadline, and the controller exits with its status without signalling", posixOptions, async (context) => {
  const run = await startSteppedController(context, "complete");
  try {
    const exit = await run.driveUntilExit();

    assert.deepEqual(exit, { code: 0, signal: null });
    const log = await run.readLog();
    assert.match(log, /cancelled deadline/u);
    assert.equal(log.includes("signal "), false);
  } finally {
    await run.cleanup();
  }
});

void test("a worker that completes while a group member remains holds the controller's exit until that member is gone", posixOptions, async (context) => {
  const run = await startSteppedController(context, "complete-leaving-member");
  try {
    const member = await run.pidAfter("member");
    assert.equal(await run.nextStop(), "poll", "the controller exited while a member of its group was alive");
    await run.firePoll();
    assert.equal(await run.nextStop(), "poll", "the controller exited on its re-poll while a member of its group was alive");
    assert.equal((await run.readLog()).includes("controller-exit"), false);

    process.kill(member, "SIGKILL");
    await waitFor(() => Promise.resolve(isAlive(member) ? undefined : true), "the group member to be gone");
    await run.firePoll();
    const exit = await run.driveUntilExit();

    assert.deepEqual(exit, { code: 0, signal: null });
    const log = await run.readLog();
    assert.match(log, /cancelled deadline/u);
    assert.equal(log.includes("signal "), false);
  } finally {
    await run.cleanup();
  }
});
