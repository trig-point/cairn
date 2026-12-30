import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RawFeedEvent } from "@cairn/contract/fleet";

import { stampFeedEvent } from "../src/agent-identity-binder.ts";
import type { AgentIdentityStoreRead } from "../src/agent-identities.ts";
import { readHeldConversations, readLockHeld } from "../src/gemini-lock.ts";
import { museTuple } from "../src/muse-session-stamp.ts";
import { createMuseSessionSync, museBack, museConversations, museInFront, MuseSessions } from "../src/muse-sessions.ts";
import { windowsStartTime } from "../src/process-table-rows.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";

const FIRST = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const SECOND = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";
const posix = { skip: process.platform === "win32", timeout: timeoutMs };
const lsofPath = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "/usr/bin/lsof";

void test("Windows Muse withdraws action proof and clears only after consecutive empty scans", {
  skip: process.platform !== "win32",
}, async context => {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-windows-sync-"));
  context.after(async () => await rm(dataHome, { recursive: true, force: true }));
  let now = 0;
  const muse = new MuseSessions(() => true, dataHome, "win32", () => now);
  const birth = "2026-12-30T05:43:13.4369460Z";
  const startedAtMs = windowsStartTime(birth)!;
  const raw = { agent: "muse", agent_status: "idle" as const, pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1" };
  const pane = { paneId: raw.pane_id, terminalId: raw.terminal_id };
  let reads = 0;
  let refreshes = 0;
  let active: readonly string[] = [FIRST];
  let foregroundDelay = 0;
  let foreground: { entered: () => void; wait: Promise<void> } | undefined;
  const diagnostics: string[] = [];
  let scanOutcome: "success" | "skipped" | "failed" = "success";
  let replacement = false;
  const gate: { pending?: Promise<void> } = {};
  let scanDelay = 0;
  for (const id of [FIRST, SECOND]) {
    const folder = join(dataHome, "muse", "sessions", "2026", "12", "30", id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "session.jsonl"), JSON.stringify({
      stream: { kind: "session", id }, sequence: 6, record_type: "event", payload_type: "session.started",
    }) + "\n");
  }
  const sync = createMuseSessionSync(muse, {
    dataHome,
    read: method => Promise.resolve(method === "pane.get" ? { pane: raw } : { process_info: { shell_pid: 10 } }),
    startedAt: async () => {
      foreground?.entered();
      await foreground?.wait;
      now += foregroundDelay;
      return replacement ? startedAtMs + 1 : startedAtMs;
    },
    refresh: () => { refreshes += 1; },
    onDiagnostic: message => { diagnostics.push(message); },
    windowsTable: async () => {
      reads += 1;
      await gate.pending;
      return [
        { kind: "valid", pid: 10, parentPid: 1, basename: "pwsh.exe", startedAtMs: startedAtMs - 1_000, state: undefined },
        { kind: "valid", pid: 11, parentPid: 10, basename: "muse-bin-1.5.5-R11585.1.exe", startedAtMs, state: undefined },
      ];
    },
    windowsReader: (_pids, folder) => {
      now += scanDelay;
      if (scanOutcome === "skipped") return Promise.resolve("skipped");
      return Promise.resolve(scanOutcome === "failed" ? { failure: { step: "presence", message: "expired" } }
        : { answer: { rows: [{ Pid: 11, Started: birth, Paths: active.map(id => join(folder, "2026", "12", "30", id, ".session.lock")) }] } });
    },
  });
  const event = { event: "agent.list" as const, agents: [raw] };
  const shown = () => (muse.shown(event) as typeof event & { agents: Array<{ agent_session?: unknown }> }).agents[0]?.agent_session;
  const observe = () => sync.observe([{ ...pane, session: muse.conversation(pane.terminalId) }]);
  const recheck = () => { now += 2_000; return observe(); };
  const answer = () => (muse.answer("agent.get", { agent: raw }).agent as typeof raw & { agent_session?: unknown }).agent_session;
  await observe();
  assert.deepEqual(shown(), museTuple(FIRST));
  assert.deepEqual(answer(), museTuple(FIRST));
  scanOutcome = "skipped";
  await recheck();
  assert.equal(answer(), undefined, "a skipped scan withdraws action proof");
  assert.deepEqual(shown(), museTuple(FIRST), "a skipped scan keeps the displayed binding");
  scanOutcome = "failed";
  await recheck();
  assert.deepEqual(shown(), museTuple(FIRST));
  assert.equal(answer(), undefined, "an unreadable scan withdraws the last fresh answer");
  await recheck();
  assert.equal(diagnostics.filter(message => message === "Muse presence files not read.").length, 1);
  scanOutcome = "success";
  await recheck();
  assert.deepEqual(answer(), museTuple(FIRST));
  active = [FIRST, SECOND];
  await recheck();
  assert.deepEqual(shown(), museTuple(FIRST), "two main locks leave the proven binding intact");
  assert.equal(answer(), undefined, "two main locks withdraw the conversation from action checks");
  active = [FIRST];
  await recheck();
  assert.deepEqual(answer(), museTuple(FIRST), "a confirmed single lock restores the answer");
  active = [SECOND];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  foreground = { entered: entered.resolve, wait: release.promise };
  replacement = true;
  const change = recheck();
  await entered.promise;
  try {
    assert.equal(answer(), undefined, "the old action proof is gone before foreground confirmation finishes");
    assert.deepEqual(shown(), museTuple(FIRST));
  } finally {
    release.resolve();
    await change;
    foreground = undefined;
  }
  assert.deepEqual(shown(), museTuple(FIRST), "a replaced process could not confirm the new binding");
  replacement = false;
  foregroundDelay = 10_001;
  await recheck();
  foregroundDelay = 0;
  assert.deepEqual(shown(), museTuple(SECOND));
  assert.equal(answer(), undefined, "a scan can age out before the foreground recheck lets it publish");
  await recheck();
  assert.deepEqual(answer(), museTuple(SECOND));
  active = [];
  await recheck();
  assert.deepEqual(shown(), museTuple(SECOND), "one empty reading cannot clear a displayed conversation");
  assert.equal(answer(), undefined);
  scanOutcome = "skipped";
  await recheck();
  scanOutcome = "success";
  for (let count = 0; count < 4; count += 1) {
    await recheck();
    assert.deepEqual(shown(), museTuple(SECOND), "a skipped scan breaks the empty streak");
  }
  scanDelay = 2_001;
  await recheck();
  scanDelay = 0;
  assert.equal(shown(), null);
  assert.equal(answer(), null);
  const idle = { reads, refreshes };
  await Promise.all([observe(), observe(), observe()]);
  assert.deepEqual({ reads, refreshes }, idle);
  scanOutcome = "skipped";
  await recheck();
  assert.equal(answer(), undefined);
  assert.equal(shown(), null);
  scanOutcome = "success";
  await recheck();
  assert.equal(answer(), null, "the same already proven empty process needs no new streak");
  const paused = Promise.withResolvers<void>();
  gate.pending = paused.promise;
  active = [FIRST];
  const oldPass = recheck();
  const concurrent = observe();
  assert.equal(oldPass, concurrent, "a list during the recheck shares the in-flight pass");
  sync.reset();
  muse.resetWindowsFeed();
  paused.resolve();
  await oldPass;
  assert.equal(shown(), undefined, "the old feed cannot publish after reconnect");
});

