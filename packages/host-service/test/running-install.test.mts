import assert from "node:assert/strict";
import "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { RESUME_TASK_NAME, TASK_NAME } from "../../../scripts/host-deploy-runner.mts";
import { readRunningInstall } from "../src/running-install.ts";
import { tryTakeRunLock } from "../src/run-lock.ts";

async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-running-install-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return { HOME: root };
}

void test("a held install lock is seen with or without its holder's name, is free again after the look, and a broken one is no \"free\"", async (context) => {
  const environment = await machine(context);
  const path = resolveInstallLockPath(environment);
  for (const [command, seen] of [["cairn install --role host", "cairn install --role host"], [undefined, "an install"]] as const) {
    const attempt = await tryTakeRunLock(path, command);
    assert.ok(attempt.kind === "held");
    assert.equal(await readRunningInstall(environment, "darwin"), seen);
    attempt.lock.release();
    assert.equal(await readRunningInstall(environment, "darwin"), undefined);
  }
  const next = await tryTakeRunLock(path);
  assert.ok(next.kind === "held");
  next.lock.release();
  const broken = await machine(context);
  await mkdir(resolveInstallLockPath(broken), { recursive: true });
  await assert.rejects(readRunningInstall(broken, "darwin"), /run-lock-failed/u);
});

void test("on Windows a running host update counts too, and a task nobody can read is no \"free\"", async (context) => {
  const environment = await machine(context);
  const asked: string[] = [];
  const task = (answer: () => Promise<boolean>) => (nameStart: string) => { asked.push(nameStart); return answer(); };
  assert.equal(await readRunningInstall(environment, "win32", task(() => Promise.resolve(true))), "the host update");
  assert.equal(await readRunningInstall(environment, "win32", task(() => Promise.resolve(false))), undefined);
  await assert.rejects(readRunningInstall(environment, "win32", task(() => Promise.reject(new Error("access denied")))), /access denied/u);
  assert.equal(await readRunningInstall(environment, "darwin", task(() => Promise.resolve(true))), undefined);
  assert.deepEqual(asked, ["Cairn-deploy-", "Cairn-deploy-", "Cairn-deploy-"]);
  for (const name of [TASK_NAME, RESUME_TASK_NAME]) assert.ok(name.startsWith("Cairn-deploy-"), name);
});
