import { stampAgentReadings } from "../src/agent-readings.ts";
import { ClaudeSessionStatusReader } from "../src/claude-session-status.ts";
import { LaunchReadback } from "../src/launch-readback.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, parseRawFeedEvent, serializeFrame, type FeedEventListener, type RawAgentSnapshot } from "@cairn/contract/fleet";
import { PaidPaneReader } from "../src/model-gateway/paid-panes.ts";
import { paidConversationsPath } from "../src/paid-conversations.ts";

import { herdrSessionSourceFor } from "@cairn/contract";
import {
  readAgentIdentities,
  recordAgentIdentity,
  recordSessionRotations,
  rewriteIdentityHints,
  type AgentIdentityRecord,
  type SessionRotation,
} from "../src/agent-identities.ts";
import { label, sessionRotations, stamp, stampFeedEvent } from "../src/agent-identity-binder.ts";
import { HerdrRun } from "../src/herdr-run.ts";
import { createAgentIdentities, IdentityHintWriter } from "../src/agent-identity-runtime.ts";
import { mergeDispatchRoster } from "../src/dispatch-roster.ts";
import type { HerdrDaemonClient } from "@cairn/herdr-client";
import { fakeSockets } from "./support/fake-socket.mts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { nextShutdownMessage, shutdownFixture } from "./support/shutdown-fixture.mts";

const CLAUDE_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const CODEX_ID = "0d1c2b3a-4e5f-4061-a728-39404a5b6c7d";
const CLAUDE_SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const CODEX_THREAD = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";

function agent(
  terminal: string,
  pane: string,
  kind: "claude" | "codex",
  session: string | undefined,
  name: string | null = `${kind}-lane`,
): RawAgentSnapshot {
  return {
    terminal_id: terminal,
    pane_id: pane,
    workspace_id: pane.split(":")[0] ?? "w1",
    agent_status: "idle",
    agent: kind,
    name,
    ...(session === undefined
      ? {}
      : { agent_session: { agent: kind, source: `herdr:${kind}`, kind: "id", value: session } }),
  };
}

function record(
  cairnAgentId: string,
  kind: "claude" | "codex",
  session: string,
  hints: Partial<AgentIdentityRecord> = {},
): AgentIdentityRecord {
  return {
    cairnAgentId,
    herdrSession: "default",
    agentKind: kind,
    tuple: { agent: kind, source: `herdr:${kind}`, kind: "id", value: session },
    launchPaneId: "w1:p1",
    ...hints,
  };
}

const CLAUDE_LIST = { event: "agent.list", agents: [agent("term-1", "w1:p1", "claude", CLAUDE_SESSION)] } as const;
const RECORDS = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { lastName: "claude-lane" }), record(CODEX_ID, "codex", CODEX_THREAD, { launchPaneId: "w2:p1" })];

void test("a Claude agent binds at detection, when its recorded session is listed once", () => {
  assert.deepEqual(stamp([agent("term-1", "w1:p1", "claude", CLAUDE_SESSION)], RECORDS), [
    { cairnAgentId: CLAUDE_ID, status: "bound" },
  ]);
});

void test("a Codex agent before its first turn carries no ID and reads unproven in its launch pane", () => {
  const list = [agent("term-2", "w2:p1", "codex", undefined)];
  const stamps = stamp(list, RECORDS);
  assert.deepEqual(stamps, [{ cairnAgentId: null, status: "none" }]);
  assert.deepEqual(label(list, RECORDS, stamps), [{ cairnAgentId: null, status: "unproven" }]);
});

void test("a Codex agent binds on the first list that shows its thread after its first turn", () => {
  assert.deepEqual(stamp([agent("term-2", "w2:p1", "codex", CODEX_THREAD)], RECORDS), [
    { cairnAgentId: CODEX_ID, status: "bound" },
  ]);
});

void test("a herdr rename keeps the ID", () => {
  const before = stamp([agent("term-1", "w1:p1", "claude", CLAUDE_SESSION, "lane-a")], RECORDS);
  const after = stamp([agent("term-1", "w1:p1", "claude", CLAUDE_SESSION, "lane-renamed")], RECORDS);
  assert.deepEqual(after, before);
  assert.equal(after[0]?.cairnAgentId, CLAUDE_ID);
});

void test("after a herdr restart a unique resume binds with its new terminal and pane (the 9.12 rule)", () => {
  const agents = [
    agent("term-restarted", "w7:p3", "claude", CLAUDE_SESSION, null),
    agent("term-reused", "w1:p1", "claude", "other-session", null),
    agent("term-unknown", "w2:p1", "codex", undefined, null),
  ];
  const { event, hints } = stampFeedEvent({ event: "agent.list", agents }, { kind: "ok", records: RECORDS }, "default");
  assert.ok(event.event === "agent.list");
  assert.deepEqual(event.agents.map((row) => [row.cairn_agent_id, row.cairn_agent_id_status, row.name, row.restored_name]),
    [[CLAUDE_ID, "bound", null, "claude-lane"], [null, "none", null, undefined], [null, "unproven", null, undefined]]);
  assert.deepEqual(hints, [{ cairnAgentId: CLAUDE_ID, lastBoundTerminalId: "term-restarted", lastBoundPaneId: "w7:p3" }]);
});

void test("a Gemini session left on a restored shell moves no record until that terminal's agy holds its lock", () => {
  const session = { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: CLAUDE_SESSION };
  const listed = { ...agent("term-restarted", "w1:p1", "claude", undefined), agent: "agy", agent_session: session };
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { agentKind: "gemini", tuple: session, launchTerminalId: "term-old",
    lastBoundTerminalId: "term-old", lastBoundPaneId: "w1:p1" })];
  const stamped = (proven: boolean, rows = records) => {
    const { event, hints } = stampFeedEvent({ event: "agent.list", agents: [listed] }, { kind: "ok", records: rows }, "default",
      undefined, undefined, () => proven);
    assert.ok(event.event === "agent.list");
    return [event.agents[0]?.cairn_agent_id, hints.length];
  };
  assert.deepEqual(stamped(false), [null, 0]);
  assert.deepEqual(stamped(true), [CLAUDE_ID, 1]);
  // Cairn's own start in this terminal needs no lock: a new conversation holds none yet.
  assert.deepEqual(stamped(false, [{ ...records[0]!, launchTerminalId: "term-restarted" }]), [CLAUDE_ID, 1]);
});

void test("a blank saved name falls back to a unique roster match for the bound identity and pane", () => {
  const roster = { cairnAgentId: CLAUDE_ID, pane: "w7:p3", parentName: "orch" };
  const agents = [agent("term-restarted", roster.pane, "claude", CLAUDE_SESSION, null)];
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { lastName: " \t" })];
  const { event } = stampFeedEvent({ event: "agent.list", agents }, { kind: "ok", records }, "default");
  for (const [entries, expected, scenario] of [
    [[["lane", roster]], "lane", "unique match"],
    [[["lane", roster], ["other", roster]], undefined, "duplicate matches"],
    [[["lane", { ...roster, cairnAgentId: CODEX_ID }]], undefined, "wrong identity"],
    [[["lane", { ...roster, pane: "w7:p4" }]], undefined, "wrong pane"],
  ] as const) {
    const merged = mergeDispatchRoster(event, new Map(entries), "mac");
    assert.equal(merged.event === "agent.list" ? merged.agents[0]?.restored_name : assert.fail(merged.event), expected, scenario);
  }
});

void test("two resumes of one conversation, or a tuple listed twice, bind neither", () => {
  const list = [
    agent("term-1", "w1:p1", "codex", CODEX_THREAD),
    agent("term-9", "w9:p1", "codex", CODEX_THREAD),
  ];
  assert.deepEqual(stamp(list, RECORDS), [
    { cairnAgentId: null, status: "unproven" },
    { cairnAgentId: null, status: "unproven" },
  ]);
});

void test("two records holding one tuple bind nothing", () => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION), record(CODEX_ID, "claude", CLAUDE_SESSION)];
  assert.deepEqual(stamp([agent("term-1", "w1:p1", "claude", CLAUDE_SESSION)], records), [
    { cairnAgentId: null, status: "unproven" },
  ]);
});

void test("a replacement with a new or absent session is never bound", () => {
  const replacement = agent("term-5", "w1:p1", "claude", "fresh-session");
  assert.equal(stamp([replacement], RECORDS)[0]?.status, "none");
});

void test("with an unrotated store, a /clear changes the session, so the agent reads unproven in its last bound terminal", () => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" })];
  const list = [agent("term-1", "w1:p1", "claude", "26e470f8-3584-4d93-a139-7b1d0b704f1d")];
  const stamps = stamp(list, records);
  assert.deepEqual(stamps, [{ cairnAgentId: null, status: "none" }]);
  assert.deepEqual(label(list, records, stamps), [{ cairnAgentId: null, status: "unproven" }]);
});

void test("a session of another agent kind never matches a record", () => {
  const listed: RawAgentSnapshot = {
    ...agent("term-1", "w1:p1", "codex", undefined),
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: CLAUDE_SESSION },
  };
  assert.equal(stamp([listed], RECORDS)[0]?.status, "none");
});

void test("only the list's own herdr session's records are read", () => {
  const { event } = stampFeedEvent(CLAUDE_LIST, { kind: "ok", records: RECORDS }, "cairn-headless");
  assert.equal(event.event === "agent.list" ? event.agents[0]?.cairn_agent_id_status : undefined, "none");
});

void test("an unreadable store stamps every agent store-unreadable with no ID", () => {
  const { event } = stampFeedEvent(CLAUDE_LIST, { kind: "unreadable", reason: "not JSON" }, "default");
  assert.ok(event.event === "agent.list");
  assert.deepEqual([event.agents[0]?.cairn_agent_id, event.agents[0]?.cairn_agent_id_status], [null, "store-unreadable"]);
});

