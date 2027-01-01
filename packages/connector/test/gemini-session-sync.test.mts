import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { herdrSessionSourceFor } from "@cairn/contract";

import { StartAttempts } from "../src/actions/start-attempts.ts";
import { geminiSessionOf } from "../src/actions/unrouted-gemini.ts";
import { readAgentIdentities, recordAgentIdentity, recordSessionRotations, type ProviderTuple } from "../src/agent-identities.ts";
import { geminiChildEnvironment } from "../src/gemini-launch-env.ts";
import type { HeldConversation } from "../src/gemini-lock.ts";
import { geminiFolderStamp, GeminiSessionSync, recordGeminiRoute, savedGeminiConversations, windowsGeminiRoute,
  type GeminiForeground, type GeminiRouteProcess } from "../src/gemini-session-sync.ts";
import * as geminiSync from "../src/gemini-session-sync.ts";
import { argvDigest } from "../src/managed-pane-launch.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const FIRST = "02c4728f-ed12-48d3-a594-12a7e4beaf48";
const SECOND = "7d3f1a20-0c9e-4b7a-9d51-3f2a8c6e1b04";

/** One agy pane as Herdr, the system and agy's database would show it. */
const geminiTuple = (value: string): ProviderTuple => ({ agent: "agy", source: herdrSessionSourceFor("gemini"), kind: "id", value });

void test("a setup log is selected only for the proven Gemini conversation", () => {
  const name = `setup-check-${"0".repeat(20)}`;
  const agents = [{ terminal_id: "term-1", agent_status: "idle", agent: "agy", name, agent_session: geminiTuple(FIRST) }] as const;
  assert.equal(typeof geminiSync.setupCheckNameForConversation, "function");
  assert.equal(geminiSync.setupCheckNameForConversation(agents, FIRST, () => true), name);
  assert.equal(geminiSync.setupCheckNameForConversation(agents, FIRST, () => false), undefined);
});

function pane(windows = false, parseSession = false) {
  const state = {
    listed: FIRST as string | undefined, held: { conversation: FIRST } as HeldConversation, saved: true, routed: true,
    takes: true, startedAtMs: 1, terminalId: "term-1", pid: 11, folder: 1, restartAfterRead: false, summaries: 1, lockReadThrows: false,
    busy: false, inFront: true, looks: 0, diagnoses: 0, dbReads: 0, pending: false,
    beforeRead: undefined as (() => void | Promise<void>) | undefined, afterRecord: undefined as (() => void) | undefined,
    afterReport: undefined as (() => void) | undefined, savedId: SECOND,
  };
  const calls: string[] = [];
  const session = () => parseSession && state.listed !== undefined ? geminiSessionOf(geminiTuple(state.listed)) : state.listed;
  const herdr = { name: undefined as string | undefined, refusesRename: false, swaps: "" as "" | "start" | "terminal" | "pid" | "conversation", setByPerson: false, reportThrows: false, renamesTo: undefined as string | undefined };
  const sync = new GeminiSessionSync({
    foreground: (): Promise<GeminiForeground | undefined> => {
      state.looks += 1;
      return Promise.resolve(state.inFront ? { terminalId: state.terminalId, workspaceId: "w1", session: session(),
        pid: state.pid, startedAtMs: state.startedAtMs, info: {} } : undefined);
    },
    readHeld: async () => {
      calls.push("read");
      if (state.restartAfterRead) state.startedAtMs += 1;
      await state.beforeRead?.();
      const held = windows && typeof state.held === "object" ? { ...state.held, startedAtMs: state.startedAtMs } : state.held;
      if (state.lockReadThrows) throw new Error("presence unreadable");
      return new Map([[state.pid, held]]);
    },
    saved: () => {
      state.dbReads += 1;
      const ids = state.saved ? [FIRST, state.savedId] : [];
      return state.busy ? undefined : new Set(windows ? ids.map(id => id.toLowerCase()) : ids);
    },
    record: (_pane, conversation) => {
      calls.push(`record ${conversation}`);
      return Promise.resolve(state.routed);
    },
    ...(windows && { windowsRoute: (_pane: GeminiRouteProcess, conversation: string) => {
      if (state.pending) return Promise.resolve("pending" as const);
      if (!state.routed) return Promise.resolve("other" as const);
      return Promise.resolve(() => { calls.push(`record ${conversation}`); state.afterRecord?.(); return true; });
    } }),
    report: (_paneId, conversation) => {
      calls.push(`report ${conversation}`);
      if (state.takes) state.listed = conversation;
      // Herdr drops the name when the conversation changes.
      if (state.takes) herdr.name = herdr.setByPerson ? "theirs" : undefined;
      if (herdr.swaps === "start") state.startedAtMs += 1;
      if (herdr.swaps === "terminal") state.terminalId = "term-2";
      if (herdr.swaps === "pid") state.pid = 12;
      if (herdr.swaps === "conversation") state.listed = FIRST;
      state.afterReport?.();
      return herdr.reportThrows ? Promise.reject(new Error("socket closed")) : Promise.resolve();
    },
    listedName: () => Promise.resolve(herdr.name),
    rename: (_paneId, name) => {
      calls.push(`rename ${name}`);
      if (herdr.refusesRename) return Promise.reject(new Error("agent_name_taken"));
      herdr.name = herdr.renamesTo ?? name;
      return Promise.resolve();
    },
    refresh: () => { calls.push("refresh"); },
    folderStamp: () => String(state.folder),
    summariesStamp: () => String(state.summaries),
    onDiagnostic: () => { state.diagnoses += 1; },
  });
  const list = async () => {
    calls.length = 0;
    await sync.observe([{ paneId: "w1:p1", terminalId: windows ? state.terminalId : "term-1", session: session() }]);
    return [...calls];
  };
  const cleared = () => { state.held = { conversation: SECOND }; state.folder += 1; };
  return { state, sync, list, cleared, herdr };
}

