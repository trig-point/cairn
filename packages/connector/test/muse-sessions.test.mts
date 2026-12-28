import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import type { AgentIdentityStoreRead } from "../src/agent-identities.ts";
import { readHeldConversations, readLockHeld } from "../src/gemini-lock.ts";
import { museTuple } from "../src/muse-session-stamp.ts";
import { createMuseSessionSync, museConversations, MuseSessions } from "../src/muse-sessions.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";

const FIRST = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const SECOND = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";
const posix = { skip: process.platform === "win32", timeout: timeoutMs };
const lsofPath = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";

/** A real Muse data folder, with this process standing for the Muse in one pane. */
async function world(context: test.TestContext) {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-sessions-"));
  const conversations = museConversations(dataHome);
  await mkdir(conversations.folder, { recursive: true });
  const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
  context.after(async () => {
    for (const handle of handles.values()) await handle.close();
    await rm(dataHome, { recursive: true, force: true });
  });
  const enter = async (id: string) => {
    const file = join(conversations.folder, `${id}.json`);
    await writeFile(file, "{}");
    handles.set(id, await open(file, "r"));
  };
  const close = async (id: string) => {
    await handles.get(id)?.close();
    handles.delete(id);
  };
  /** As /new does it: Muse lets go of the file and removes it. */
  const leave = async (id: string) => {
    await close(id);
    await rm(join(conversations.folder, `${id}.json`));
  };
  const state = { inFront: true, dead: false, pid: process.pid, startedAtMs: 1 as number | undefined, refreshes: 0,
    onRefresh: () => undefined as void };
  const muse = new MuseSessions(() => !state.dead, dataHome);
  const row = { agent: "muse", pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1" };
  const listed = () => muse.answer("agent.list", { agents: [row] }).agents[0] as typeof row & { agent_session?: { value: string } };
  const sync = createMuseSessionSync(muse, {
    dataHome, lsofPath,
    read: (method) => Promise.resolve(method === "pane.get" ? muse.answer(method, { pane: { ...row } })
      : { process_info: { foreground_processes: state.inFront
        ? [{ pid: 2, argv: ["bash", "/opt/muse/bin/muse"] }, { pid: state.pid, argv: ["/opt/muse/bin/muse-bin-1.5.5-R11585.1"] }]
        : [{ pid: 3, argv: ["zsh"] }] } }),
    startedAt: () => Promise.resolve(state.startedAtMs),
    refresh: () => { state.refreshes += 1; state.onRefresh(); },
    onDiagnostic: () => undefined,
  });
  const look = async () => {
    sync.statusChanged("w1:p1");
    await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: listed().agent_session?.value }]);
  };
  const single = () => (muse.answer("agent.get", { agent: row }).agent as { agent_session?: { value: string } }).agent_session?.value;
  return { muse, sync, state, enter, close, leave, look, listed, single, row, conversations };
}

void test("a Muse row answers with the conversation its muse-bin holds, on the three reads and no other", posix, async context => {
  const { muse, state, enter, look, listed, row } = await world(context);
  await enter(FIRST);
  assert.equal(listed().agent_session, undefined);
  await look();
  const session = { agent: "muse", source: "herdr:muse", kind: "id", value: FIRST };
  assert.deepEqual(listed().agent_session, session);
  assert.ok(state.refreshes > 0);
  assert.deepEqual((muse.answer("agent.get", { agent: row }).agent as { agent_session?: unknown }).agent_session, session);
  assert.deepEqual((muse.answer("pane.get", { pane: row }).pane as { agent_session?: unknown }).agent_session, session);
  const other = { agents: [{ ...row, agent: "claude" }] };
  assert.deepEqual(muse.answer("agent.list", other), other);
  assert.deepEqual(muse.answer("pane.list", { panes: [row] }), { panes: [row] });
});

void test("after /new the row has the next conversation, and none between the two", posix, async context => {
  const { enter, close, look, listed } = await world(context);
  await enter(FIRST);
  await look();
  await close(FIRST);
  await look();
  assert.equal(listed().agent_session, undefined);
  await enter(SECOND);
  await look();
  assert.equal(listed().agent_session?.value, SECOND);
});

void test("a row loses its conversation when its Muse leaves the front, dies or its Herdr is another", posix, async context => {
  const { muse, state, enter, look, listed } = await world(context);
  await enter(FIRST);
  await look();
  muse.herdr("socket-1");
  muse.herdr(undefined);
  assert.equal(listed().agent_session?.value, FIRST);
  muse.herdr("socket-2");
  assert.equal(listed().agent_session, undefined);
  await look();
  state.inFront = false;
  await look();
  assert.equal(listed().agent_session, undefined, "suspended");
  state.inFront = true;
  await look();
  state.dead = true;
  assert.equal(listed().agent_session, undefined, "dead");
});