void test("Windows Muse publishes healthy panes when another pane read or recheck fails", {
  skip: process.platform !== "win32",
}, async context => {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-windows-pane-failure-"));
  context.after(async () => await rm(dataHome, { recursive: true, force: true }));
  for (const id of [FIRST, SECOND]) {
    const folder = join(dataHome, "muse", "sessions", "2026", "12", "30", id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "session.jsonl"), JSON.stringify({ stream: { id }, payload_type: "session.started" }) + "\n");
  }
  const started = "2026-12-30T05:43:13.4369460Z";
  const birth = windowsStartTime(started)!;
  let now = 0;
  const brokenReads: ("initial" | "recheck")[] = [];
  let brokenPhase: "initial" | "recheck" = "initial";
  let diagnostics = 0;
  const muse = new MuseSessions(() => true, dataHome, "win32", () => now);
  const panes = [{ paneId: "broken", terminalId: "first" }, { paneId: "healthy", terminalId: "second" }];
  const sync = createMuseSessionSync(muse, {
    dataHome,
    read: (method, { pane_id: paneId }) => {
      const broken = paneId === "broken";
      if (method === "pane.get") {
        if (broken) {
          brokenReads.push(brokenPhase);
          if (brokenPhase === "initial" || brokenReads.length === 3) return Promise.reject(new Error("pane closed"));
        }
        return Promise.resolve({ pane: { terminal_id: broken ? "first" : "second", workspace_id: "w1" } });
      }
      return Promise.resolve({ process_info: { shell_pid: broken ? 10 : 20 } });
    },
    startedAt: () => Promise.resolve(birth),
    refresh: () => undefined,
    onDiagnostic: () => { diagnostics += 1; },
    windowsTable: () => Promise.resolve([10, 11, 20, 21].map(pid => ({
      kind: "valid", pid, parentPid: pid % 10 === 0 ? 1 : pid - 1,
      basename: pid % 10 === 0 ? "pwsh.exe" : "muse-bin-1.5.5.exe",
      startedAtMs: pid % 10 === 0 ? birth - 1_000 : birth, state: undefined,
    }))),
    windowsReader: (pids, folder) => Promise.resolve({ answer: { rows: pids.map(Pid => ({
      Pid, Started: started, Paths: [join(folder, "2026", "12", "30", brokenPhase === "initial" ? FIRST : SECOND, ".session.lock")],
    })) } }),
  });
  const observe = () => sync.observe(panes.map(pane => ({ ...pane, session: muse.conversation(pane.terminalId) })));
  const shown = (terminalId: string) => {
    const agent = { agent: "muse", terminal_id: terminalId, pane_id: terminalId, workspace_id: "w1", agent_status: "idle" as const };
    const event = muse.shown({ event: "agent.list", agents: [agent] });
    assert.equal(event.event, "agent.list");
    return event.agents[0]?.agent_session;
  };
  await observe();
  assert.deepEqual(shown("second"), museTuple(FIRST), "a failed initial pane read leaves the healthy binding publishable");
  assert.equal(shown("first"), undefined);

  brokenPhase = "recheck";
  now += 2_000;
  await observe();
  assert.deepEqual(shown("second"), museTuple(SECOND), "a failed foreground recheck leaves the healthy switch publishable");
  assert.equal(shown("first"), undefined);
  assert.deepEqual(brokenReads, ["initial", "recheck", "recheck"]);
  assert.equal(diagnostics, 1, "both failures are logged once for this pane in a feed generation");
});