void test("a finished turn's completion_seq survives stamping, readable store or not", () => {
  const list = { event: "agent.list", agents: [{ ...CLAUDE_LIST.agents[0], completion_seq: 4785 }] } as const;
  for (const store of [{ kind: "ok", records: RECORDS }, { kind: "unreadable", reason: "not JSON" }] as const) {
    const { event } = stampFeedEvent(list, store, "default");
    assert.ok(event.event === "agent.list");
    assert.equal(event.agents[0]?.completion_seq, 4785);
  }
});

void test("events other than a complete list pass through unstamped", () => {
  const event = { event: "pane.closed", data: { pane_id: "w1:p1", workspace_id: "w1" } } as const;
  assert.equal(stampFeedEvent(event, { kind: "ok", records: RECORDS }, "default").event, event);
});

const BYPASS_LAUNCH = { launchTerminalId: "term-1", permissionMode: "bypass" } as const;

/** The records as a restarted connector reads them: written, hinted and read back through the store file. */
async function reloaded(t: test.TestContext, records: readonly AgentIdentityRecord[]): Promise<readonly AgentIdentityRecord[]> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-binder-reload-"));
  t.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent-identities.json");
  for (const entry of records) {
    const { lastBoundTerminalId, lastBoundPaneId, ...launched } = entry;
    assert.deepEqual(await recordAgentIdentity(path, launched, []), { kind: "recorded" });
    if (lastBoundTerminalId !== undefined && lastBoundPaneId !== undefined) {
      await rewriteIdentityHints(path, [{ cairnAgentId: entry.cairnAgentId, lastBoundTerminalId, lastBoundPaneId }]);
    }
  }
  const read = await readAgentIdentities(path);
  assert.equal(read.kind, "ok");
  return read.kind === "ok" ? read.records : [];
}

void test("a bypass agent is marked on its launch terminal while its launch session is listed, and a default record adds nothing", () => {
  const records = [
    record(CLAUDE_ID, "claude", CLAUDE_SESSION, BYPASS_LAUNCH),
    record(CODEX_ID, "codex", CODEX_THREAD, { launchPaneId: "w2:p1", launchTerminalId: "term-2" }),
  ];
  const agents = [...CLAUDE_LIST.agents, agent("term-2", "w2:p1", "codex", CODEX_THREAD)];
  assert.deepEqual(marks(agents, records), ["bypass", undefined]);
});

void test("a later process in the bypass launch's terminal with a new session never inherits the mark, across a reload", async (t) => {
  const replacement = agent("term-1", "w1:p1", "claude", "26e470f8-3584-4d93-a139-7b1d0b704f1d", "plain-claude");
  const beforeFirstBind = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, BYPASS_LAUNCH)];
  const afterHint = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { ...BYPASS_LAUNCH, lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" })];
  for (const records of [beforeFirstBind, afterHint, await reloaded(t, beforeFirstBind), await reloaded(t, afterHint)]) {
    assert.deepEqual(marks([replacement], records), [undefined], JSON.stringify(records));
  }
});

void test("the launch's session listed on any other terminal carries no mark, even when it binds there", () => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, BYPASS_LAUNCH)];
  const resumedElsewhere = [agent("term-9", "w9:p1", "claude", CLAUDE_SESSION, null)];
  assert.deepEqual(stamp(resumedElsewhere, records), [{ cairnAgentId: CLAUDE_ID, status: "bound" }]);
  assert.deepEqual(marks(resumedElsewhere, records), [undefined]);
});

const LAUNCH_PROCESS = { pid: 4242, startedAtMs: 1_791_300_000_000 };
const CLEARED_SESSION = "8f8a9d5e-2b1c-4e3f-9a7b-6c5d4e3f2a1b";
const PROCESS_LAUNCH = { ...BYPASS_LAUNCH, launchProcess: LAUNCH_PROCESS };

type Reading = Readonly<{ process: Readonly<{ pid: number; startedAtMs: number }>; listedSession: string | undefined }>;

function marks(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  readings: Readonly<Record<string, Reading>> = {},
): readonly (string | undefined)[] {
  const stamped = stampFeedEvent({ event: "agent.list", agents }, { kind: "ok", records }, "default", (terminal: string) => readings[terminal]);
  assert.ok(stamped.event.event === "agent.list");
  return stamped.event.agents.map((listed) => listed.permission_mode);
}

void test("a /clear keeps the mark: the launch's own process, read under the new session, across repeated lists and a reload", async (t) => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, PROCESS_LAUNCH)];
  const cleared = [agent("term-1", "w1:p1", "claude", CLEARED_SESSION)];
  const readings = { "term-1": { process: LAUNCH_PROCESS, listedSession: CLEARED_SESSION } };
  for (const read of [records, records, records, await reloaded(t, records)]) {
    assert.deepEqual(marks(cleared, read, readings), ["bypass"], JSON.stringify(read));
  }
});

void test("a replacement process in the launch terminal is unmarked, with a new session or the launch's own", () => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, PROCESS_LAUNCH)];
  const replacement = { pid: 5151, startedAtMs: LAUNCH_PROCESS.startedAtMs + 60_000 };
  for (const session of [CLEARED_SESSION, CLAUDE_SESSION]) {
    const readings = { "term-1": { process: replacement, listedSession: session } };
    assert.deepEqual(marks([agent("term-1", "w1:p1", "claude", session)], records, readings), [undefined], session);
  }
});

const DEFAULT_LAUNCH = { launchTerminalId: "term-1" } as const;

void test("a default launch's process is recorded from a reading under its own session, and it never gets the Bypass mark", () => {
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, DEFAULT_LAUNCH)];
  const agents = [agent("term-1", "w1:p1", "claude", CLAUDE_SESSION)];
  const readings = { "term-1": { process: LAUNCH_PROCESS, listedSession: CLAUDE_SESSION } };
  const stamped = stampFeedEvent({ event: "agent.list", agents }, { kind: "ok", records }, "default", (terminal: string) => readings[terminal as "term-1"]);
  assert.deepEqual(stamped.launchProcesses.map((update) => [update.cairnAgentId, update.launchProcess]), [[CLAUDE_ID, LAUNCH_PROCESS]]);
  assert.deepEqual(marks(agents, records, readings), [undefined]);
});

const NEW_CODEX_THREAD = "01a25770-aaaa-7bbb-8ccc-0123456789ab";
const ROTATING = { ...DEFAULT_LAUNCH, launchProcess: LAUNCH_PROCESS, launchId: "launch-1" } as const;
const OTHER_PROCESS = { pid: 1, startedAtMs: 1 };

function rotationsFor(
  agents: readonly RawAgentSnapshot[],
  records: readonly AgentIdentityRecord[],
  reading: Reading | "none" = { process: LAUNCH_PROCESS, listedSession: CLEARED_SESSION },
) {
  return sessionRotations(agents, records, (terminal) => (terminal === "term-1" && reading !== "none" ? reading : undefined));
}

function rotationTo(base: AgentIdentityRecord, session: string) {
  return [{
    cairnAgentId: base.cairnAgentId, fromTuple: base.tuple, tuple: { ...base.tuple, value: session },
    launchProcess: LAUNCH_PROCESS, launchTerminalId: "term-1", launchId: "launch-1", judgedSwitch: null,
  }];
}

void test("a record follows its own process to a new session, and any ambiguity emits nothing", () => {
  const base = record(CLAUDE_ID, "claude", CLAUDE_SESSION, ROTATING);
  const cleared = agent("term-1", "w1:p1", "claude", CLEARED_SESSION);
  const sibling = record(CODEX_ID, "claude", "other-session", ROTATING);
  const reading = (process: Reading["process"], listedSession = CLEARED_SESSION): Reading => ({ process, listedSession });
  const table: ReadonlyArray<readonly [string, readonly RawAgentSnapshot[], readonly AgentIdentityRecord[], Reading | "none" | undefined, boolean]> = [
    ["same process", [cleared], [base], undefined, true],
    ["pane reuse with an older record", [cleared], [record(CODEX_ID, "claude", "older", { ...ROTATING, launchProcess: OTHER_PROCESS }), base], undefined, true],
    ["new pid", [cleared], [base], reading({ pid: 5151, startedAtMs: LAUNCH_PROCESS.startedAtMs }), false],
    ["same pid, new start", [cleared], [base], reading({ pid: LAUNCH_PROCESS.pid, startedAtMs: LAUNCH_PROCESS.startedAtMs + 1 }), false],
    ["reading taken under the old session", [cleared], [base], reading(LAUNCH_PROCESS, CLAUDE_SESSION), false],
    ["failed or missing reading", [cleared], [base], "none", false],
    ["two records match", [cleared], [base, sibling], undefined, false],
    ["new session listed twice", [cleared, agent("term-2", "w2:p1", "claude", CLEARED_SESSION)], [base], undefined, false],
    ["new session held by another record", [cleared], [base, record(CODEX_ID, "claude", CLEARED_SESSION)], undefined, false],
    ["old session bound elsewhere", [cleared, agent("term-9", "w9:p1", "claude", CLAUDE_SESSION)], [base], undefined, false],
    ["two unmatched agents on one record", [cleared, agent("term-1", "w1:p2", "claude", "third-session")], [base], undefined, false],
    ["rotated before its process was recorded", [cleared], [record(CLAUDE_ID, "claude", CLAUDE_SESSION, DEFAULT_LAUNCH)], undefined, false],
  ];
  for (const [name, agents, records, read, emits] of table) {
    assert.deepEqual(rotationsFor(agents, records, read), emits ? rotationTo(base, CLEARED_SESSION) : [], name);
  }
  // A list without panes may not move a record with an open switch, since the move closes it.
  const switching = { ...base, switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: CLAUDE_SESSION,
    home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }, process: LAUNCH_PROCESS, deadlineAtMs: 5 } } as const;
  const moves = (view?: Parameters<typeof stampFeedEvent>[4]) => stampFeedEvent({ event: "agent.list", agents: [cleared] },
    { kind: "ok", records: [switching] }, "default", () => reading(LAUNCH_PROCESS), view).sessionRotations.map((move) => move.judgedSwitch);
  assert.deepEqual([moves(), moves({ panes: [], run: undefined, counts: { since: new Map() }, nowMs: 0 })], [[], ["switch-1"]]);
  const codex = record(CODEX_ID, "codex", CODEX_THREAD, ROTATING);
  const rotated = [agent("term-1", "w1:p1", "codex", NEW_CODEX_THREAD)];
  const codexReading = reading(LAUNCH_PROCESS, NEW_CODEX_THREAD);
  assert.deepEqual(rotationsFor(rotated, [codex], codexReading), rotationTo(codex, NEW_CODEX_THREAD), "codex");
  const pinned = { ...codex, codexProfileDigest: "a".repeat(64) };
  assert.deepEqual(rotationsFor(rotated, [pinned], codexReading), [], "a profile-pinned record keeps its session");
  const geminiBase: AgentIdentityRecord = {
    ...base,
    agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: CLAUDE_SESSION },
  };
  const geminiCleared: RawAgentSnapshot = {
    ...cleared,
    agent: "agy",
    agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: CLEARED_SESSION },
  };
  assert.deepEqual(rotationsFor([geminiCleared], [geminiBase]), rotationTo(geminiBase, CLEARED_SESSION), "gemini lists as agy");
  assert.equal(stampFeedEvent({ event: "agent.list", agents: [] }, { kind: "unreadable", reason: "x" }, "default").sessionRotations.length, 0);
});