void test("Windows session sync checks the lock and process birth again before writing and reporting", async () => {
  const { sync, state, list, cleared, herdr } = pane(true);
  herdr.name = "gem";
  let reads = 0;
  state.beforeRead = () => { if (++reads === 2) state.startedAtMs += 1; };
  cleared();
  assert.ok(!(await list()).includes(`record ${SECOND}`), "a changed birth prevents the route write");
  state.beforeRead = undefined;
  state.afterRecord = () => { state.held = { conversation: FIRST }; };
  assert.ok(!(await list()).includes(`report ${SECOND}`), "a changed lock prevents the report");
  assert.equal(state.listed, FIRST);
  state.afterRecord = undefined;
  state.held = { conversation: SECOND };
  sync.statusChanged("w1:p1");
  assert.deepEqual((await list()).filter(call => !["refresh", "read"].includes(call)), [
    `record ${SECOND}`, `report ${SECOND}`, "rename gem",
  ]);
  assert.equal(herdr.name, "gem");
});

void test("Windows session sync retries a name lost after a successful report and a failed lock reread", async () => {
  const { state, list, cleared, herdr } = pane(true);
  herdr.name = "gem";
  state.afterReport = () => { state.lockReadThrows = true; };
  cleared();
  assert.ok((await list()).includes(`report ${SECOND}`));
  assert.equal(state.listed, SECOND);
  assert.equal(herdr.name, undefined);
  state.afterReport = undefined;
  state.lockReadThrows = false;
  assert.deepEqual((await list()).filter(call => call.startsWith("report") || call.startsWith("rename")), ["rename gem"]);
  assert.equal(herdr.name, "gem");
  assert.deepEqual(await list(), []);
});

void test("a queued Windows session rotation keeps its proof after agy quits", async () => {
  const { sync, state, list, cleared } = pane(true);
  cleared();
  await list();
  const launch = { pid: state.pid, startedAtMs: state.startedAtMs };
  const queued = sync.holdForRotation(state.terminalId, launch, FIRST);
  assert.equal(sync.holdForRotation(state.terminalId, { ...launch, startedAtMs: launch.startedAtMs + 1 }, FIRST)(), undefined);
  await sync.observe([]);
  assert.equal(sync.readingFor(state.terminalId, launch.pid), "unknown");
  assert.equal(queued(), SECOND);
  sync.reset();
  assert.equal(queued(), undefined);
});