/** A real Muse data folder, with this process standing for the Muse in one pane. */
async function world(context: test.TestContext, useProcFixture = false) {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-sessions-"));
  const conversations = museConversations(dataHome);
  const procRoot = join(dataHome, "proc");
  await mkdir(conversations.folder, { recursive: true });
  const handles = new Map<string, Awaited<ReturnType<typeof open>>>();
  context.after(async () => {
    for (const handle of handles.values()) await handle.close();
    await rm(dataHome, { recursive: true, force: true });
  });
  const enter = async (id: string) => {
    const file = join(conversations.folder, `${id}.json`);
    await writeFile(file, JSON.stringify({ process_generation_hint: `pid=${state.pid}` }));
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
  const state = { inFront: true, dead: false, pid: process.pid, otherPid: undefined as number | undefined, startedAtMs: 1 as number | undefined, refreshes: 0,
    onRefresh: () => undefined as void, lsofPath,
    diagnostics: [] as string[] };
  const muse = new MuseSessions(() => !state.dead, dataHome);
  const row = { agent: "muse", pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1" };
  type Row = typeof row & { agent_session?: { value: string } };
  let emit: (event: RawFeedEvent) => void = () => undefined;
  const tapped = muse.tapFeed({ nodeId: "node", subscribe: (listener) => { emit = listener; return () => undefined; } });
  let shown: Row = row;
  tapped.subscribe((event) => { if (event.event === "agent.list") shown = event.agents[0] as unknown as Row; },
    { open: () => undefined, closed: () => undefined, error: () => undefined });
  const listed = () => { emit({ event: "agent.list", agents: [row] } as unknown as RawFeedEvent); return shown; };
  const sync = createMuseSessionSync(muse, {
    dataHome, ...(useProcFixture ? { platform: "linux" as const, procRoot } : {}), get lsofPath() { return state.lsofPath; },
    read: (method) => Promise.resolve(method === "pane.get" ? muse.answer(method, { pane: { ...row } })
      : { process_info: { foreground_processes: state.inFront
        ? [{ pid: 2, argv: ["bash", "/opt/muse/bin/muse"] }, { pid: state.pid, argv: ["/opt/muse/bin/muse-bin-1.5.5-R11585.1"] },
          ...(state.otherPid === undefined ? [] : [{ pid: state.otherPid, argv: ["/opt/muse/bin/muse-bin-child"] }])]
        : [{ pid: 3, argv: ["zsh"] }] } }),
    startedAt: () => Promise.resolve(state.startedAtMs),
    refresh: () => { state.refreshes += 1; state.onRefresh(); },
    onDiagnostic: (message) => { state.diagnostics.push(message); },
  });
  const look = async () => {
    sync.statusChanged("w1:p1");
    await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: listed().agent_session?.value }]);
  };
  const list = async () => { await sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: listed().agent_session?.value }]); };
  // The connector's own list and both single reads must agree.
  const single = () => {
    const values = [(muse.answer("agent.get", { agent: row }).agent as Row), (muse.answer("pane.get", { pane: row }).pane as Row),
      muse.answer("agent.list", { agents: [row] }).agents[0] as Row].map((answered) => answered.agent_session?.value);
    assert.equal(new Set(values).size, 1);
    return values[0];
  };
  return { muse, sync, state, enter, close, leave, look, list, listed, single, row, conversations, procRoot };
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