void test("a restarted process that resumes the rotated session loses the Bypass mark once its reading arrives", () => {
  const rotatedRecord = record(CLAUDE_ID, "claude", CLEARED_SESSION, { ...PROCESS_LAUNCH, lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" });
  const resumed = [agent("term-1", "w1:p1", "claude", CLEARED_SESSION)];
  const replacement = { pid: 5151, startedAtMs: LAUNCH_PROCESS.startedAtMs + 60_000 };
  assert.deepEqual(marks(resumed, [rotatedRecord]), ["bypass"], "before a reading, the session fallback stays as today");
  assert.deepEqual(marks(resumed, [rotatedRecord], { "term-1": { process: replacement, listedSession: CLEARED_SESSION } }), [undefined]);
});

void test("a Gemini record matches Herdr's agy agent and antigravity_cli session source", () => {
  const geminiRecord: AgentIdentityRecord = {
    cairnAgentId: CLAUDE_ID,
    herdrSession: "default",
    agentKind: "gemini",
    tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: CLAUDE_SESSION },
    launchPaneId: "w1:p1",
    ...BYPASS_LAUNCH,
  };
  const listed: RawAgentSnapshot = {
    terminal_id: "term-1",
    pane_id: "w1:p1",
    workspace_id: "w1",
    agent_status: "idle",
    agent: "agy",
    name: "agy-lane",
    agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: CLAUDE_SESSION },
  };
  assert.deepEqual(stamp([listed], [geminiRecord]), [{ cairnAgentId: CLAUDE_ID, status: "bound" }]);
  assert.deepEqual(marks([listed], [geminiRecord]), ["bypass"]);
  const unproven: RawAgentSnapshot = { ...listed, agent_session: null };
  assert.deepEqual(label([unproven], [geminiRecord], stamp([unproven], [geminiRecord])), [
    { cairnAgentId: null, status: "unproven" },
  ]);
});

void test("only the agent still in its verified launch carries that launch's repository", () => {
  const launch = record(CLAUDE_ID, "claude", CLAUDE_SESSION, { ...PROCESS_LAUNCH, githubRepo: "owner/name", githubRepoVerified: true });
  const launched = agent("term-1", "w1:p1", "claude", CLAUDE_SESSION);
  const cleared = agent("term-1", "w1:p1", "claude", CLEARED_SESSION);
  const read = (process: Reading["process"], listedSession: string) => ({ "term-1": { process, listedSession } });
  const repositories = (listed: RawAgentSnapshot, records: readonly AgentIdentityRecord[], readings: Readonly<Record<string, Reading>> = {}) => {
    const stamped = stampFeedEvent({ event: "agent.list", agents: [listed] }, { kind: "ok", records }, "default", (terminal: string) => readings[terminal]);
    assert.ok(stamped.event.event === "agent.list");
    return stamped.event.agents.map((row) => row.github_repo);
  };
  const table: ReadonlyArray<readonly [string, RawAgentSnapshot, readonly AgentIdentityRecord[], Readonly<Record<string, Reading>>, string | undefined]> = [
    ["verified launch", launched, [launch], {}, "owner/name"],
    ["started without bypass", launched, [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { launchTerminalId: "term-1", launchProcess: LAUNCH_PROCESS, githubRepo: "owner/name", githubRepoVerified: true })], {}, "owner/name"],
    ["after a /clear", cleared, [launch], read(LAUNCH_PROCESS, CLEARED_SESSION), "owner/name"],
    ["nothing verified", launched, [record(CLAUDE_ID, "claude", CLAUDE_SESSION, PROCESS_LAUNCH)], {}, undefined],
    ["saved but not checked by this launch", launched, [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { ...PROCESS_LAUNCH, githubRepo: "owner/name" })], {}, undefined],
    ["no launch terminal recorded", launched, [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { githubRepo: "owner/name", githubRepoVerified: true })], {}, undefined],
    ["another terminal", agent("term-9", "w9:p1", "claude", CLAUDE_SESSION), [launch], {}, undefined],
    ["a later process", launched, [launch], read(OTHER_PROCESS, CLAUDE_SESSION), undefined],
    ["two records claim the launch", launched, [launch, record(CODEX_ID, "claude", CLAUDE_SESSION, { ...PROCESS_LAUNCH, githubRepo: "owner/other", githubRepoVerified: true })], {}, undefined],
    ["a muse record", launched, [{ ...launch, agentKind: "muse" }], {}, undefined],
    ["another Herdr session", launched, [{ ...launch, herdrSession: "other" }], {}, undefined],
  ];
  for (const [label, listed, records, readings, expected] of table) {
    assert.deepEqual(repositories(listed, records, readings), [expected], label);
  }
});

const OTHER_SESSION = "9a0f6c1e-2b3d-4c5e-8f70-1a2b3c4d5e6f";
const UNFOLLOWED_SESSION = "5c4b3a29-1807-4f6e-9d8c-7b6a59483726";
const FOLDER = "/work/repo";

const running = (terminal = "term-1", pane = "w1:p1", session = CLAUDE_SESSION): RawAgentSnapshot =>
  ({ ...agent(terminal, pane, "claude", session), cwd: FOLDER });
const paneOf = (paneId = "w1:p1", terminalId = "term-1") => ({ paneId, terminalId });

const sessionless = { ...agent("term-1", "w1:p1", "claude", undefined), cwd: FOLDER };
const movedTo = (cwd: string): Step => ({ list: [{ ...running(), cwd }] });

const statusNow = (agent_status: RawAgentSnapshot["agent_status"]): Step => ({ list: [{ ...running(), agent_status }] });

type Step =
  | Readonly<{ list: readonly RawAgentSnapshot[]; panes?: readonly ReturnType<typeof paneOf>[] | null }>
  | Readonly<{ wait: number }>
  | Readonly<{ generation: number | undefined }>
  | Readonly<{ expect: readonly (string | undefined)[] }>
  | "drop-next-write" | "hold-writes" | "release-writes" | "stop" | "status-event" | "break-store" | "mend-store";

const SEEN: Step = { list: [running()] };
const GONE: Step = { list: [] };
const goneFor = (milliseconds: number): readonly Step[] => [GONE, { wait: milliseconds }, GONE];
const REMOVAL_HELD: readonly Step[] = [SEEN, GONE, { wait: 60_000 }, "hold-writes", GONE];

type Row = Readonly<{
  agentFolder?: string;
  name: string;
  steps: readonly Step[];
  marks: readonly (string | undefined)[];
  /** The first record's stored mark and pane, read after the last step. */
  first?: Readonly<{ working?: boolean; otherSession?: true; pane?: string }>;
  /** How often the store file changed after the first list was written. */
  rewrites?: number;
  stored?: readonly Record<string, unknown>[];
  /** The connector restarts agents, so it keeps the set of those not back. */
  restart?: true;
}>;

/** The list after a Herdr restart: the pane is back with a new terminal. */
const restored = (...agents: readonly RawAgentSnapshot[]): Step => ({ list: agents, panes: [paneOf("w1:p1", "term-2")] });
const EXITED_A_MINUTE: readonly Step[] = [restored(), { wait: 60_000 }, restored()];