void test("a Windows rotation queued before the new list never marks the new conversation away from the old lock", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-gemini-rotation-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  for (const when of ["before the new read", "quit before the read", "quit after the read"]) {
    const { sync, state, list, cleared } = pane(true);
    await list();
    const path = join(folder, when + ".json");
    const launchProcess = { pid: state.pid, startedAtMs: state.startedAtMs };
    const fromTuple = geminiTuple(FIRST);
    const tuple = geminiTuple(SECOND);
    const cairnAgentId = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
    const launchTerminalId = state.terminalId;
    const marked = when === "quit after the read";
    assert.deepEqual(await recordAgentIdentity(path, {
      cairnAgentId, herdrSession: "test", agentKind: "gemini", tuple: fromTuple, launchPaneId: "w1:p1", launchTerminalId, launchProcess,
      attached: { cwd: folder, ...(marked && { otherSession: true as const }) },
    }, []), { kind: "recorded" });
    const heldNow = sync.holdForRotation(launchTerminalId, launchProcess, fromTuple.value);
    state.listed = tuple.value;
    const readStarted = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    let reading: ReturnType<typeof list> | undefined;
    if (when === "before the new read") {
      cleared();
      state.beforeRead = () => { readStarted.resolve(); return finishRead.promise; };
      reading = list();
      await readStarted.promise;
    }
    if (when === "quit before the read") {
      state.inFront = false;
      await list();
      await sync.observe([]);
    }
    if (marked) {
      cleared();
      await list();
      await sync.observe([]);
    }
    try {
      await recordSessionRotations(path, [{ cairnAgentId, fromTuple, tuple, launchTerminalId, launchProcess,
        launchId: undefined, judgedSwitch: null, heldNow }]);
      const store = await readAgentIdentities(path);
      assert.ok(store.kind === "ok", when);
      assert.deepEqual(store.records.map(record => [record.tuple.value, record.attached?.otherSession]), [[SECOND, undefined]], when);
    } finally {
      finishRead.resolve();
      await reading;
    }
  }
});

void test("Windows session sync recognizes an uppercase Herdr echo and restores the agent name", async () => {
  const { state, list, herdr } = pane(true, true);
  const conversation = SECOND.toUpperCase();
  herdr.name = "gem";
  state.savedId = conversation;
  state.held = { conversation };
  assert.ok((await list()).includes(`report ${conversation}`));
  assert.equal(state.listed, conversation);
  assert.equal(herdr.name, "gem");
  assert.ok(!(await list()).includes(`report ${conversation}`));
});

void test("Windows session sync restores the name and settles after a differently cased Herdr echo", async () => {
  const { state, list, cleared, herdr } = pane(true, true);
  herdr.name = "gem";
  cleared();
  state.afterReport = () => {
    state.listed = SECOND.toUpperCase();
    state.held = { conversation: SECOND.slice(0, 8).toUpperCase() + SECOND.slice(8) };
  };
  const first = await list();
  assert.equal(herdr.name, "gem");
  assert.deepEqual(first.filter(call => !["refresh", "read"].includes(call)), [
    `record ${SECOND}`, `report ${SECOND}`, "rename gem",
  ]);
  assert.equal(first.at(-1), "refresh");
  const next = await list();
  assert.ok(!next.some(call => call.startsWith("report ") || call.startsWith("record ")));
  assert.deepEqual(await list(), []);
});

void test("Windows session sync shares five lists across failures until a change refills them", async () => {
  const { state, list, sync } = pane(true);
  state.held = "skipped";
  await list();
  state.held = "unknown";
  assert.ok((await list()).includes("read"));
  state.held = "none";
  assert.ok((await list()).includes("read"));
  state.lockReadThrows = true;
  assert.ok((await list()).includes("read"));
  state.lockReadThrows = false;
  state.held = { conversation: SECOND };
  state.busy = true;
  assert.ok((await list()).includes("read"));
  state.busy = false;
  state.pending = true;
  assert.ok((await list()).includes("read"));
  const counts = [state.looks, state.dbReads];
  assert.deepEqual(await list(), []);
  assert.deepEqual([state.looks, state.dbReads], counts);
  state.held = "unknown";
  for (const change of [
    () => { state.summaries += 1; },
    () => { state.folder += 1; },
    () => sync.statusChanged("w1:p1"),
    () => { state.terminalId = "term-2"; },
    () => { state.listed = undefined; },
  ]) {
    change();
    for (let listNumber = 0; listNumber < 5; listNumber += 1) assert.ok((await list()).includes("read"));
    assert.deepEqual(await list(), []);
  }
});

