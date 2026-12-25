import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionTokens, SessionTokensQuery } from "@cairn/contract/fleet";
import type { StoredSnapshot } from "@cairn/contract/tracked-work";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";
import { SessionTicketStore } from "../src/session-ticket-store.ts";
import { askBuildSessions, buildSessionsOf, type AskSessionTokens } from "../src/tracked-work-build-tokens.ts";
import type { MergedPull } from "../src/tracked-work-review-tokens.ts";

const MINUTE = 60_000;
const MERGED = 60;
const iso = (minute: number) => new Date(minute * MINUTE).toISOString();
/** One pass of the session table: at a minute, what `box` shows, or another machine after an @. No ticket is an unknown one. */
type Pass = readonly [at: number, ticket?: string, session?: string | null, kind?: string];
type Snapshot = StoredSnapshot<"build-tokens">;

function sessionTable(context: TestContext, passes: readonly Pass[]): SessionTicketStore {
  const folder = mkdtempSync(join(tmpdir(), "cairn-build-tokens-"));
  const store = new SessionTicketStore({ path: join(folder, "session-tickets.sqlite") });
  context.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  for (const [at, ticket = "", session = "s1", agentKind = "claude"] of passes) {
    const [key, nodeId = "box"] = ticket.split("@");
    const message = { agentId: `pane-${String(session)}`, agentName: "lane", sessionId: session, agentKind, cairnAgentIdStatus: "bound", ticket: key === "" ? { status: "unknown" } : { status: "known", key } };
    store.record({ roster: [{ nodeId, message } as unknown as AttributedAgentStateMessage], stamping: new Set([nodeId]), notReporting: new Map() }, at * MINUTE);
  }
  return store;
}

const PULL: MergedPull = { repository: "trig-point/cairn", number: 1, mergedAt: iso(MERGED), ticket: { issueRef: { connectionId: "linear", externalId: "one" }, key: "CAI-1" } };
const counted = (output: number, writtenAt = MERGED + 1, partial?: true): SessionTokens => ({ state: "counted", newInput: 1, cachedInput: 2, output, lastWrittenAt: iso(writtenAt), ...partial && { partial } });

/** One read at a minute: what each machine was asked, as `machine: session from-to`, and the snapshot to store. */
async function readAt(sessions: SessionTicketStore, before: Snapshot | null, at: number, answer: (nodeId: string, queries: readonly SessionTokensQuery[]) => ReturnType<AskSessionTokens>) {
  const asked: string[] = [];
  const ask: AskSessionTokens = (nodeId, queries) => {
    asked.push(...queries.map(({ sessionId, spans }) => `${nodeId}: ${sessionId} ${spans.map(({ from, to }) => `${Date.parse(from) / MINUTE}-${Date.parse(to) / MINUTE}`).join(" ")}`));
    return answer(nodeId, queries);
  };
  const pulls = buildSessionsOf([PULL], ({ key }) => [key, "OLD-1"], { sessions, ask }, before);
  assert.ok(pulls !== null);
  const snapshot = await askBuildSessions(pulls, ask, () => new Date(at * MINUTE), new AbortController().signal, () => {});
  return { asked, snapshot, sessions: snapshot.pullRequests[0]!.sessions };
}

const SPANS: readonly Readonly<{ name: string; passes: readonly Pass[]; asked: readonly string[]; gaps?: readonly (string | null)[]; unknownTime?: true }>[] = [
  { name: "a session with two tickets is asked only for its times on this one", passes: [[0, "CAI-1"], [10, "CAI-1"], [11, "CAI-2"], [20, "CAI-2"], [21, "CAI-1"], [30, "CAI-1"]], asked: ["box: s1 0-10 21-30"] },
  { name: "a session that goes on after the merge ends at the merge, and a later one does not count", passes: [[50, "CAI-1"], [90, "CAI-1"], [91, "CAI-1", "late"], [99, "CAI-1", "late"]], asked: ["box: s1 50-60"] },
  { name: "rows that overlap after the clock went back become one span", passes: [[10, "CAI-1"], [20, "CAI-1"], [21, "CAI-2"], [5, "CAI-1"], [15, "CAI-1"]], asked: ["box: s1 5-20"] },
  { name: "a moved session is asked on each machine for its own time, and no time twice", passes: [[0, "CAI-1"], [10, "CAI-1"], [8, "CAI-1@lab"], [20, "CAI-1@lab"]], asked: ["box: s1 0-10", "lab: s1 10-20"], gaps: [null, null] },
  { name: "times under the key the ticket had before it moved count too", passes: [[0, "OLD-1"], [10, "OLD-1"], [11, "CAI-1"], [20, "CAI-1"]], asked: ["box: s1 0-10 11-20"] },
  { name: "time on an unknown ticket is left out and named", passes: [[0], [9], [10, "CAI-1"], [20, "CAI-1"]], asked: ["box: s1 10-20"], unknownTime: true },
  { name: "an agent without a session, one seen once and a kind that no machine can be asked for are named and not asked", passes: [[0, "CAI-1", null], [1, "CAI-1", "once"], [2, "CAI-1", "odd", "aider"], [9, "CAI-1", "odd", "aider"]], asked: [], gaps: ["no-session-id", "seen-once", "no-reader"] },
  { name: "a ticket without a row has no session", passes: [[0, "CAI-2"], [9, "CAI-2"]], asked: [], gaps: [] },
];