const marked = { attached: { cwd: FOLDER }, lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" };

const ROWS: readonly Row[] = [
  { name: "a listed agent marks its record with its folder", steps: [SEEN], marks: [FOLDER] },
  { name: "a stop shorter than 60 seconds keeps the mark, and a return starts the count again",
    steps: [SEEN, ...goneFor(59_999), SEEN, ...goneFor(59_999)], marks: [FOLDER] },
  { name: "60 seconds gone removes the mark", steps: [SEEN, ...goneFor(60_000)], marks: [undefined] },
  { name: "a pane with a new terminal keeps the mark",
    steps: [SEEN, { list: [], panes: [paneOf("w1:p1", "term-2")] }, { wait: 60_000 }, { list: [], panes: [paneOf("w1:p1", "term-2")] }],
    marks: [FOLDER] },
  { name: "a closed pane removes the mark only after 60 seconds",
    steps: [SEEN, { list: [], panes: [] }, { wait: 59_999 }, { list: [], panes: [] }], marks: [FOLDER] },
  { name: "a pane closed for 60 seconds removes the mark",
    steps: [SEEN, { list: [], panes: [] }, { wait: 60_000 }, { list: [], panes: [] }], marks: [undefined] },
  { name: "a pane Herdr did not bring back keeps the mark", restart: true,
    steps: [SEEN, { generation: 2 }, { list: [], panes: [paneOf("w9:p1", "term-9")] }, { wait: 60_000 },
      { list: [], panes: [paneOf("w9:p1", "term-9")] }], marks: [FOLDER] },
  { name: "a pane closed across a feed gap within one Herdr run removes the mark after 60 seconds", restart: true,
    steps: [SEEN, { list: [], panes: [paneOf(), paneOf("w9:p1", "term-9")] }, { generation: undefined }, { generation: 2 },
      { list: [], panes: [paneOf("w9:p1", "term-9")] }, { wait: 60_000 }, { list: [], panes: [paneOf("w9:p1", "term-9")] }],
    marks: [undefined] },
  { name: "with nothing restarted, a pane closed while the connector was stopped loses its mark after 60 seconds",
    steps: [SEEN, { generation: 2 }, { list: [], panes: [paneOf("w9:p1", "term-9")] }, { wait: 60_000 },
      { list: [], panes: [paneOf("w9:p1", "term-9")] }], marks: [undefined] },
  { name: "an agent not back keeps its mark after the old session listed on its new terminal exits", restart: true,
    steps: [SEEN, { generation: 2 }, restored(running("term-2")), ...EXITED_A_MINUTE], marks: [FOLDER] },
  { name: "a new run's list without panes moves no record before the missing agents are read", restart: true,
    steps: [SEEN, { generation: 2 }, { list: [running("term-2")], panes: null }, restored(running("term-2")), ...EXITED_A_MINUTE],
    marks: [FOLDER] },
  { name: "another record bound on the pane of an agent not back takes no mark away", restart: true,
    steps: [SEEN, { generation: 2 }, restored(running("term-2", "w1:p1", OTHER_SESSION))], marks: [FOLDER, FOLDER] },
  { name: "another record bound on the pane takes the mark at once",
    steps: [SEEN, { list: [running("term-1", "w1:p1", OTHER_SESSION)] }], marks: [undefined, FOLDER] },
  { name: "an unproven record on the pane takes no mark away",
    steps: [SEEN, { list: [running("term-1", "w1:p1", OTHER_SESSION), running("term-9", "w9:p1", OTHER_SESSION)],
      panes: [paneOf(), paneOf("w9:p1", "term-9")] }], marks: [FOLDER, undefined] },
  { name: "a new session the record did not follow keeps the mark",
    steps: [SEEN, { list: [running("term-1", "w1:p1", UNFOLLOWED_SESSION)] }, { wait: 60_000 }, { list: [running("term-1", "w1:p1", UNFOLLOWED_SESSION)] }],
    marks: [FOLDER] },
  { name: "a list without a whole pane list removes nothing",
    steps: [SEEN, { list: [], panes: null }, { wait: 60_000 }, { list: [], panes: null }], marks: [FOLDER] },
  { name: "a feed gap removes nothing and starts the count again",
    steps: [SEEN, GONE, { generation: undefined }, { wait: 60_000 }, { generation: 1 }, GONE], marks: [FOLDER] },
  { name: "a new Herdr instance takes no count from the old one",
    steps: [SEEN, GONE, { wait: 60_000 }, { generation: 2 }, GONE], marks: [FOLDER] },
  { name: "status events of another agent between the lists do not start the count again",
    steps: [SEEN, { expect: [FOLDER] }, GONE, "status-event", { wait: 60_000 }, "status-event", GONE], marks: [undefined] },
  { name: "an unreadable store keeps the count",
    steps: [SEEN, GONE, { wait: 60_000 }, "break-store", GONE, "mend-store", GONE], marks: [undefined] },
  { name: "a marked agent listed in another folder gets the new folder",
    steps: [SEEN, { list: [{ ...running(), cwd: "/work/other" }] }], marks: ["/work/other"] },
  { name: "an agent in another folder than its pane keeps both",
    steps: [{ list: [{ ...running(), foreground_cwd: "/work/repo/wt" }] }], marks: [FOLDER], agentFolder: "/work/repo/wt" },
  { name: "an agent back in its pane's folder forgets the other one",
    steps: [{ list: [{ ...running(), foreground_cwd: "/work/repo/wt" }] }, { list: [{ ...running(), foreground_cwd: FOLDER }] }], marks: [FOLDER] },
  { name: "a dropped removal is made by the next list",
    steps: [SEEN, GONE, { wait: 60_000 }, "drop-next-write", GONE, GONE], marks: [undefined] },
  { name: "a return while the removal waits to be written keeps the mark",
    steps: [SEEN, GONE, { wait: 60_000 }, "hold-writes", GONE, SEEN, "release-writes"], marks: [FOLDER] },
  { name: "a return that first shows no session, while the removal waits, keeps the mark",
    steps: [...REMOVAL_HELD, { list: [sessionless] }, SEEN, "release-writes"], marks: [FOLDER] },
  { name: "a return after a feed gap, while the removal waits, keeps the mark",
    steps: [...REMOVAL_HELD, { generation: undefined }, { generation: 1 }, SEEN, "release-writes"], marks: [FOLDER] },
  { name: "a return on a new Herdr instance, while the removal waits, keeps the mark",
    steps: [...REMOVAL_HELD, { generation: 2 }, SEEN, "release-writes"], marks: [FOLDER] },
  { name: "a list without a pane list takes nothing from a waiting return",
    steps: [...REMOVAL_HELD, SEEN, { list: [running()], panes: null }, "release-writes"], marks: [FOLDER] },
  { name: "a return whose pane then closes, while the removal waits, keeps the mark",
    steps: [...REMOVAL_HELD, SEEN, { list: [], panes: [] }, "release-writes"], marks: [FOLDER] },
  { name: "each waiting list is applied to what the one before it left",
    steps: [SEEN, "hold-writes", movedTo("/work/one"), movedTo("/work/two"), movedTo("/work/one"), "release-writes"],
    marks: ["/work/one"] },
  { name: "each waiting list is judged on the count the one before it left",
    steps: [SEEN, GONE, { wait: 60_000 }, "hold-writes", { list: [running("term-2", "w2:p1")], panes: null },
      { list: [{ ...sessionless, terminal_id: "term-2", pane_id: "w2:p1" }], panes: [paneOf(), paneOf("w2:p1", "term-2")] },
      { list: [running("term-1", "w1:p1", OTHER_SESSION)] }, "release-writes"],
    marks: [FOLDER] },
  { name: "a list still waiting at a new Herdr instance leaves it no count",
    steps: [SEEN, "hold-writes", movedTo("/work/one"), GONE, { generation: 2 }, "release-writes", { wait: 60_000 }, GONE],
    marks: ["/work/one"] },
  { name: "every agent and pane vanishing for 50 seconds before the connector stops keeps every mark",
    stored: [marked, { ...marked, lastBoundTerminalId: "term-2", lastBoundPaneId: "w2:p1" }],
    steps: [{ list: [], panes: [] }, { wait: 50_000 }, { list: [], panes: [] }, "stop"], marks: [FOLDER, FOLDER] },
  { name: "a record stored without the mark reads as before and gains none while unlisted",
    stored: [{ lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" }], steps: [...goneFor(60_000)], marks: [undefined] },
  { name: "a malformed mark is dropped alone and the next list writes it again",
    stored: [{ attached: { cwd: 7 } }], steps: [SEEN], marks: [FOLDER] },
  { name: "a marked agent listed working says so", steps: [SEEN, statusNow("working")], marks: [FOLDER], first: { working: true, pane: "w1:p1" } },
  { name: "a marked agent waiting at a prompt reads as working", steps: [SEEN, statusNow("blocked")], marks: [FOLDER], first: { working: true, pane: "w1:p1" } },
  { name: "a finished turn reads as not working", steps: [statusNow("working"), statusNow("done")], marks: [FOLDER], first: { working: false, pane: "w1:p1" } },
  { name: "an unchanged working state writes nothing", steps: [statusNow("working"), statusNow("working"), statusNow("working")],
    marks: [FOLDER], first: { working: true, pane: "w1:p1" }, rewrites: 0 },
  { name: "a list without a whole pane list writes no working state", steps: [SEEN, { list: [{ ...running(), agent_status: "working" }], panes: null }],
    marks: [FOLDER], first: { working: false, pane: "w1:p1" }, rewrites: 0 },
  { name: "a pane moved after an unfollowed session change takes its mark along",
    steps: [SEEN, { list: [running("term-1", "w2:p1", UNFOLLOWED_SESSION)], panes: [paneOf("w2:p1", "term-1")] }],
    marks: [FOLDER], first: { working: false, otherSession: true, pane: "w2:p1" } },
  { name: "another session in the marked terminal is noted and outlasts that agent",
    steps: [SEEN, { list: [running("term-1", "w1:p1", UNFOLLOWED_SESSION)] }, GONE],
    marks: [FOLDER], first: { working: false, otherSession: true, pane: "w1:p1" } },
  { name: "the record's own session listed again clears the note",
    steps: [SEEN, { list: [running("term-1", "w1:p1", UNFOLLOWED_SESSION)] }, SEEN], marks: [FOLDER], first: { working: false, pane: "w1:p1" } },
  { name: "a sessionless listing in the marked terminal notes nothing", steps: [SEEN, { list: [sessionless] }],
    marks: [FOLDER], first: { working: false, pane: "w1:p1" } },
];

void test("a session change the record follows is not noted as another session", () => {
  const process = { pid: 4242, startedAtMs: 1_000 };
  const followed = record(CLAUDE_ID, "claude", CLAUDE_SESSION, { ...marked, launchTerminalId: "term-1", launchProcess: process });
  const { attachments, sessionRotations: rotations } = stampFeedEvent({ event: "agent.list", agents: [running("term-1", "w1:p1", UNFOLLOWED_SESSION)] },
    { kind: "ok", records: [followed] }, "default", () => ({ process, listedSession: UNFOLLOWED_SESSION }),
    { panes: [paneOf()], run: new HerdrRun(), counts: { since: new Map() }, nowMs: 0 });
  assert.equal(rotations.length, 1);
  assert.deepEqual(attachments, []);
});

/** Every write replaces the file, so a new inode is a write even when the bytes match. */
function writeCounter(path: string) {
  let written: number | undefined;
  let rewrites = 0;
  return {
    async observe() {
      const { ino } = await stat(path);
      if (written !== undefined && ino !== written) rewrites += 1;
      written = ino;
    },
    count: () => rewrites,
  };
}

function assertFirst(row: Row, entry: AgentIdentityRecord | undefined, rewrites: number): void {
  assert.equal(entry?.attached?.agentFolder, row.agentFolder);
  if (row.rewrites !== undefined) assert.equal(rewrites, row.rewrites);
  if (row.first === undefined) return;
  assert.deepEqual({ working: entry?.attached?.working, ...(entry?.attached?.otherSession === undefined ? {} : { otherSession: true }),
    pane: entry?.lastBoundPaneId }, row.first);
}

for (const row of ROWS) {
  void test(`attached mark: ${row.name}`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-attached-"));
    context.after(async () => await rm(directory, { recursive: true, force: true }));
    const path = join(directory, "agent-identities.json");
    const stored = row.stored ?? [];
    const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION), record(CODEX_ID, "claude", OTHER_SESSION)]
      .slice(0, row.stored?.length ?? row.marks.length)
      .map(({ cairnAgentId, ...rest }, index) => [cairnAgentId, { ...rest, ...stored[index] }] as const);
    await writeFile(path, JSON.stringify({ version: 1, records: Object.fromEntries(records) }));
    const before = await readAgentIdentities(path);
    assert.equal(before.kind, "ok");

    let now = 0;
    let drop = false;
    let held: PromiseWithResolvers<void> | undefined;
    let listener: FeedEventListener | undefined;
    const sockets = fakeSockets();
    const timer = new ManualTimer();
    const identities = createAgentIdentities({
      path, herdrSession: "default", timer, onDiagnostic: (message) => assert.match(message, /is unreadable/u),
      startCodexThreadServer: () => assert.fail("unexpected Codex process"),
      startMuseSessionServer: () => assert.fail("unexpected Muse process"),
    });
    const hintWriter = new IdentityHintWriter(async (updates) => {
      if (drop) { drop = false; throw new Error("dropped"); }
      await held?.promise;
      await rewriteIdentityHints(path, updates);
    }, () => undefined);
    const connector = shutdownFixture({
      socketFactory: sockets.factory, reconnectDelayTimer: timer, actionClock: () => now,
      feedSource: { nodeId: "gateway", subscribe: (subscribed) => { listener = subscribed; return () => { listener = undefined; }; } },
      agentIdentities: { ...identities, hintWriter },
      ...(row.restart === undefined ? {} : {
        restartResume: { executable: join(directory, "herdr"), configPath: join(directory, "config.toml"), installConfigDirectory: directory },
        herdrUpgradeStateRoot: directory,
        daemonClient: { request: () => Promise.reject(new Error("no daemon")) },
      }),
    });
    context.after(async () => await connector.stop());
    connector.start();
    sockets.latest().open();
    sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
    connector.daemonGenerationChanged(1);

    const marksNow = async () => {
      const read = await readAgentIdentities(path);
      assert.ok(read.kind === "ok");
      return read.records.map((entry) => entry.attached?.cwd);
    };
    let mended = "";
    const actions: Partial<Record<string, () => unknown>> = {
      "break-store": async () => {
        mended = await readFile(path, "utf8");
        await writeFile(path, "{ broken");
      },
      "mend-store": async () => await writeFile(path, mended),
    };
    const rewrites = writeCounter(path);
    for (const step of row.steps) {
      if (step === "stop") await connector.stop();
      else if (step === "status-event") {
        assert.ok(listener, "the feed subscribed");
        listener({ event: "pane.agent_status_changed", data: { pane_id: "w9:p1", workspace_id: "w9", agent_status: "working" } });
      } else if (typeof step === "object" && "expect" in step) assert.deepEqual(await marksNow(), step.expect);
      else if (step === "drop-next-write") drop = true;
      else if (step === "hold-writes") held = Promise.withResolvers<void>();
      else if (step === "release-writes") {
        assert.ok(held, "writes are held");
        held.resolve();
        held = undefined;
        await hintWriter.idle();
      }
      else if (typeof step === "string") await actions[step]?.();
      else if ("wait" in step) now += step.wait;
      else if ("generation" in step) connector.daemonGenerationChanged(step.generation);
      else {
        assert.ok(listener, "the feed subscribed");
        connector.panesListed(step.panes === null ? undefined : step.panes ?? [paneOf()]);
        listener({ event: "agent.list", agents: step.list });
        if (held === undefined) await hintWriter.idle();
        await rewrites.observe();
      }
    }

    const after = await readAgentIdentities(path);
    assert.ok(after.kind === "ok");
    assert.deepEqual(after.records.map((entry) => entry.attached?.cwd), row.marks);
    assert.equal((await readFile(path, "utf8")).includes('"cwd": 7'), false);
    assertFirst(row, after.records[0], rewrites.count());
  });
}

void test("a status Herdr has not read yet keeps the last known turn and the restart attempt", () => {
  const marked = record(CLAUDE_ID, "claude", CLAUDE_SESSION, {
    lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", attached: { cwd: "/work/one", working: true, tried: "term-1" },
  });
  const unread = { ...agent("term-1", "w1:p1", "claude", CLAUDE_SESSION), agent_status: "unknown" as const, cwd: "/work/two" };
  const stamped = stampFeedEvent({ event: "agent.list", agents: [unread] }, { kind: "ok", records: [marked] }, "default",
    () => undefined, { panes: [{ paneId: "w1:p1", terminalId: "term-1" }], run: new HerdrRun(), counts: { since: new Map() }, nowMs: 0 });
  assert.deepEqual(stamped.attachments, [{ cairnAgentId: CLAUDE_ID, attached: { cwd: "/work/two", working: true, tried: "term-1" } }]);
});

void test("a listed agent with a saved switch carries what a row may show of it", () => {
  const saved = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: CLAUDE_SESSION, home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" },
    process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 5 } as const;
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { switch: saved })];
  const { event } = stampFeedEvent(CLAUDE_LIST, { kind: "ok", records }, "default");
  assert.ok(event.event === "agent.list");
  assert.deepEqual(event.agents[0]?.agent_switch, { id: "switch-1", permissionMode: "bypass", state: "waiting" });
});