void test("after a swap the list goes from one conversation to the next without a gap, and a single answer between has none", posix, async context => {
  const { state, enter, leave, look, listed, single } = await world(context);
  await enter(FIRST);
  await look();
  const seen: (string | undefined)[] = [];
  state.onRefresh = () => { seen.push(listed().agent_session?.value); };
  // /new and /clear go to another conversation, /resume back to an earlier one; all three remove the old file.
  for (const [from, to] of [[FIRST, SECOND], [SECOND, FIRST]] as const) {
    await leave(from);
    assert.equal(single(), undefined);
    await look();
    assert.equal(listed().agent_session?.value, from, "a reading that finds no file changes no list row");
    await enter(to);
    assert.equal(single(), undefined);
    assert.equal(listed().agent_session?.value, from);
    await look();
    assert.equal(listed().agent_session?.value, to);
    assert.equal(single(), to);
  }
  assert.equal(seen.includes(undefined), false);
});

void test("another Muse that starts, says /new and quits changes nothing in this row", posix, async context => {
  const { enter, leave, look, listed, single, state } = await world(context);
  await enter(FIRST);
  await look();
  const other = ["01a2b7ad-0000-7000-8000-000000000001", "01a2b7ad-0000-7000-8000-000000000002"] as const;
  const mine = state.pid;
  for (const step of [() => enter(other[0]), () => leave(other[0]), () => enter(other[1]), () => leave(other[1])]) {
    state.pid = 7;
    await step();
    state.pid = mine;
    assert.equal(listed().agent_session?.value, FIRST);
    assert.equal(single(), FIRST);
  }
  // Its file for this conversation names the other process now.
  state.pid = 7;
  await enter(FIRST);
  assert.equal(single(), undefined);
  assert.equal(listed().agent_session?.value, FIRST);
});