void test("Muse's held file is read as agy's lock is: held, closed, two at once, and by conversation", posix, async context => {
  const { enter, close, conversations } = await world(context);
  const options = { conversations, lsofPath, platform: "darwin" as const };
  const held = async () => (await readHeldConversations([process.pid], options)).get(process.pid);
  assert.equal(await held(), "none");
  assert.equal(await readLockHeld(FIRST, options), false, "no file");
  await enter(FIRST);
  // Another file that nobody holds does not make the reading unsure.
  await writeFile(join(conversations.folder, "index.json"), "{}");
  assert.deepEqual(await held(), { conversation: FIRST });
  await enter(SECOND);
  assert.equal(await held(), "unknown");
  await close(SECOND);
  // The closed file stays on disk, as after a kill, and holds nothing.
  assert.deepEqual(await held(), { conversation: FIRST });
  assert.equal(await readLockHeld(FIRST, { ...options, lsofPath: "/nonexistent/lsof" }), undefined);
});

void test("a Muse record binds its row where Muse is read, and gets no mark of where it was", { timeout: timeoutMs }, () => {
  const store: AgentIdentityStoreRead = { kind: "ok", records: [{ cairnAgentId: "01a2b7ab-0000-7000-8000-000000000001",
    herdrSession: "default", agentKind: "muse", tuple: museTuple(FIRST) }] };
  const event = { event: "agent.list" as const, agents: [{ agent: "muse", agent_status: "idle" as const, pane_id: "w1:p1",
    terminal_id: "term-1", workspace_id: "w1", tab_id: "t1", focused: false, cwd: "/srv/work", agent_session: museTuple(FIRST) }] };
  const view = { panes: [{ paneId: "w1:p1", terminalId: "term-1" }], run: undefined, counts: { since: new Map() }, nowMs: 0 };
  const stamp = (museRead: boolean) => stampFeedEvent(event, store, "default", undefined, view, undefined, museRead);
  const status = (stamped: ReturnType<typeof stamp>) => stamped.event.event === "agent.list"
    ? stamped.event.agents[0]?.cairn_agent_id_status : undefined;
  assert.equal(status(stamp(true)), "bound");
  assert.deepEqual(stamp(true).attachments.filter((update) => "attached" in update), []);
  assert.equal(status(stamp(false)), "none");
});

void test("between a swap and the next reading a row has no conversation, in a list and in a single answer", posix, async context => {
  const { sync, state, enter, leave, look, listed, single } = await world(context);
  await enter(FIRST);
  await look();
  await leave(FIRST);
  await enter(SECOND);
  assert.equal(listed().agent_session, undefined);
  assert.equal(single(), undefined);
  // A row read while the pass is under way: the list the pass itself asks for must not get the old one.
  const during: (string | undefined)[] = [];
  state.onRefresh = () => { during.push(listed().agent_session?.value); };
  sync.statusChanged("w1:p1");
  await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: undefined }]);
  assert.equal(during.includes(FIRST), false);
  assert.equal(single(), SECOND);
});

void test("a second Muse in the pane, or a terminal without one, takes the first one's conversation away", posix, async context => {
  const second = await world(context);
  await second.enter(FIRST);
  await second.look();
  // The first is suspended and alive; the second has opened its file and nothing has read it yet.
  await second.enter(SECOND);
  assert.equal(second.listed().agent_session, undefined);
  assert.equal(second.single(), undefined);
  const trust = await world(context);
  await trust.enter(FIRST);
  await trust.look();
  // At the trust dialog a Muse has no file, so its number alone ends the pair, start time or not.
  trust.state.pid = 99_999_999;
  trust.state.startedAtMs = undefined;
  await trust.look();
  assert.equal(trust.listed().agent_session, undefined);
  const gone = await world(context);
  await gone.enter(FIRST);
  await gone.look();
  gone.muse.listed(new Set());
  assert.equal(gone.listed().agent_session, undefined);
});

void test("a change of the sessions folder alone makes the next list read the pane again", posix, async context => {
  const { sync, enter, close, look, listed } = await world(context);
  await enter(FIRST);
  await look();
  const list = async () => { await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: listed().agent_session?.value }]); };
  await list();
  await close(FIRST);
  await enter(SECOND);
  await list();
  assert.equal(listed().agent_session?.value, SECOND);
});