void test("a list names each switch that is still open, its agent listed or away", () => {
  const home = { paneId: "w1:p9", terminalId: "term-9", cwd: "/work" };
  const saved = (id: string, state: "waiting" | "stopped" | "closed") => ({ id, permissionMode: "bypass", state, sessionId: CLAUDE_SESSION, home,
    process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 5 } as const);
  for (const [state, named] of [["waiting", true], ["stopped", true], ["closed", false]] as const) {
    const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { switch: saved("switch-1", state) })];
    const { event } = stampFeedEvent({ event: "agent.list", agents: [] }, { kind: "ok", records }, "default");
    const read = parseRawFeedEvent(JSON.parse(JSON.stringify(event)));
    assert.ok(read.event === "agent.list");
    assert.deepEqual(read.open_switches, named ? [{ id: "switch-1", permissionMode: "bypass", state, pane_id: "w1:p9", terminal_id: "term-9", session_id: CLAUDE_SESSION }] : [], state);
  }
});

void test("the names of open switches are still on the list after every reading has stamped it", () => {
  const saved = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: CLAUDE_SESSION,
    home: { paneId: "w1:p9", terminalId: "term-9", cwd: "/work" }, process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 5 } as const;
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { switch: saved })];
  const readback = new LaunchReadback({ readProcessInfo: () => Promise.resolve(undefined), onDiagnostic: () => undefined });
  const status = new ClaudeSessionStatusReader({ source: { listFileNames: () => Promise.resolve([]), readFile: () => Promise.resolve(undefined),
    readProcessStartTimes: () => Promise.resolve(undefined), isAlive: () => false } });
  const event = stampAgentReadings(CLAUDE_LIST, {
    identities: { apply: (list) => stampFeedEvent(list, { kind: "ok", records }, "default").event },
    dispatchRoster: { apply: (list) => mergeDispatchRoster(list, new Map(), "node") },
    launchReadback: readback, claudeSessionStatus: status,
    unroutedGemini: undefined, laneTickets: undefined, paidPanes: undefined, parentLinks: undefined,
    livePermissionMode: undefined, slashCommands: undefined, activeRuns: undefined,
  });
  assert.ok(event.event === "agent.list");
  assert.deepEqual(event.open_switches, [{ id: "switch-1", permissionMode: "bypass", state: "waiting", pane_id: "w1:p9", terminal_id: "term-9", session_id: CLAUDE_SESSION }]);
});