void test("an unreadable Muse file gives no conversation in a single answer, and one line in the diagnostics", posix, async context => {
  const { state, enter, leave, look, listed, single, conversations } = await world(context);
  await enter(FIRST);
  await look();
  await leave(FIRST);
  assert.equal(single(), undefined);
  assert.deepEqual(state.diagnostics, [], "no file is not a failure");
  // A folder where the file should be cannot be read, by root either.
  await mkdir(join(conversations.folder, `${FIRST}.json`));
  assert.equal(single(), undefined);
  assert.equal(single(), undefined);
  assert.deepEqual(state.diagnostics, ["A Muse conversation file could not be read."]);
  assert.equal(listed().agent_session?.value, FIRST);
});

void test("a sessions folder that cannot be looked at stops no list, and is said once for each Herdr", posix, async context => {
  const home = await mkdtemp(join(tmpdir(), "muse-loop-"));
  context.after(async () => { await rm(home, { recursive: true, force: true }); });
  // A link to itself cannot be followed, by root either.
  await symlink("muse", join(home, "muse"));
  const muse = new MuseSessions(() => true, home);
  const said: string[] = [];
  muse.diagnose = (message) => { said.push(message); };
  muse.herdr("first");
  assert.deepEqual([muse.folderStamp(), muse.folderStamp(), said.length], ["0", "0", 1]);
  muse.herdr("second");
  assert.deepEqual([muse.folderStamp(), said.length], ["0", 2]);
});

void test("a failed or unclear reading changes no list row", posix, async context => {
  const { state, enter, leave, look, listed, single } = await world(context);
  await enter(FIRST);
  await look();
  await enter(SECOND);
  await look();
  assert.equal(listed().agent_session?.value, FIRST, "two held");
  await leave(SECOND);
  state.lsofPath = "/nonexistent/lsof";
  await look();
  assert.equal(listed().agent_session?.value, FIRST, "no lsof");
  assert.equal(single(), FIRST);
});

void test("a Muse row without a conversation is read again at the next list, also after one that came during a pass", posix, async context => {
  const { sync, state, enter, look, list, listed } = await world(context);
  await enter(FIRST);
  await look();
  // Ctrl+Z, long enough that the pane is no longer read for being empty.
  state.inFront = false;
  for (let reading = 0; reading < 6; reading += 1) await list();
  state.inFront = true;
  await list();
  assert.equal(listed().agent_session?.value, FIRST, "after fg");
  state.inFront = false;
  for (let reading = 0; reading < 6; reading += 1) await list();
  const before = state.refreshes;
  const running = list();
  void sync.observe([{ paneId: "w1:p1", terminalId: "term-1", session: undefined }]);
  await running;
  assert.equal(state.refreshes, before + 1);
});

void test("a row loses its conversation when its Muse leaves the front, dies or its Herdr is another", posix, async context => {
  const { muse, state, enter, look, listed, single } = await world(context);
  await enter(FIRST);
  await look();
  muse.herdr("socket-1");
  muse.herdr(undefined);
  assert.equal(listed().agent_session?.value, FIRST);
  muse.herdr("socket-2");
  assert.equal(listed().agent_session, undefined);
  muse.report("w1:p1", FIRST);
  assert.equal(listed().agent_session, undefined, "the old Herdr's pane is not known either");
  await look();
  state.inFront = false;
  await look();
  assert.equal(listed().agent_session, null, "suspended");
  state.inFront = true;
  await look();
  state.dead = true;
  assert.equal(listed().agent_session, null, "killed, its file stays");
  assert.equal(single(), undefined);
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
  // Nor does one that is held: its name is no conversation ID.
  await enter("index");
  assert.deepEqual(await held(), { conversation: FIRST });
  await enter(SECOND);
  assert.equal(await held(), "unknown");
  await close(SECOND);
  // The closed file stays on disk, as after a kill, and holds nothing.
  assert.deepEqual(await held(), { conversation: FIRST });
  assert.equal(await readLockHeld(FIRST, { ...options, lsofPath: "/nonexistent/lsof" }), undefined);
});

