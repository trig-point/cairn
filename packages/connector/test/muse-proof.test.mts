import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readMuseConversation, readMuseConversationHeld, readPaneRunsMuse } from "../src/muse-proof.ts";
import type { ProcessTableRead } from "../src/process-table.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";

const FIRST = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const SECOND = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";
const posix = { skip: process.platform === "win32", timeout: timeoutMs };
/** The guard runs on macOS only; a Linux runner has the same lsof in another folder. */
const lsofPath = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";

/** A Muse data folder whose registry files this process can hold open, standing for the Muse in the pane. */
async function registry(context: test.TestContext) {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-proof-"));
  const folder = join(dataHome, "muse", "runtime", "muse", "sessions");
  await mkdir(folder, { recursive: true });
  context.after(async () => { await rm(dataHome, { recursive: true, force: true }); });
  const file = (id: string) => join(folder, `${id}.json`);
  const save = async (id: string, saved: unknown = { session_id: id, process_generation_hint: `pid=${String(process.pid)}` }) => {
    await writeFile(file(id), typeof saved === "string" ? saved : JSON.stringify(saved));
  };
  const hold = async (id: string) => {
    const handle = await open(file(id), "r");
    context.after(async () => { await handle.close(); });
    return handle;
  };
  return { options: { dataHome, timeoutMs, lsofPath }, save, hold };
}

const museBin = (pid: number) => ({ pid, argv: ["/opt/muse/bin/muse-bin-1.5.5-R11585.1", "resume", FIRST] });
/** The launcher leads the group, so the leader is not the Muse. */
const pane = { shell_pid: 1, foreground_process_group_id: 2,
  foreground_processes: [{ pid: 2, argv: ["bash", "/opt/muse/bin/muse"] }, museBin(process.pid)] };

void test("the conversation is the registry file the pane's muse-bin holds, under a launcher that leads the group", posix, async (context) => {
  const muse = await registry(context);
  await muse.save(FIRST);
  assert.equal(await readMuseConversation(pane, muse.options), "none", "a file left by a killed Muse");
  await muse.hold(FIRST);
  assert.deepEqual(await readMuseConversation(pane, muse.options), { conversation: FIRST, pid: process.pid });
  assert.equal(await readMuseConversation({ foreground_processes: [{ pid: 2, argv: ["zsh"] }] }, muse.options), "none", "no muse-bin");
});

void test("two held files, a bad file, another pid and a failed lsof name no conversation", posix, async (context) => {
  for (const [name, saved] of [["bad file", "{"], ["another pid", { session_id: FIRST, process_generation_hint: "pid=1" }],
    ["another id", { session_id: SECOND, process_generation_hint: `pid=${String(process.pid)}` }]] as const) {
    const muse = await registry(context);
    await muse.save(FIRST, saved);
    await muse.hold(FIRST);
    assert.equal(await readMuseConversation(pane, muse.options), "unknown", name);
  }
  const muse = await registry(context);
  await muse.save(FIRST);
  await muse.save(SECOND);
  await muse.hold(FIRST);
  await muse.hold(SECOND);
  assert.equal(await readMuseConversation(pane, muse.options), "unknown", "two held files");
  assert.equal(await readMuseConversation(pane, { ...muse.options, lsofPath: join(muse.options.dataHome, "missing") }), "unknown");
  assert.equal(await readMuseConversation({ foreground_processes: [museBin(7), museBin(8)] }, muse.options), "unknown");
});

void test("a Muse conversation is held only while a process has its registry file open", posix, async (context) => {
  const muse = await registry(context);
  assert.equal(await readMuseConversationHeld(FIRST, muse.options), false, "no file");
  await muse.save(FIRST);
  assert.equal(await readMuseConversationHeld(FIRST, muse.options), false, "a file left by a killed Muse");
  await muse.hold(FIRST);
  assert.equal(await readMuseConversationHeld(FIRST, muse.options), true);
  assert.equal(await readMuseConversationHeld(FIRST, { ...muse.options, lsofPath: join(muse.options.dataHome, "missing") }), undefined);
});

void test("a suspended Muse under the pane's shell counts, and an unread process table is no answer", { timeout: timeoutMs }, async () => {
  const table = (...rows: readonly (readonly [number, number, string])[]): (() => Promise<ProcessTableRead>) => () => Promise.resolve({
    kind: "ok", durationMs: 0,
    rows: rows.map(([pid, parentPid, basename]) => ({ kind: "unread" as const, pid, parentPid, basename, reason: "fixture" })),
  });
  const info = { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [] };
  const runs = async (readProcesses: () => Promise<ProcessTableRead>) => await readPaneRunsMuse(info, readProcesses);
  assert.equal(await runs(table([100, 1, "zsh"], [101, 100, "bash"], [102, 101, "muse-bin-1.5.5-R11585.1"])), true);
  assert.equal(await runs(table([100, 1, "zsh"], [200, 1, "muse-bin-1.5.5-R11585.1"])), false, "another pane's Muse");
  assert.equal(await runs(table([1, 1, "launchd"])), undefined, "the shell is not listed");
  assert.equal(await runs(() => Promise.resolve({ kind: "failed", reason: "exit", detail: "ps failed", durationMs: 0 })), undefined);
  assert.equal(await readPaneRunsMuse({}, table([100, 1, "zsh"])), undefined, "no shell pid");
});
