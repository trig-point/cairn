import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { directorInboxDisposition, type DirectorInboxMessage } from "../src/director-inbox.ts";
import { LaneAutoClose } from "../src/router/lane-auto-close.ts";
import { ReportAttemptSource } from "../src/router/report-prompts.ts";

type Options = ConstructorParameters<typeof LaneAutoClose>[0];
type Inbox = Parameters<typeof directorInboxDisposition>[0];

const NODE = "lane-machine";
const DIRECTOR = { kind: "session", node: NODE, value: JSON.stringify(["claude", "session-director"]) } as const;
const target = { nodeId: NODE, sessionId: "session-director", occurrenceId: "director" };
const row = (name: string, extra: object = {}) => ({ name, agentId: name, occurrenceId: name, sessionId: `session-${name}`,
  agentKind: "claude", state: "idle", role: "lane", ...extra });
const parent = { kind: "name", node: NODE, value: "director" } as const;

/** The composed pair: an inbox that announces what it stores, and the close that listens. */
function world(context: TestContext, saved = "reopenable") {
  const directory = mkdtempSync(join(tmpdir(), "lane-auto-close-"));
  const director = row("director", { role: "director" });
  const lanes = ["lane-a", "lane-b"].map(name => row(name, { parentRef: parent }));
  const rows = [director, row("director-2", { role: "director" }), ...lanes];
  let named: { kind: "session"; node: string; value: string } = DIRECTOR;
  const listeners: Parameters<Options["feed"]["onAuthoritativeList"]>[0][] = [];
  const closed: string[] = [];
  const notices: string[] = [];
  const scheduled: (() => void)[] = [];
  const messages = new ReportAttemptSource(error => { throw error; });
  const feed = {
    getRoster: () => rows.map(message => ({ nodeId: NODE, message })),
    onAuthoritativeList: (listener: typeof listeners[number]) => { listeners.push(listener); return () => undefined; },
    subscribe: () => () => undefined,
    locateOccurrence: (_node: string, occurrenceId: string) => ({ sessionId: `session-${occurrenceId}`, agentStatus: "idle" }),
    lookupKillTarget: (_node: string, agentId: string) => ({ announced: true, occurrenceId: agentId, agentStatus: "idle", paneId: `pane-${agentId}`, generation: 1 }),
    laneCountInventory: () => [],
    registerPendingKill: () => ({ remove: () => undefined, markWriteAttempted: () => undefined }),
  };
  const autoClose = () => new LaneAutoClose({
    feed: feed as unknown as Options["feed"],
    reports: { onReportAttempts: () => () => undefined, submitNotice: (_target, text) => { notices.push(text); } },
    messageSources: [messages],
    reservations: { autoCloseAttempt: () => ({ kind: saved, key: "key", command: "reopen", permissionMode: "default" }), settleAutoClose: () => true } as unknown as Options["reservations"],
    leases: { claim: () => ({ type: "lease.granted", epoch: 1 }), release: () => undefined, authorizeSessionMutation: () => ({ ok: true }) } as unknown as Options["leases"],
    input: { runInAgentOrder: (_node, _session, _occurrence, run) => run() },
    port: { closePane: (request: { paneId: string }) => { closed.push(request.paneId); return Promise.resolve({ kind: "accepted" }); } } as unknown as Options["port"],
    diagnostics: () => undefined, departureDeadlineMs: 1, timer: callback => { scheduled.push(callback); return () => undefined; },
  });
  const inbox = () => directorInboxDisposition({
    path: join(directory, "inbox.sqlite"),
    hosted: true, attempts: messages,
    feed: feed as unknown as Inbox["feed"], identities: { alternateRef: () => undefined } as unknown as Inbox["identities"],
    asks: { readDirectorDesignation: () => ({ ref: named }) } as unknown as Inbox["asks"], crewFor: () => undefined, onError: error => { throw error; } });
  const opened = [inbox()];
  let closer = autoClose();
  context.after(() => {
    closer.close();
    for (const each of opened) each.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const message = (text: string, lane = "lane-a"): DirectorInboxMessage => ({ id: randomUUID(), sender: { kind: "session", node: NODE, value: lane },
    name: lane, machine: NODE, text, report: { sender: { nodeId: NODE, sessionId: `session-${lane}`, occurrenceId: lane }, target } });
  return {
    message, notices, messages,
    post: (sent: DirectorInboxMessage) => opened.at(-1)!.postMessage(sent),
    restart() { closer.close(); opened.at(-1)!.close(); closer = autoClose(); opened.push(inbox()); },
    /** The human names another director, and the lane moves under it. */
    moveToNewDirector() {
      named = { ...DIRECTOR, value: JSON.stringify(["claude", "session-director-2"]) };
      lanes[0]!.parentRef = { ...parent, value: "director-2" };
    },
    moreWork() { closer.inputWritten(NODE, "lane-a", true); },
    moveLane() { lanes[0]!.parentRef = { ...parent, value: "lane-b" }; },
    /** Every lane ends its turn, then whatever was scheduled runs. */
    async finish() {
      for (const listener of listeners) listener({ nodeId: NODE, complete: false,
        turns: lanes.map(lane => ({ lane, status: "idle", completed: true, recovered: false })) } as unknown as Parameters<typeof listener>[0]);
      for (const run of scheduled.splice(0)) run();
      await new Promise<void>(resolve => { setImmediate(resolve); });
      return closed;
    },
  };
}

const DONE = `DONE ${"a".repeat(40)} https://github.com/trig-point/cairn/pull/1\nthe fix is in`;

void test("a DONE stored in the director's inbox closes the lane that sent it, whatever sender its text names", async context => {
  const live = world(context);
  live.post(live.message(`lane-b to director: ${DONE}`));
  assert.deepEqual(await live.finish(), ["pane-lane-a"]);
});

void test("a lane whose parent changed since it started is not closed", async context => {
  const live = world(context);
  live.moveLane();
  live.post(live.message(DONE));
  assert.deepEqual(await live.finish(), []);
});

void test("a DONE stored before a restart closes its lane when it is stored again", async context => {
  const live = world(context);
  const sent = live.message(DONE);
  live.post(sent);
  live.restart();
  live.post(sent);
  assert.deepEqual(await live.finish(), ["pane-lane-a"]);
});

void test("a try of a message that typed nothing does not tell the parent that the lane stays open", async context => {
  const live = world(context);
  await live.finish();
  const attemptId = "try-1";
  live.messages.announce(listener => listener.queued({ attemptId, sendId: attemptId, senderNodeId: NODE,
    sender: { nodeId: NODE, sessionId: "session-lane-a", occurrenceId: "lane-a" }, target, completionHeadline: "DONE" }));
  live.messages.announce(listener => listener.settled(attemptId, "not-written", false));
  assert.deepEqual(live.notices, []);
});

void test("a repeat does not close a lane for a director whose inbox does not hold its message", async context => {
  const live = world(context);
  const sent = live.message(DONE);
  live.post(sent);
  live.restart();
  live.moveToNewDirector();
  live.post({ ...sent, report: { ...sent.report!, target: { nodeId: NODE, sessionId: "session-director-2", occurrenceId: "director-2" } } });
  assert.deepEqual(await live.finish(), []);
});

void test("an old DONE repeated while the host runs does not close a lane that got more work", async context => {
  const live = world(context);
  const sent = live.message(DONE);
  live.post(sent);
  live.moreWork();
  live.post(sent);
  assert.deepEqual(await live.finish(), []);
});

void test("the parent hears that a lane stays open only after its message was typed", context => {
  const live = world(context, "not-reopenable");
  const tryMessage = (attemptId: string, outcome: "written" | "not-written") => {
    live.messages.announce(listener => listener.queued({ attemptId, sendId: attemptId, senderNodeId: NODE,
      sender: { nodeId: NODE, sessionId: "session-lane-a", occurrenceId: "lane-a" }, target, completionHeadline: "DONE" }));
    assert.deepEqual(live.notices, []);
    live.messages.announce(listener => listener.settled(attemptId, outcome, false));
  };
  tryMessage("try-1", "not-written");
  assert.deepEqual(live.notices, []);
  tryMessage("try-2", "written");
  assert.deepEqual(live.notices, ["Automated notice: one-shot lane lane-a stays open: it could not be reopened."]);
});