void test("a Muse record binds and attaches only where Muse is read", { timeout: timeoutMs }, () => {
  const store: AgentIdentityStoreRead = { kind: "ok", records: [{ cairnAgentId: "01a2b7ab-0000-7000-8000-000000000001",
    herdrSession: "default", agentKind: "muse", tuple: museTuple(FIRST) }] };
  const event = { event: "agent.list" as const, agents: [{ agent: "muse", agent_status: "idle" as const, pane_id: "w1:p1",
    terminal_id: "term-1", workspace_id: "w1", tab_id: "t1", focused: false, cwd: "/srv/work", agent_session: museTuple(FIRST) }] };
  const view = { panes: [{ paneId: "w1:p1", terminalId: "term-1" }], run: undefined, counts: { since: new Map() }, nowMs: 0 };
  const stamp = (museRead: boolean, windows = false) => stampFeedEvent(event, store, "default", undefined, view, undefined, museRead, windows);
  const status = (stamped: ReturnType<typeof stamp>) => stamped.event.event === "agent.list"
    ? stamped.event.agents[0]?.cairn_agent_id_status : undefined;
  assert.equal(status(stamp(true)), "bound");
  assert.deepEqual(stamp(true).attachments, [{ cairnAgentId: store.records[0]?.cairnAgentId,
    attached: { cwd: "/srv/work", working: false } }]);
  assert.equal(status(stamp(true, true)), "bound");
  assert.deepEqual(stamp(true, true).attachments.filter((update) => "attached" in update), []);
  assert.equal(status(stamp(false)), "none");
});

void test("another process in front, or a terminal without a Muse, takes the conversation away", posix, async context => {
  const trust = await world(context);
  await trust.enter(FIRST);
  await trust.look();
  // At the trust dialog a Muse has no file, so its number alone ends the pair, start time or not.
  trust.state.pid = 99_999_999;
  trust.state.startedAtMs = undefined;
  await trust.look();
  assert.equal(trust.listed().agent_session, null);
  const gone = await world(context);
  await gone.enter(FIRST);
  await gone.look();
  gone.muse.listed(new Set());
  assert.equal(gone.listed().agent_session, undefined);
});

void test("a change of the sessions folder alone makes the next list read the pane again", posix, async context => {
  const { enter, close, look, list, listed } = await world(context);
  await enter(FIRST);
  await look();
  await list();
  await close(FIRST);
  await enter(SECOND);
  await list();
  assert.equal(listed().agent_session?.value, SECOND);
});


void test("a direct Muse reply validates the registry against the child that held it", posix, async context => {
  const { muse, state, enter, single, listed, conversations } = await world(context);
  await enter(FIRST);
  const wrapper = state.pid + 1;
  muse.front("w1:p1", "term-1", wrapper, 1);
  muse.report("w1:p1", FIRST, [state.pid]);
  assert.equal(single(), FIRST);
  assert.equal(listed().agent_session?.value, FIRST);
  await writeFile(join(conversations.folder, `${FIRST}.json`), JSON.stringify({ process_generation_hint: `pid=${wrapper}` }));
  assert.equal(single(), undefined);
});