void test("Windows session sync keeps a waiting conversation through an unread lock and settles it when saved", async () => {
  const { state, list, cleared } = pane(true);
  state.saved = false;
  cleared();
  assert.ok(!(await list()).includes(`report ${SECOND}`));
  assert.deepEqual(await list(), []);
  state.summaries += 1;
  state.lockReadThrows = true;
  assert.ok((await list()).includes("read"));
  state.saved = true;
  state.lockReadThrows = false;
  assert.ok((await list()).includes(`report ${SECOND}`));
  await list();
  assert.deepEqual(await list(), []);
});

void test("a Windows Herdr reset invalidates an in-flight lock reading", async () => {
  const { state, sync, list, cleared } = pane(true);
  cleared();
  state.beforeRead = () => sync.reset();
  assert.deepEqual(await list(), ["read"]);
  assert.equal(sync.heldNow().size, 0);
  state.beforeRead = undefined;
  assert.ok((await list()).includes(`report ${SECOND}`));
});

void test("Windows allows listed sessions while a restart mark has no certain lock reading", async () => {
  const { state, sync, list } = pane(true);
  state.held = "unknown";
  await list();
  assert.equal(sync.allowsListedSession("term-1", FIRST), true);
  assert.equal(sync.heldNow().has("term-1"), false);
  state.held = { conversation: FIRST };
  await list();
  assert.equal(sync.heldNow().get("term-1"), FIRST);
  state.held = "unknown";
  sync.statusChanged("w1:p1");
  await list();
  assert.equal(sync.heldNow().has("term-1"), false);
  assert.equal(sync.readingFor("term-1", 11), "unknown");
  assert.equal(sync.allowsListedSession("term-1", FIRST), true);
});

void test("a moved Windows pane needs exactly one matching start and reuses only its successful starter proof", async context => {
  const root = await mkdtemp(join(tmpdir(), "gemini-windows-route-"));
  const attempts = new StartAttempts(root, "test");
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const startPane = { paneId: "w1:p1", workspaceId: "w1", terminalId: "terminal" };
  const argv = ["C:\\test\\agy.exe", "--conversation", FIRST];
  const start = (id: string, args: string[]) => {
    attempts.consumeCreate(id, 1);
    attempts.bind(id, 1, startPane);
    assert.equal(attempts.consumeStart(id, 1, startPane.paneId, startPane.terminalId, {
      result: { paneId: startPane.paneId, agentId: startPane.terminalId, sessionId: null },
      launch: { link: argv[0]!, script: "starter", argvDigest: argvDigest(args),
        childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), leg: "leg", notBeforeMs: 0 },
    }), true);
  };
  start("other-args", [argv[0]!]);
  start("gateway", argv);
  let checks = 0;
  let proved: boolean | undefined;
  const prepare = windowsGeminiRoute(attempts, () => { checks += 1; return Promise.resolve(proved); });
  const moved = { paneId: "w2:p5", workspaceId: "w2", terminalId: startPane.terminalId, pid: 11, startedAtMs: 1,
    info: { foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "agy.exe", argv }] } };
  assert.equal(await prepare(moved, SECOND), "pending");
  proved = false;
  assert.equal(await prepare(moved, SECOND), "other");
  assert.equal(attempts.rememberedGeminiRoute(SECOND), undefined);
  proved = true;
  const record = await prepare(moved, SECOND);
  assert.equal(typeof record === "function" && record(), true);
  assert.equal(attempts.rememberedGeminiRoute(SECOND), "gateway");
  attempts.rememberOwnGeminiConversation(FIRST);
  const own = await prepare(moved, FIRST);
  assert.equal(typeof own === "function" && own(), false);
  assert.equal(attempts.rememberedGeminiRoute(FIRST), "own-login");
  assert.equal(checks, 3, "the successful starter proof is reused");
  proved = undefined;
  assert.equal(await prepare({ ...moved, startedAtMs: 2 }, FIRST), "pending");
  proved = true;
  const ready = await prepare(moved, "another-conversation");
  start("ambiguous", argv);
  assert.equal(typeof ready === "function" && ready(), false, "a second start invalidates a prepared write");
  assert.equal(await prepare(moved, FIRST), "other");
  assert.equal(checks, 5, "ambiguity is decided before reading any starter record");
  attempts.releaseGeminiTerminal(startPane);
  assert.equal(await prepare(moved, FIRST), "other");
});