void test("a switch's home follows the list while its agent is listed there, and then stays", () => {
  const saved = { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: CLAUDE_SESSION,
    home: { paneId: "w1:p1", terminalId: "term-1", cwd: "/work" }, process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 5 } as const;
  const records = [record(CLAUDE_ID, "claude", CLAUDE_SESSION, { switch: saved })];
  const decided = (agents: readonly RawAgentSnapshot[]) => stampFeedEvent({ event: "agent.list", agents }, { kind: "ok", records }, "default",
    () => undefined, { panes: [], run: undefined, counts: { since: new Map() }, nowMs: 0 }).decide!(records).filter((update) => "switchHome" in update || "switchClosed" in update);
  const moved = { ...agent("term-1", "w2:p3", "claude", CLAUDE_SESSION), cwd: "/work", foreground_cwd: "/work/tree" };
  assert.deepEqual(decided([moved]), [{ cairnAgentId: CLAUDE_ID, judgedSwitch: "switch-1", switchHome: { paneId: "w2:p3", terminalId: "term-1", cwd: "/work", agentFolder: "/work/tree" } }]);
  assert.deepEqual(decided([]), []);
});

void test("a missing agent with an open switch keeps its mark while the run knows no pane for it, whoever sits on its old one", () => {
  const missing = record(CLAUDE_ID, "claude", CLAUDE_SESSION, { lastBoundTerminalId: "old-1", lastBoundPaneId: "w1:p1", attached: { cwd: "/work" },
    switch: { id: "switch-1", permissionMode: "bypass", state: "waiting", sessionId: CLAUDE_SESSION,
      home: { paneId: "w1:p1", terminalId: "old-1", cwd: "/work" }, process: { pid: 11, startedAtMs: 100 }, deadlineAtMs: 5 } });
  const other = record(CODEX_ID, "codex", CODEX_THREAD);
  const run = { closed: new Set<string>(), missing: new Map([[CLAUDE_ID, { reason: "switch open" }]]), dismissed: new Map(), pane: () => undefined };
  const stamped = stampFeedEvent({ event: "agent.list", agents: [agent("term-2", "w1:p1", "codex", CODEX_THREAD)] },
    { kind: "ok", records: [missing, other] }, "default", () => undefined,
    { panes: [{ paneId: "w1:p1", terminalId: "term-2" }], run: run as never, counts: { since: new Map() }, nowMs: 0 });
  assert.deepEqual(stamped.attachments.filter((update) => update.cairnAgentId === CLAUDE_ID), []);
});

const MINE = "3f1d9a52-6c0e-4b7d-9a18-2e5c4b6a7d01";
const THEIRS = "4a2e8b63-7d1f-4c8e-8b29-3f6d5c7b8e12";
const CLEARED = "5b3f9c74-8e20-4d9f-9c3a-4a7e6d8c9f23";

const geminiTuple = (value: string) => ({ agent: "agy", source: "herdr:antigravity_cli", kind: "id" as const, value });
const geminiRecord = (cairnAgentId: string, hints: Partial<AgentIdentityRecord> = {}): AgentIdentityRecord =>
  ({ ...record(cairnAgentId, "claude", MINE, hints), agentKind: "gemini", tuple: geminiTuple(MINE) });
const agy = (value: string | undefined): RawAgentSnapshot => ({ ...agent("term-1", "w1:p1", "claude", undefined), agent: "agy", cwd: FOLDER,
  ...(value === undefined ? {} : { agent_session: geminiTuple(value) }) });

/** One list judged and written: what the terminal's agy holds, and what Herdr lists there. */
type GeminiStep = Readonly<{ held?: string | null; listed?: readonly RawAgentSnapshot[] }>;

const quit = (held?: string | null): GeminiStep => ({ ...(held === undefined ? {} : { held }), listed: [] });
const at = (held: string | null | undefined, listed: string | undefined = held ?? undefined): GeminiStep =>
  ({ ...(held === undefined ? {} : { held }), listed: [agy(listed)] });

void test("a Gemini's mark follows the lock its terminal's agy holds, not Herdr's list", () => {
  for (const [name, steps, marked] of [
    ["another conversation resumed, then cleared", [at(MINE), at(THEIRS), at(CLEARED, THEIRS)], true],
    ["quit, resumed by hand, then cleared", [at(MINE), quit(), at(MINE), at(CLEARED, MINE)], true],
    ["cleared, then resumed by hand", [at(MINE), at(CLEARED), at(MINE)], false],
    ["/exit, then a plain agy with nothing said", [at(MINE), quit(), { held: null, listed: [] }], true],
    ["a plain agy listed with nothing said keeps the bound mark", [at(MINE), at(null, MINE)], false],
    ["not known keeps the mark", [at(MINE), at(CLEARED), at(undefined, MINE)], true],
    ["not known keeps no mark", [at(MINE), at(undefined, THEIRS)], false],
    ["quit with no list in between", [at(MINE), quit(CLEARED)], true],
  ] as const) {
    let stored = geminiRecord(CLAUDE_ID, { lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" });
    for (const step of steps as readonly GeminiStep[]) {
      const { attachments } = stampFeedEvent({ event: "agent.list", agents: step.listed ?? [] }, { kind: "ok", records: [stored] }, "default",
        () => undefined, { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0,
          geminiHeld: new Map(step.held === undefined ? [] : [["term-1", step.held]]) });
      for (const update of attachments) {
        if ("attached" in update) stored = { ...stored, ...(update.attached === null ? {} : { attached: update.attached }) };
      }
    }
    assert.equal(stored.attached?.otherSession === true, marked, name);
  }
});

void test("a rotation writes the Gemini mark with the new conversation, for an agy gone before the next list", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-gemini-mark-"));
  context.after(async () => await rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent-identities.json");
  for (const [held, before, marked] of [[CLEARED, true, false], [THEIRS, false, true], [undefined, true, true], [null, true, true], [undefined, false, false]] as const) {
    const { cairnAgentId, ...stored } = geminiRecord(CLAUDE_ID, { launchTerminalId: "term-1", launchProcess: LAUNCH_PROCESS,
      attached: { cwd: FOLDER, ...(before ? { otherSession: true } : {}) } });
    await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: stored } }));
    await recordSessionRotations(path, [{ cairnAgentId, fromTuple: geminiTuple(MINE), tuple: geminiTuple(CLEARED),
      launchProcess: LAUNCH_PROCESS, launchTerminalId: "term-1", launchId: undefined, judgedSwitch: null, heldNow: () => held }]);
    const after = await readAgentIdentities(path);
    assert.equal(after.kind === "ok" && after.records[0]?.tuple.value, CLEARED);
    assert.equal(after.kind === "ok" && after.records[0]?.attached?.otherSession === true, marked, String(held));
  }
});

void test("a Gemini hint waiting behind another write uses the lock after a session rotation",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-gemini-hint-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "agent-identities.json");
    const { cairnAgentId, ...stored } = geminiRecord(CLAUDE_ID, { launchTerminalId: "term-1", launchProcess: LAUNCH_PROCESS,
      lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", attached: { cwd: FOLDER, working: false } });
    await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: stored } }));

    const release = Promise.withResolvers<void>();
    const hintWriter = new IdentityHintWriter(async (updates) => {
      await release.promise;
      await rewriteIdentityHints(path, updates);
    }, (message, error) => assert.fail(`${message}: ${String(error)}`));
    const rotations = new IdentityHintWriter<SessionRotation>(updates => recordSessionRotations(path, updates),
      (message, error) => assert.fail(`${message}: ${String(error)}`));
    let held = MINE;
    try {
      const { terminalId, paneId } = paneOf();
      hintWriter.write([{ cairnAgentId, lastName: "gem", lastBoundTerminalId: terminalId, lastBoundPaneId: paneId }]);
      assert.equal(hintWriter.busy, true);
      const stamped = stampFeedEvent({ event: "agent.list", agents: [agy(CLEARED)] },
        { kind: "ok", records: [{ cairnAgentId, ...stored }] }, "default",
        () => ({ process: LAUNCH_PROCESS, listedSession: CLEARED }),
        { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0,
          geminiHeld: new Map([["term-1", held]]), geminiHeldNow: () => new Map([["term-1", held]]) });
      assert.ok(stamped.decide);
      assert.equal(stamped.sessionRotations.length, 1);
      hintWriter.write([stamped.decide]);

      held = CLEARED;
      rotations.write(stamped.sessionRotations.map(rotation => ({ ...rotation, heldNow: () => held })));
      await rotations.idle();
      const rotated = await readAgentIdentities(path);
      assert.ok(rotated.kind === "ok");
      assert.deepEqual(rotated.records.map(entry => [entry.tuple.value, entry.attached?.otherSession]), [[CLEARED, undefined]]);
    } finally {
      release.resolve();
      await hintWriter.idle();
    }
    const final = await readAgentIdentities(path);
    assert.ok(final.kind === "ok");
    assert.deepEqual(final.records.map(entry => [entry.tuple.value, entry.attached?.otherSession]), [[CLEARED, undefined]]);
  });

void test("a queued Gemini hint ignores an older in-flight lock after rotation", () => {
  const before = geminiRecord(CLAUDE_ID, { lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1",
    attached: { cwd: FOLDER, working: false } });
  const after = { ...before, tuple: geminiTuple(CLEARED) };
  const oldLock = new Map([["term-1", MINE]]);
  let latest = oldLock;
  const { decide } = stampFeedEvent({ event: "agent.list", agents: [agy(CLEARED)] }, { kind: "ok", records: [before] }, "default",
    undefined, { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0,
      geminiHeld: oldLock, geminiHeldNow: () => latest });
  assert.ok(decide);
  const mark = () => decide([after]).flatMap(update => "attached" in update ? [update.attached] : []);
  assert.deepEqual(mark(), [], "sync still holds the old conversation while the newer read is in flight");
  latest = new Map([["term-1", THEIRS]]);
  assert.deepEqual(mark(), [{ cwd: FOLDER, working: false, otherSession: true }], "a fresh, different lock still marks the record");
});