void test("a machine is asked for the times in which a session held the ticket, up to the merge", async (context) => {
  for (const { name, passes, asked, gaps = [null], unknownTime = false } of SPANS) {
    const read = await readAt(sessionTable(context, passes), null, 100, (_nodeId, queries) => Promise.resolve(queries.map(() => counted(3))));
    assert.deepEqual([read.asked.sort(), read.sessions.map(({ gap }) => gap), read.sessions.some((entry) => entry.unknownTime)], [asked, gaps, unknownTime], name);
  }
});

void test("an answer is final only when it is whole and was asked an hour after the last span ended, and all else is asked again after an hour", async (context) => {
  const store = sessionTable(context, [[0, "CAI-1"], [30, "CAI-1"]]);
  const off = () => Promise.resolve("off" as const);
  const says = (answer: SessionTokens) => () => Promise.resolve([answer]);
  type Step = readonly [at: number, answer: () => ReturnType<AskSessionTokens>, asked: number, output: number | null, gap: string | null, final: boolean];
  // The session wrote nothing after minute 20, ten minutes before it was last seen.
  const quiet: readonly Step[] = [[40, says(counted(8, 20)), 1, 8, null, false], [99, off, 0, 8, null, false], [100, says(counted(8, 20)), 1, 8, null, true], [900, off, 0, 8, null, true]];
  const failing: readonly Step[] = [
    [100, off, 1, null, "machine-off", false], [105, says(counted(5, 31, true)), 1, 5, "partial", false], [110, off, 0, 5, "partial", false],
    [165, () => Promise.reject(new Error("the machine went away")), 1, 5, "not-reached", false], [225, says({ state: "not-counted", reason: "file-missing" }), 1, 5, "file-missing", false], [285, says(counted(8)), 1, 8, null, true],
  ];
  let before: Snapshot | null = null;
  for (const steps of [quiet, failing]) {
    before = null;
    for (const [at, answer, asked, output, gap, final] of steps) {
      const read = await readAt(store, before, at, answer);
      assert.deepEqual([read.asked.length, read.sessions.map((entry) => [entry.counts?.output ?? null, entry.gap, entry.final])], [asked, [[output, gap, final]]], `minute ${at}`);
      before = read.snapshot;
    }
  }
  store.record({ roster: [{ nodeId: "box", message: { agentId: "pane-s1", sessionId: "s1", agentKind: "claude", ticket: { status: "known", key: "CAI-1" } } } as unknown as AttributedAgentStateMessage], stamping: new Set(["box"]), notReporting: new Map() }, 40 * MINUTE);
  const grown = await readAt(store, before, 901, says(counted(9)));
  assert.deepEqual([grown.asked, grown.sessions[0]!.counts?.output], [["box: s1 0-40"], 9], "a last-seen time stored late opens the answer again");
});

void test("33 sessions of a machine are two requests, one after the other, while another machine is asked on its own", async (context) => {
  const many = Array.from({ length: 33 }, (_slot, index) => `s${index}`);
  const store = sessionTable(context, [...many, "far"].flatMap((session, index): Pass[] => [0, 1].map((step) => [index + step, session === "far" ? "CAI-1@lab" : "CAI-1", session])));
  const sizes: string[] = [];
  let running = 0;
  const farAsked = Promise.withResolvers<void>();
  const read = await readAt(store, null, 100, async (nodeId, queries) => {
    sizes.push(`${nodeId} ${queries.length}`);
    if (nodeId === "lab") {
      farAsked.resolve();
      return "off";
    }
    running += 1;
    assert.equal(running, 1, "one request to a machine at a time");
    // Never answers when the machines are asked one after the other.
    await farAsked.promise;
    running -= 1;
    return queries.map(({ sessionId }) => counted(Number(sessionId.slice(1))));
  });
  assert.deepEqual(sizes.sort(), ["box 1", "box 32", "lab 1"]);
  assert.deepEqual(read.sessions.map(({ sessionId, counts }) => [sessionId, counts?.output]), [...many.map((session, index) => [session, index]), ["far", undefined]]);
});

void test("a session with 65 spans is asked in two parts of the most a machine takes", async (context) => {
  const passes = Array.from({ length: 65 }, (_slot, index): Pass[] => [[index * 0.75, "CAI-1"], [index * 0.75 + 0.25, "CAI-1"], [index * 0.75 + 0.5, "CAI-2"]]).flat();
  const read = await readAt(sessionTable(context, passes), null, 100, (_nodeId, queries) => Promise.resolve(queries.map(({ spans }) => counted(spans.length))));
  assert.deepEqual(read.sessions.map(({ counts }) => counts?.output), [64, 1]);
});

void test("after a request without an answer the rest of the machine waits for the next read, which goes on with it", async (context) => {
  const many = Array.from({ length: 33 }, (_slot, index) => `s${index}`);
  const store = sessionTable(context, many.flatMap((session, index): Pass[] => [0, 1].map((step) => [index + step, "CAI-1", session])));
  const first = await readAt(store, null, 100, () => Promise.resolve("failed"));
  const second = await readAt(store, first.snapshot, 105, (_nodeId, queries) => Promise.resolve(queries.map(() => counted(3))));
  assert.deepEqual([first.asked.length, second.asked.length, second.sessions.filter(({ counts }) => counts !== null).map(({ sessionId }) => sessionId)], [32, 1, ["s32"]]);
});