void test("a cleared agent's conversation is recorded on its route before Herdr hears of it", async () => {
  const { sync, list, cleared } = pane();
  // The listed conversation has its route remembered too.
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
  assert.equal(sync.proven("term-1", FIRST), true);
  cleared();
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
  assert.equal(sync.proven("term-1", SECOND), true);
  assert.equal(sync.proven("term-1", FIRST), false);
});

void test("a report of another conversation leaves the agent under its name", async () => {
  for (const [row, set, after, renames, diagnoses] of [
    ["kept", {}, "gem", 1, 0], ["none listed", { name: undefined }, undefined, 0, 0], ["rename refused", { refusesRename: true }, undefined, 1, 1],
    ["another process in front", { swaps: "start" }, undefined, 0, 1], ["another terminal", { swaps: "terminal" }, undefined, 0, 1],
    ["another PID", { swaps: "pid" }, undefined, 0, 1], ["another conversation listed", { swaps: "conversation" }, undefined, 0, 1], ["a name set meanwhile", { setByPerson: true }, "theirs", 0, 0],
    ["the report threw", { reportThrows: true }, "gem", 1, 1], ["the listing shows another name", { renamesTo: "other" }, "other", 1, 1],
  ] as const) {
    const { state, list, cleared, herdr } = pane();
    Object.assign(herdr, { name: "gem" }, set);
    await list();
    cleared();
    const calls = await list();
    assert.deepEqual([herdr.name, calls.filter((call) => call.startsWith("rename")).length, state.diagnoses, state.listed], [after, renames, diagnoses, row === "another conversation listed" ? FIRST : SECOND], row);
  }
});

void test("an idle agy pane reads no lock after it was read once", async () => {
  const { sync, list } = pane();
  await list();
  assert.deepEqual(await list(), []);
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"]);
});