async function foregroundFixture(context: test.TestContext, childParent: number) {
  const fixture = await world(context, true);
  const { state, enter, conversations, procRoot } = fixture;
  const child = 81;
  state.pid = child;
  await enter(FIRST);
  state.pid = 80;
  state.otherPid = child;
  const uid = process.geteuid?.() ?? 501;
  for (const [pid, parent] of [[state.pid, 1], [child, childParent]]) {
    const folder = join(procRoot, String(pid));
    await mkdir(join(folder, "fd"), { recursive: true });
    await writeFile(join(folder, "status"), `PPid:\t${parent}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  }
  await symlink(await realpath(join(conversations.folder, `${FIRST}.json`)), join(procRoot, String(child), "fd", "3"));
  return fixture;
}

void test("Muse resolves one foreground subtree with the wrapper alone or alongside its child", posix, async context => {
  const alone = await foregroundFixture(context, 80);
  alone.state.otherPid = undefined;
  await alone.look();
  assert.equal(alone.listed().agent_session?.value, FIRST);
  assert.equal(alone.single(), FIRST);
  const pair = await foregroundFixture(context, 80);
  await pair.look();
  assert.equal(pair.single(), FIRST);
});

void test("two unrelated Muse foreground processes leave the pane unread", posix, async context => {
  const { look, listed, state } = await foregroundFixture(context, 1);
  await look();
  assert.equal(listed().agent_session, undefined);
  assert.deepEqual(state.diagnostics, ["Muse pane w1:p1: processes not read."]);
});

void test("a Muse scan refreshes the holding PID when the conversation stays the same", posix, async context => {
  const { state, conversations, procRoot, look, single, listed } = await foregroundFixture(context, 80);
  await look();
  assert.equal(single(), FIRST);
  const former = join(procRoot, String(state.otherPid));
  const replacement = 82;
  const replacementFolder = join(procRoot, String(replacement));
  const status = await readFile(join(former, "status"), "utf8");
  await rm(former, { recursive: true });
  await mkdir(join(replacementFolder, "fd"), { recursive: true });
  await writeFile(join(replacementFolder, "status"), status);
  const registry = join(conversations.folder, `${FIRST}.json`);
  await writeFile(registry, JSON.stringify({ process_generation_hint: `pid=${replacement}` }));
  await symlink(await realpath(registry), join(replacementFolder, "fd", "3"));
  state.otherPid = replacement;
  assert.equal(single(), undefined);
  assert.equal(listed().agent_session?.value, FIRST);
  await look();
  assert.equal(single(), FIRST);
});

void test("Muse pane proof requires a routed foreground tree and the registry's actual child holder", posix, async context => {
  const foreground = 80;
  const { conversations, procRoot, state } = await foregroundFixture(context, foreground);
  const options = { platform: "linux" as const, procRoot, dataHome: join(procRoot, "..") };
  const endpoint = "http://127.0.0.1:18317/v1";
  const front = { pid: foreground, argv: ["/opt/muse/muse-bin-1.5.5-R11585.1", "--base-url", endpoint] };
  const child = { pid: state.otherPid, argv: ["/opt/muse/muse-bin-1.5.5-R11585.1"] };
  assert.equal(await museInFront({ foreground_processes: [child, front] }, options), foreground);
  const proof = (argv: readonly string[]) => museBack({ foreground_processes: [{ pid: foreground,
    argv: ["/opt/muse/muse-bin-1.5.5-R11585.1", ...argv] }] }, options);
  assert.equal(await proof(["--base-url", endpoint]), FIRST);
  assert.equal(await proof([]), false);
  assert.equal(await proof(["--base-url", "https://127.0.0.1:18317/v1"]), false);
  await writeFile(join(conversations.folder, `${FIRST}.json`), JSON.stringify({ process_generation_hint: `pid=${foreground}` }));
  assert.equal(await proof(["--base-url", endpoint]), undefined);
  await writeFile(join(conversations.folder, `${FIRST}.json`), "{");
  assert.equal(await proof(["--base-url", endpoint]), undefined);
});

void test("Muse lock ignores a connector serve grandchild but sees the same holder outside its tree", posix, async context => {
  const { conversations, procRoot } = await foregroundFixture(context, 80);
  const uid = process.geteuid?.() ?? 501;
  const status = (parent: number) => `PPid:\t${parent}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
  const connector = join(procRoot, String(process.pid));
  await mkdir(join(connector, "fd"), { recursive: true });
  await writeFile(join(connector, "status"), status(1));
  const wrapper = join(procRoot, "80", "status");
  await writeFile(wrapper, status(process.pid));
  const options = { platform: "linux" as const, procRoot, conversations, includeDescendants: true };
  assert.equal(await readLockHeld(FIRST, options), false);
  await writeFile(wrapper, status(1));
  assert.equal(await readLockHeld(FIRST, options), true);
});
