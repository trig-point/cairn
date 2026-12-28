import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { GeminiForeground } from "../src/gemini-session-sync.ts";
import { MuseSessionReader } from "../src/muse-session-reader.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";

const FIRST = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const SECOND = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";
const posix = { skip: process.platform === "win32", timeout: timeoutMs };
const lsofPath = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";

/** A reader over a real data folder, with this process standing for the Muse in one pane. */
async function world(context: test.TestContext) {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-reader-"));
  const folder = join(dataHome, "muse", "runtime", "muse", "sessions");
  await mkdir(folder, { recursive: true });
  context.after(async () => { await rm(dataHome, { recursive: true, force: true }); });
  const file = (id: string) => join(folder, `${id}.json`);
  const state = { nowMs: 0, inFront: true, unreadable: false, dead: false, pid: process.pid, refreshes: 0, looks: 0 };
  const later: (() => void)[] = [];
  const reader = new MuseSessionReader({ dataHome, lsofPath, timeoutMs,
    foreground: (): Promise<GeminiForeground | undefined> => {
      state.looks += 1;
      if (state.unreadable) return Promise.reject(new Error("pane unread"));
      return Promise.resolve(state.inFront
        ? { terminalId: "term-1", workspaceId: "w1", session: undefined, pid: state.pid, startedAtMs: 1, info: {} } : undefined);
    },
    refresh: () => { state.refreshes += 1; },
    onDiagnostic: () => undefined,
    nowMs: () => state.nowMs,
    isAlive: () => !state.dead,
    later: (_milliseconds, work) => { later.push(work); },
  });
  const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
  const enter = async (id: string) => {
    await writeFile(file(id), JSON.stringify({ session_id: id, process_generation_hint: `pid=${String(state.pid)}` }));
    handles.set(id, await open(file(id), "r"));
  };
  const leave = async (id: string) => {
    await handles.get(id)?.close();
    handles.delete(id);
    await rm(file(id), { force: true });
  };
  context.after(async () => { for (const handle of handles.values()) await handle.close(); });
  const look = async () => { await reader.observe([{ paneId: "w1:p1", terminalId: "term-1", session: undefined }]); };
  return { reader, state, later, enter, leave, look, file };
}

void test("a terminal's conversation follows a move to another one", posix, async context => {
  const { reader, enter, leave, look } = await world(context);
  assert.equal(reader.current("term-1"), undefined);
  await enter(FIRST);
  await look();
  assert.equal(reader.current("term-1"), FIRST);
  await leave(FIRST);
  await enter(SECOND);
  await look();
  assert.equal(reader.current("term-1"), SECOND);
});

void test("a vanished file keeps the conversation until the grace ends, by the check and by a reading", posix, async context => {
  for (const byReading of [false, true]) {
    const { reader, state, later, enter, leave, look } = await world(context);
    await enter(FIRST);
    await look();
    await leave(FIRST);
    const before = state.refreshes;
    if (byReading) await look();
    assert.equal(reader.current("term-1"), FIRST, String(byReading));
    assert.equal(state.refreshes, before + 1);
    assert.equal(later.length, 1);
    state.nowMs = 499;
    assert.equal(reader.current("term-1"), FIRST, String(byReading));
    state.nowMs = 500;
    assert.equal(reader.current("term-1"), null, String(byReading));
  }
});

void test("a reading between two files keeps the conversation and the next file replaces it", posix, async context => {
  const { reader, state, enter, leave, look } = await world(context);
  await enter(FIRST);
  await look();
  await leave(FIRST);
  await look();
  assert.equal(reader.current("term-1"), FIRST);
  await enter(SECOND);
  await look();
  state.nowMs = 10_000;
  assert.equal(reader.current("term-1"), SECOND);
});

void test("a file that names another process ends the conversation at once", posix, async context => {
  const other = await world(context);
  await other.enter(FIRST);
  await other.look();
  await writeFile(other.file(FIRST), JSON.stringify({ session_id: FIRST, process_generation_hint: "pid=1" }));
  assert.equal(other.reader.current("term-1"), null);
});

void test("a Muse that was killed loses its conversation at the check", posix, async context => {
  const { reader, state, enter, look } = await world(context);
  await enter(FIRST);
  await look();
  assert.equal(reader.current("term-1"), FIRST);
  // The file stays behind, as after kill -9, so only the process says it is over.
  state.dead = true;
  assert.equal(reader.current("term-1"), null);
});

void test("an unreadable file or pane keeps the conversation", posix, async context => {
  const { reader, state, enter, look, file } = await world(context);
  await enter(FIRST);
  await look();
  await writeFile(file(FIRST), "{");
  assert.equal(reader.current("term-1"), FIRST);
  await chmod(file(FIRST), 0o000);
  assert.equal(reader.current("term-1"), FIRST);
  await chmod(file(FIRST), 0o600);
  state.unreadable = true;
  reader.statusChanged("w1:p1");
  await look();
  assert.equal(reader.current("term-1"), FIRST);
});

void test("a new daemon forgets every reading", posix, async context => {
  const { reader, enter, look } = await world(context);
  await enter(FIRST);
  await look();
  reader.reset();
  assert.equal(reader.current("term-1"), undefined);
});