void test("an unsaved conversation is reported only at a later status change that finds it saved", async () => {
  const { state, sync, list, cleared } = pane();
  await list();
  state.saved = false;
  cleared();
  assert.deepEqual(await list(), ["read", "refresh"]);
  assert.deepEqual(await list(), [], "not looked at again on every list");
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"], "the first message's status change can still find no step");
  state.saved = true;
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a row agy saves after the last status change is found when its database changes", async () => {
  const { state, list, cleared } = pane();
  await list();
  state.saved = false;
  cleared();
  await list();
  state.summaries += 1;
  assert.deepEqual(await list(), [], "a write that saved nothing reads no lock");
  state.saved = true;
  assert.deepEqual(await list(), [], "an unchanged database is not asked again");
  state.summaries += 1;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("POSIX Gemini session sync wakes for a saved UUID and settles across spelling differences", async () => {
  const { state, list, herdr } = pane(false, true);
  const conversation = SECOND.toUpperCase();
  await list();
  state.held = { conversation };
  state.folder += 1;
  state.saved = false;
  assert.deepEqual(await list(), ["read", "refresh"]);

  herdr.name = "gem";
  state.saved = true;
  state.summaries += 1;
  state.afterReport = () => { state.listed = SECOND; };
  assert.deepEqual(await list(), ["read", `record ${conversation}`, `report ${conversation}`, "rename gem", "refresh"]);
  assert.equal(herdr.name, "gem");
  assert.deepEqual(await list(), ["read", `record ${conversation}`]);
  assert.deepEqual(await list(), []);
});

void test("a lock reading that throws is made again on the next list", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.lockReadThrows = true;
  assert.deepEqual(await list(), ["read"]);
  state.lockReadThrows = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("no lock, a failed reading, a changed process and an unrouted agy report nothing", async () => {
  for (const [name, arrange] of [
    ["no lock", (state: ReturnType<typeof pane>["state"]) => { state.held = "none"; }],
    ["failed", (state: ReturnType<typeof pane>["state"]) => { state.held = "unknown"; }],
    ["restarted", (state: ReturnType<typeof pane>["state"]) => { state.restartAfterRead = true; }],
    ["unrouted", (state: ReturnType<typeof pane>["state"]) => { state.routed = false; }],
  ] as const) {
    const { state, list, cleared } = pane();
    await list();
    cleared();
    arrange(state);
    const calls = await list();
    assert.equal(calls.some((call) => call.startsWith("report")), false, name);
    if (name === "restarted") assert.equal(calls.some((call) => call.startsWith("record")), false, "read again before the route is recorded");
  }
});

void test("a route that cannot be recorded without the daemon's identity is an error, so it is tried again", async () => {
  const pane = { paneId: "w1:p1", terminalId: "term-1", workspaceId: "w1", session: FIRST, pid: 11, startedAtMs: 1, info: {} };
  const attempts = { geminiTerminalLane: () => undefined, recordGeminiGatewayConversation: () => true, rememberOwnGeminiConversation: () => true };
  const mark = (gateway: boolean | undefined) => () => Promise.resolve(gateway);
  await assert.rejects(recordGeminiRoute(attempts, undefined, pane, SECOND, mark(false)), /identity/u);
  assert.equal(await recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(false)), true);
  assert.equal(await recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(true)), false, "a gateway agy with no lane has no route");
  await assert.rejects(recordGeminiRoute(attempts, "daemon", pane, SECOND, mark(undefined)), /environment/u);
  assert.equal(await recordGeminiRoute(undefined, undefined, pane, SECOND, mark(false)), true);
});

void test("a busy database has the pane looked at again", async () => {
  const { state, list, cleared } = pane();
  await list();
  state.busy = true;
  cleared();
  assert.deepEqual(await list(), ["read", "refresh"]);
  state.busy = false;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a new daemon generation drops the lock proofs and pane states", async () => {
  const { sync, list } = pane();
  await list();
  sync.reset();
  assert.equal(sync.proven("term-1", FIRST), false);
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
});

void test("a pane listed as agy with no agy in front stops being looked at", async () => {
  const { state, list } = pane();
  state.inFront = false;
  for (let lists = 0; lists < 8; lists += 1) await list();
  const looks = state.looks;
  await list();
  assert.equal(state.looks, looks);
});

void test("a lock proof is dropped when the pane has no agy in front", async () => {
  const { state, sync, list } = pane();
  await list();
  state.inFront = false;
  sync.statusChanged("w1:p1");
  await list();
  assert.equal(sync.proven("term-1", FIRST), false);
});

void test("a lock reading that keeps failing is diagnosed once", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.lockReadThrows = true;
  await list();
  await list();
  assert.equal(state.diagnoses, 1);
});