void test("a queued Gemini hint after quit uses its saved lock only for the original tuple", () => {
  const before = geminiRecord(CLAUDE_ID, { lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1",
    attached: { cwd: FOLDER, working: false } });
  const { decide } = stampFeedEvent({ event: "agent.list", agents: [] }, { kind: "ok", records: [before] }, "default",
    undefined, { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0,
      geminiHeld: new Map([["term-1", THEIRS]]), geminiHeldNow: () => undefined });
  assert.ok(decide);
  const mark = (entry: AgentIdentityRecord) => decide([entry]).flatMap(update => "attached" in update ? [update.attached] : []);
  assert.deepEqual(mark(before), [{ cwd: FOLDER, working: false, otherSession: true }]);
  assert.deepEqual(mark({ ...before, tuple: geminiTuple(CLEARED) }), []);
});

void test("a Gemini rotation clears the away mark when its lock UUID differs only in case", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-gemini-mark-case-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "agent-identities.json");
  const { cairnAgentId, ...stored } = geminiRecord(CLAUDE_ID, { launchTerminalId: "term-1", launchProcess: LAUNCH_PROCESS,
    lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1", attached: { cwd: FOLDER, working: false, otherSession: true } });
  await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: stored } }));

  const tuple = geminiTuple(CLEARED.toUpperCase());
  await recordSessionRotations(path, [{ cairnAgentId, fromTuple: stored.tuple, tuple, launchProcess: LAUNCH_PROCESS,
    launchTerminalId: "term-1", launchId: undefined, judgedSwitch: null, heldNow: () => CLEARED }]);
  const rotated = await readAgentIdentities(path);
  assert.ok(rotated.kind === "ok");
  assert.deepEqual(rotated.records.map(entry => [entry.tuple.value, entry.attached?.otherSession]), [[CLEARED, undefined]]);

  const stamped = stampFeedEvent({ event: "agent.list", agents: [agy(tuple.value)] }, rotated, "default",
    () => ({ process: LAUNCH_PROCESS, listedSession: tuple.value }),
    { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0, geminiHeld: new Map([["term-1", CLEARED]]) });
  assert.deepEqual(stamped.attachments, []);
  assert.deepEqual(stamped.sessionRotations, []);
  assert.equal(stamped.event.event === "agent.list" && stamped.event.agents[0]?.cairn_agent_id, cairnAgentId);
});

void test("a second Gemini in a pane takes it over from the first", () => {
  const first = geminiRecord(CLAUDE_ID, { attached: { cwd: FOLDER, otherSession: true }, lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" });
  const second = { ...geminiRecord(CODEX_ID), tuple: geminiTuple(THEIRS) };
  const { attachments } = stampFeedEvent({ event: "agent.list", agents: [agy(THEIRS)] }, { kind: "ok", records: [first, second] }, "default",
    () => undefined, { panes: [paneOf()], run: undefined, counts: { since: new Map() }, nowMs: 0, geminiHeld: new Map([["term-1", THEIRS]]) });
  assert.deepEqual(attachments, [{ cairnAgentId: CLAUDE_ID, attached: null }, { cairnAgentId: CODEX_ID, attached: { cwd: FOLDER, working: false } }]);
});

void test("through the connector, the list that shows an agy gone is judged with what the sync last read",
  { timeout: CONNECTOR_TEST_HANG_CEILING_MS, skip: process.platform === "win32" }, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "cairn-gemini-connector-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const geminiHome = join(directory, "gemini");
    await mkdir(join(geminiHome, "presence"), { recursive: true });
    // macOS ps needs the fixture's pane marker in its startup environment.
    const agyProcess = spawn(process.execPath, ["-e", `
      const { openSync, closeSync } = require("node:fs");
      const lock = openSync(process.argv[1], "w");
      process.once("disconnect", () => closeSync(lock));
      process.send("ready");
    `, join(geminiHome, "presence", `${CLEARED}.lock`)], {
      env: { HERDR_PANE_ID: "w1:p1" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const exited = agyProcess.pid === undefined ? Promise.resolve() :
      new Promise<void>((resolve) => agyProcess.once("exit", () => resolve()));
    context.after(async () => {
      if (agyProcess.connected) agyProcess.disconnect();
      await exited;
    });
    assert.equal(await awaitWithDeadline(nextShutdownMessage(agyProcess), "the agy lock fixture"), "ready");
    const agyPid = agyProcess.pid;
    assert.ok(agyPid);
    const summaries = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    summaries.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, step_count integer)");
    summaries.prepare("INSERT INTO conversation_summaries VALUES (?, 2)").run(CLEARED);
    summaries.close();
    const path = join(directory, "agent-identities.json");
    const { cairnAgentId, ...stored } = geminiRecord(CLAUDE_ID, { launchTerminalId: "term-1", launchProcess: LAUNCH_PROCESS,
      lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" });
    await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: stored } }));

    let listener: FeedEventListener | undefined;
    let listedSession = MINE;
    // The sync asks for a list when it first reads the lock, and again when its pass has reported.
    const reported = Promise.withResolvers<void>();
    const diagnostics: string[] = [];
    const onDiagnostic = (message: string, error?: unknown) => {
      diagnostics.push(error instanceof Error ? `${message} ${error.message}` : message);
      if (message.startsWith("Gemini ") && error !== undefined) reported.reject(new Error("the sync pass failed"));
    };
    let asked = 0;
    const rotations: SessionRotation[] = [];
    const sockets = fakeSockets();
    const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(), onDiagnostic,
      startCodexThreadServer: () => assert.fail("unexpected Codex process"), startMuseSessionServer: () => assert.fail("unexpected Muse process") });
    const hintWriter = new IdentityHintWriter((updates) => rewriteIdentityHints(path, updates), () => undefined);
    const daemon = { request: (_node: string, method: string) => {
      if (method === "pane.get") return Promise.resolve({ pane: { terminal_id: "term-1", workspace_id: "w1", agent_session: geminiTuple(listedSession) } });
      if (method === "pane.process_info") {
        return Promise.resolve({ process_info: { foreground_process_group_id: agyPid,
          foreground_processes: [{ pid: agyPid, name: "agy", argv: ["agy"] }] } });
      }
      if (method === "pane.report_agent_session") listedSession = CLEARED;
      return Promise.resolve(method === "agent.get" ? { agent: {} } : {});
    } };
    const connector = shutdownFixture({
      onDiagnostic,
      socketFactory: sockets.factory, reconnectDelayTimer: new ManualTimer(), transcript: { geminiHome },
      daemonClient: daemon as unknown as HerdrDaemonClient,
      feedSource: { nodeId: "gateway", subscribe: (subscribed) => { listener = subscribed; return () => { listener = undefined; }; },
        refresh: () => { asked += 1; if (asked === 2) reported.resolve(); } },
      agentIdentities: { ...identities, hintWriter, processes: {
        reader: { observe: () => undefined, resetFeed: () => undefined, readingFor: () => ({ process: LAUNCH_PROCESS, listedSession }) },
        rotations: { write: (updates: readonly SessionRotation[]) => { rotations.push(...updates); }, idle: () => Promise.resolve(), failures: 0 },
      } as unknown as NonNullable<ReturnType<typeof createAgentIdentities>["processes"]> },
    });
    context.after(async () => await connector.stop());
    connector.start();
    sockets.latest().open();
    sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
    connector.daemonGenerationChanged(1);
    const list = async (agents: readonly RawAgentSnapshot[]) => {
      connector.panesListed([paneOf()]);
      assert.ok(listener, "the feed subscribed");
      listener({ event: "agent.list", agents });
      await hintWriter.idle();
    };
    const mark = async () => {
      const read = await readAgentIdentities(path);
      assert.ok(read.kind === "ok");
      return read.records[0]?.attached?.otherSession;
    };

    // The helper also keeps the loop alive: reading a process start time holds nothing open.
    const syncPass = awaitWithDeadline(reported.promise, "the sync pass").catch((error: Error) => {
      throw new Error([error.message, ...diagnostics].join("\n"), { cause: error });
    });
    await Promise.all([syncPass, list([agy(MINE)])]);
    // One turn of the loop, so the pass has ended and the next list starts one of its own.
    await new Promise((done) => setImmediate(done));
    await list([]);
    assert.equal(await mark(), true, "agy quit after the sync read its other conversation");
    // A rotation is written later, and asks then what the terminal's agy was last seen holding.
    await list([agy(CLEARED)]);
    await list([]);
    assert.equal(rotations.at(-1)?.heldNow?.(), CLEARED);
  });