void test("a listed conversation whose route could not be recorded is asked again", async () => {
  const { state, sync, list } = pane();
  state.routed = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${FIRST}`]);
  state.routed = true;
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read", `record ${FIRST}`]);
  sync.statusChanged("w1:p1");
  assert.deepEqual(await list(), ["read"], "a recorded route is not asked again");
  assert.equal(state.diagnoses, 1);
});

void test("a report Herdr ignored is sent again on the next list", async () => {
  const { state, list, cleared } = pane();
  await list();
  cleared();
  state.takes = false;
  assert.deepEqual(await list(), ["read", "refresh", `record ${SECOND}`, `report ${SECOND}`]);
  state.takes = true;
  assert.deepEqual(await list(), ["read", `record ${SECOND}`, `report ${SECOND}`, "refresh"]);
});

void test("a conversation is saved once agy's database holds a step for it, and an unreadable database is diagnosed once", async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-saved-"));
  const diagnoses: string[] = [];
  const saved = savedGeminiConversations(geminiHome, (message) => { diagnoses.push(message); });
  try {
    assert.equal(saved(), undefined, "a database that is not there was not read");
    assert.equal(saved(), undefined);
    assert.equal(diagnoses.length, 1);
    const database = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    database.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, step_count integer)");
    database.prepare("INSERT INTO conversation_summaries VALUES (?, 2), (?, 0)").run(FIRST.toUpperCase(), SECOND);
    database.close();
    assert.deepEqual([...saved() ?? []], [FIRST]);
    const writer = new DatabaseSync(join(geminiHome, "conversation_summaries.db"));
    writer.exec("BEGIN EXCLUSIVE");
    assert.equal(saved(), undefined, "a busy database is not an unsaved conversation");
    writer.close();
    assert.equal(diagnoses.length, 1);
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("the stamp changes for a new lock file and for a resume that only rewrites agy's last conversations", async () => {
  const geminiHome = await mkdtemp(join(tmpdir(), "gemini-stamp-"));
  try {
    const missing = geminiFolderStamp(geminiHome);
    await mkdir(join(geminiHome, "presence"));
    const locked = geminiFolderStamp(geminiHome);
    await mkdir(join(geminiHome, "cache"));
    await writeFile(join(geminiHome, "cache", "last_conversations.json"), "{}");
    assert.equal(new Set([missing, locked, geminiFolderStamp(geminiHome)]).size, 3);
  } finally {
    await rm(geminiHome, { recursive: true, force: true });
  }
});

void test("a fresh list is asked for as soon as the held conversation changes, reported or not", async () => {
  for (const [name, set] of [["first read", {}], ["unsaved", { saved: false }], ["refused", { routed: false }]] as const) {
    const { state, list, cleared } = pane();
    if (name !== "first read") { await list(); cleared(); Object.assign(state, set); }
    assert.deepEqual((await list()).slice(0, 2), ["read", "refresh"], name);
  }
});

void test("an agy in front that holds no conversation is told apart from one not read", async () => {
  const { state, sync, list } = pane();
  state.held = "none";
  const told: (string | null | undefined)[] = [];
  for (let reading = 0; reading < 5; reading += 1) {
    await list();
    told.push(sync.heldNow().get("term-1"));
  }
  assert.deepEqual(told, [undefined, undefined, undefined, undefined, null]);
});

void test("a read that fails says nothing to the record, and keeps the proof", async () => {
  for (const [row, fail] of [["locks", { lockReadThrows: true }], ["unknown", { held: "unknown" as const }]] as const) {
    const { state, sync, list } = pane();
    await list();
    Object.assign(state, fail);
    state.folder += 1;
    await list();
    assert.deepEqual([sync.heldNow().has("term-1"), sync.proven("term-1", FIRST), sync.lastHeld("term-1")], [false, true, FIRST], row);
    Object.assign(state, { lockReadThrows: false, held: { conversation: FIRST } });
    await list();
    assert.equal(sync.heldNow().get("term-1"), FIRST, row);
  }
});

void test("an agy resumed by hand after a quit is read again when its first reading holds nothing", async () => {
  const { state, sync, list } = pane();
  await list();
  state.inFront = false;
  sync.statusChanged("w1:p1");
  await list();
  Object.assign(state, { inFront: true, held: "none" });
  sync.statusChanged("w1:p1");
  await list();
  assert.equal(sync.heldNow().get("term-1"), null);
  // The lock appears, and nothing else happens in the pane.
  state.held = { conversation: FIRST };
  await list();
  assert.equal(sync.heldNow().get("term-1"), FIRST);
});

void test("the start of the agy holding a conversation is known once its lock was read", async () => {
  const { state, sync, list } = pane();
  state.startedAtMs = 42;
  assert.equal(sync.startedAt(FIRST), undefined);
  await list();
  assert.deepEqual([sync.startedAt(FIRST), sync.startedAt(SECOND)], [42, undefined]);
  sync.reset();
  assert.equal(sync.startedAt(FIRST), undefined);
});

void test("the start of an agy that has ended is forgotten", async () => {
  const { sync, list } = pane();
  await list();
  await sync.observe([]);
  assert.equal(sync.startedAt(FIRST), undefined);
});

void test("a conversation reopened in another terminal keeps its start across later lists", async () => {
  const { state, sync, list } = pane();
  await list();
  await sync.observe([]);
  state.terminalId = "term-2";
  state.startedAtMs = 42;
  state.folder += 1;
  for (let turn = 0; turn < 2; turn += 1) await sync.observe([{ paneId: "w1:p2", terminalId: "term-2", session: state.listed }]);
  assert.equal(sync.startedAt(FIRST), 42);
});