void test("a session made inside a paid Codex pane is recorded and marked once its file proves the key of the agent's launch", async (context) => {
  const proven = { paidKey: "work" };
  const rows = [
    ["after /new", [proven], true],
    ["its file comes late", ["unreadable", "paid", proven], true],
    ["its file names another key", [{ paidKey: "other" }], false],
    ["after /new before the first turn, with the pane unbound", [proven], true, "01a0edd0-1c70-7811-96b6-2015f4e5bb86"],
  ] as const;
  for (const [name, answers, recorded, launchSession = CODEX_THREAD] of rows) {
    const directory = await mkdtemp(join(tmpdir(), "cairn-paid-pane-"));
    context.after(async () => await rm(directory, { recursive: true, force: true }));
    const path = join(directory, "agent-identities.json");
    const conversations = paidConversationsPath(directory);
    const { cairnAgentId, ...stored } = record(CODEX_ID, "codex", launchSession, { launchTerminalId: "term-1", launchId: "launch-1",
      launchSettings: { permissionMode: "default", paidKey: "work" } });
    await writeFile(path, JSON.stringify({ version: 1, records: { [cairnAgentId]: stored } }));
    const reader = new PaidPaneReader({ conversations, onDiagnostic: () => undefined, readProcessInfo: () => Promise.resolve({
      shell_pid: 10, foreground_process_group_id: 20, foreground_processes: [{ pid: 20,
        argv: ["codex", "-c", "model_provider='cairn-gateway-paid'", "-m", "paid-work/gpt-5.5"] }] }) });
    let asked = 0;
    const said: string[] = [];
    let listener: FeedEventListener | undefined;
    const sockets = fakeSockets();
    const timer = new ManualTimer();
    const connector = shutdownFixture({
      socketFactory: sockets.factory, reconnectDelayTimer: timer, paidPanes: reader, paidConversationsPath: conversations,
      onDiagnostic: (message) => said.push(message),
      codexSessionRoute: (_sessionId, _signal, _home, note) => { note!("no Codex session file"); return Promise.resolve(answers[Math.min(asked++, answers.length - 1)]!); },
      feedSource: { nodeId: "gateway", subscribe: (subscribed) => { listener = subscribed; return () => { listener = undefined; }; } },
      agentIdentities: createAgentIdentities({ path, herdrSession: "default", timer, onDiagnostic: () => undefined,
        startCodexThreadServer: () => assert.fail("unexpected Codex process"), startMuseSessionServer: () => assert.fail("unexpected Muse process") }),
    });
    context.after(async () => await connector.stop());
    connector.start();
    sockets.latest().open();
    sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
    const list = { event: "agent.list", agents: [agent("term-1", "w1:p1", "codex", CODEX_THREAD)] } as const;
    const giveUp = AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS);
    // One question more than the answers, so the last answer has been acted on.
    while (!giveUp.aborted && asked <= answers.length - (recorded ? 1 : 0)) {
      listener!(list);
      await new Promise((done) => setImmediate(done));
    }
    assert.equal(await readFile(join(conversations, CODEX_THREAD), "utf8").catch(() => undefined), recorded ? "work" : undefined, name);
    assert.deepEqual(said.filter(line => line === "no Codex session file"), ["no Codex session file"], name);
    reader.apply(list);
    await new Promise((done) => setImmediate(done));
    const stamped = reader.apply(list);
    assert.ok(stamped.event === "agent.list");
    assert.equal(stamped.agents[0]?.paid_key, recorded ? "work" : undefined, name);
    await connector.stop();
  }
});

void test("only the agent still in its launch carries the role that launch was started with", () => {
  const launch = record(CLAUDE_ID, "claude", CLAUDE_SESSION,
    { ...PROCESS_LAUNCH, launchSettings: { permissionMode: "bypass", startedRole: "lane" } });
  const started = (listed: RawAgentSnapshot) => {
    const stamped = stampFeedEvent({ event: "agent.list", agents: [listed] }, { kind: "ok", records: [launch] }, "default", () => undefined);
    assert.ok(stamped.event.event === "agent.list");
    return stamped.event.agents.map((row) => row.started_role);
  };
  assert.deepEqual(started(agent("term-1", "w1:p1", "claude", CLAUDE_SESSION)), ["lane"]);
  assert.deepEqual(started(agent("term-9", "w9:p1", "claude", CLAUDE_SESSION)), [undefined]);
});

const MUSE_SESSION = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
const MUSE_NEXT = "01a2b7ac-9104-7b20-8901-1bdac5ecd239";

void test("a Muse bypass launch keeps its mark until something shows that launch is over", () => {
  const tupleOf = (value: string) => ({ agent: "muse", source: herdrSessionSourceFor("muse"), kind: "id" as const, value });
  const muse = (session?: string): RawAgentSnapshot => ({ terminal_id: "term-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle",
    agent: "muse", name: "muse-lane", ...(session === undefined ? {} : { agent_session: tupleOf(session) }) });
  const launch: AgentIdentityRecord = { cairnAgentId: CLAUDE_ID, herdrSession: "default", agentKind: "muse", tuple: tupleOf(MUSE_SESSION),
    launchPaneId: "w1:p1", launchedAtMs: 1_000, ...BYPASS_LAUNCH };
  const read = { ...launch, launchProcess: LAUNCH_PROCESS };
  const other = { pid: 5151, startedAtMs: LAUNCH_PROCESS.startedAtMs };
  const later: AgentIdentityRecord = { ...record(CODEX_ID, "codex", CODEX_THREAD), launchTerminalId: "term-1", launchedAtMs: 2_000 };
  const mark = (row: RawAgentSnapshot, records: readonly AgentIdentityRecord[], process?: Reading["process"], museRead = true) => {
    const stamped = stampFeedEvent({ event: "agent.list", agents: [row] }, { kind: "ok", records }, "default",
      () => process === undefined ? undefined : { process, listedSession: MUSE_SESSION }, undefined, undefined, museRead).event;
    return stamped.event === "agent.list" ? stamped.agents[0]?.permission_mode : "no list";
  };
  assert.deepEqual({
    firstRow: mark(muse(), [launch]),
    listed: mark(muse(MUSE_SESSION), [launch]),
    // A reading made under the conversation before /new still proves the process.
    afterNew: mark(muse(MUSE_NEXT), [read], LAUNCH_PROCESS),
    notYetRead: mark(muse(MUSE_NEXT), [read]),
    noProcessYet: mark(muse(MUSE_NEXT), [launch]),
  }, { firstRow: "bypass", listed: "bypass", afterNew: "bypass", notYetRead: "bypass", noProcessYet: "bypass" });
  assert.deepEqual({
    otherProcess: mark(muse(MUSE_SESSION), [read], other),
    otherKind: mark({ ...muse(), agent: "claude" }, [launch]),
    laterLaunch: mark(muse(), [launch, later]),
    notReadHere: mark(muse(), [launch], undefined, false),
  }, { otherProcess: undefined, otherKind: undefined, laterLaunch: undefined, notReadHere: undefined });
});

void test("Windows Muse withholds bypass until its launch birth is recorded and still matches", () => {
  const tuple = { agent: "muse", source: herdrSessionSourceFor("muse"), kind: "id" as const, value: MUSE_SESSION };
  const launch: AgentIdentityRecord = { cairnAgentId: CLAUDE_ID, herdrSession: "default", agentKind: "muse",
    tuple, ...BYPASS_LAUNCH };
  const row: RawAgentSnapshot = { terminal_id: "term-1", pane_id: "w1:p1", workspace_id: "w1", agent_status: "idle", agent: "muse" };
  const mark = (record: AgentIdentityRecord, process?: Reading["process"]) => {
    const { event } = stampFeedEvent({ event: "agent.list", agents: [row] }, { kind: "ok", records: [record] }, "default",
      () => process === undefined ? undefined : { process, listedSession: undefined }, undefined, undefined, true, true);
    return event.event === "agent.list" ? event.agents[0]?.permission_mode : undefined;
  };
  const recorded = { ...launch, launchProcess: LAUNCH_PROCESS };
  assert.equal(mark(launch, LAUNCH_PROCESS), undefined);
  assert.equal(mark(recorded), undefined);
  assert.equal(mark(recorded, LAUNCH_PROCESS), "bypass");
  assert.equal(mark(recorded, { ...LAUNCH_PROCESS, startedAtMs: LAUNCH_PROCESS.startedAtMs + 1 }), undefined);
  const updates = (bypassLaunch: boolean) => stampFeedEvent({ event: "agent.list", agents: [{ ...row, agent_session: tuple }] },
    { kind: "ok", records: [launch] }, "default",
    () => ({ process: LAUNCH_PROCESS, listedSession: tuple.value, bypassLaunch }), undefined, undefined, true, true).launchProcesses;
  assert.deepEqual(updates(false), [], "a replacement without the bypass arguments cannot claim the launch");
  assert.deepEqual(updates(true).map(update => update.launchProcess), [LAUNCH_PROCESS]);
});

void test("Muse attachment follows the held conversation and retires after a confirmed exit", () => {
  const tuple = { agent: "muse", source: herdrSessionSourceFor("muse"), kind: "id" as const, value: MUSE_SESSION };
  const saved: AgentIdentityRecord = { cairnAgentId: CLAUDE_ID, herdrSession: "default", agentKind: "muse", tuple,
    lastBoundTerminalId: "term-1", lastBoundPaneId: "w1:p1" };
  const listed = { ...agy(undefined), agent: "muse", agent_session: tuple };
  const counts = { since: new Map<string, number>() };
  const read = (record: AgentIdentityRecord, agents: readonly RawAgentSnapshot[], held: string | undefined, nowMs: number) => {
    const stamped = stampFeedEvent({ event: "agent.list", agents: [...agents] }, { kind: "ok", records: [record] }, "default",
      undefined, { panes: [paneOf()], run: undefined, counts, nowMs,
        geminiHeld: new Map(held === undefined ? [] : [["term-1", held]]) }, undefined, true);
    counts.since = new Map(stamped.goneSince ?? []);
    return stamped.attachments;
  };
  const attachment = { cwd: FOLDER, working: false };
  assert.deepEqual(read(saved, [listed], MUSE_SESSION, 0), [{ cairnAgentId: CLAUDE_ID, attached: attachment }]);
  const attached = { ...saved, attached: attachment };
  assert.deepEqual(read(attached, [{ ...listed, agent_session: { ...tuple, value: MUSE_NEXT } }], MUSE_NEXT, 1),
    [{ cairnAgentId: CLAUDE_ID, attached: { ...attachment, otherSession: true } }]);
  assert.deepEqual(read(attached, [], undefined, 2), []);
  assert.deepEqual(read(attached, [], undefined, 600_002), [{ cairnAgentId: CLAUDE_ID, attached: null }]);
});
