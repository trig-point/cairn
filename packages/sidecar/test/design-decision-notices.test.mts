import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { DesignDecisionTicketState } from "@cairn/contract";
import { DESIGN_DECISION_NOTICES_SUFFIX } from "@cairn/contract/host-state-list";
import { designDecisionNotices } from "../src/design-decision-notices.ts";
import type { CheckedDesignDecision } from "../src/design-decision-store.ts";
import type { NoticeReceipts } from "../src/router/report-prompts.ts";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { notFound } from "./tracked-work-linear-fake.mts";
import { crewNoticeTargets } from "../src/crew-notice.ts";
import { readFleet } from "../src/tracked-work-owners.ts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { ScriptedFeedSource, agentList, rawAgent } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { openFastStore } from "./support/tracked-work-fast-store.mts";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";

void test("director notices batch linked tickets and rearm only after confirmed open work", async context => {
  const folder = mkdtempSync(join(tmpdir(), "design-notices-"));
  let database: DatabaseSync | undefined;
  context.after(() => { database?.close(); rmSync(folder, { recursive: true, force: true }); });
  const entry = (id: string, tickets: string[]): CheckedDesignDecision => ({ entry: {
    id, tickets, words: "Operator words", covers: "test", proof: "test", node: "host",
    receipt: { kind: "none", reason: "test", conversation: "test" }, writtenAt: "date", saidAt: "date",
  }, check: { result: "found" } });
  const decisions = [entry("first", ["CAI-1", "CAI-2"]), entry("second", ["CAI-1", "CAI-3"]), entry("empty", [])];
  let state: DesignDecisionTicketState = "unread", fail = false, directorFails = false, failSecond = false, decisionsUnread = false, directorSession = "director";
  const calls: string[][] = [], sent: { text: string; receipts: NoticeReceipts }[] = [], errors: unknown[] = [];
  const driver = new LinearDriver({ connectionId: "linear", connection: { reviewStates: {}, pullRequestConnectionId: "github", refreshIntervalSeconds: 900 },
    keySource: () => Promise.resolve({ kind: "key", key: "fixture" }), quota: new LinearQuota(() => new Date()),
    fetchRequest: (_input, init) => {
      const body = init?.body;
      if (typeof body !== "string") assert.fail("Expected a JSON request body");
      const { query, variables } = JSON.parse(body) as { query: string; variables: Record<string, string> };
      assert.match(query, /query DecisionTicketStates\(/u);
      const keys = Object.values(variables), problems: object[] = [];
      calls.push(keys);
      const data = Object.fromEntries(keys.map((key, index) => {
        const alias = `issue${index}`;
        if (key === "CAI-3") { problems.push(notFound(alias)); return [alias, null]; }
        const current = key === "CAI-1" ? state : "canceled";
        return [alias, current === "unread" ? null : { id: key, trashed: false, state: { type: current === "done" ? "completed" : current === "open" ? "started" : current } }];
      }));
      return Promise.resolve(Response.json({ data, ...(problems.length ? { errors: problems } : {}) }));
    },
  });
  const make = () => designDecisionNotices({
    statePath: join(folder, "state"), decisions: () => decisionsUnread ? ({ kind: "unreadable" }) : ({ kind: "read", decisions }),
    recipients: () => { if (directorFails || (failSecond && sent.length === 1)) throw new Error("Director read failed"); return { director: { nodeId: "host", sessionId: directorSession, occurrenceId: "one" }, directed: true, unknown: false, unread: false }; },
    reports: { submitNotice: (_target, text, receipts) => {
      assert.ok(receipts);
      if (fail) { receipts.settled("not-written"); throw new Error("Queue failed"); }
      sent.push({ text, receipts });
    } }, diagnostics: error => errors.push(error),
  });
  let notices = make();
  const poll = () => notices(() => ({ scope: { holder: "linear", context: "test" }, reader: driver }), new AbortController().signal);
  await poll();
  assert.deepEqual(calls[0], ["CAI-1", "CAI-2", "CAI-3"]);
  state = "done"; await poll();
  assert.equal(sent.length, 0);
  state = "canceled"; fail = true; await poll(); fail = false;
  assert.equal(errors.length, 2);
  failSecond = true; await poll(); failSecond = false;
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.receipts.wanted?.(), true);
  await Promise.all([poll(), poll()]);
  assert.deepEqual(sent.map(({ text }) => text), [
    'Automated notice: nobody builds this design decision ("first").',
    'Automated notice: nobody builds this design decision ("second").',
  ]);
  directorFails = true; assert.equal(sent[0]!.receipts.wanted?.(), "wait"); directorFails = false;
  assert.equal(errors.length, 4);
  assert.equal(sent[0]!.receipts.wanted?.(), true);
  await poll(); assert.equal(sent.length, 2);
  state = "unread"; await poll(); assert.equal(sent[0]!.receipts.wanted?.(), "wait");
  directorSession = "replacement"; assert.equal(sent[0]!.receipts.wanted?.(), false); directorSession = "director";
  assert.equal(sent[0]!.receipts.wanted?.(), "wait");
  state = "canceled"; await poll(); assert.equal(sent[0]!.receipts.wanted?.(), true);
  decisionsUnread = true; await poll(); assert.equal(sent[0]!.receipts.wanted?.(), "wait");
  decisionsUnread = false;
  const firstDecision = decisions.shift()!; assert.equal(sent[0]!.receipts.wanted?.(), false); decisions.unshift(firstDecision);
  assert.equal(sent[0]!.receipts.wanted?.(), "wait"); await poll(); assert.equal(sent[0]!.receipts.wanted?.(), true);
  const db = database = new DatabaseSync(join(folder, "state") + DESIGN_DECISION_NOTICES_SUFFIX);
  assert.equal(db.prepare("SELECT count(*) AS total FROM notices WHERE outcome = 'possibly-written'").get()?.total, 2);
  const original = notices;
  db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE ON notices BEGIN SELECT RAISE(FAIL, 'blocked'); END");
  sent[0]!.receipts.written();
  assert.equal(db.prepare("SELECT outcome FROM notices WHERE decision_id = 'first'").get()?.outcome, "possibly-written");
  notices = make(); await poll(); assert.equal(sent.length, 2);
  notices = original;
  await poll(); assert.equal(sent.length, 2);
  db.exec("DROP TRIGGER fail_receipt");
  await poll(); assert.deepEqual({ ...db.prepare("SELECT outcome FROM notices WHERE decision_id = 'first'").get() }, { outcome: "written" });
  sent[1]!.receipts.settled("not-written");
  await poll(); assert.equal(sent.length, 3);
  sent[2]!.receipts.settled("possibly-written");
  state = "unread"; await poll();
  state = "canceled"; await poll(); assert.equal(sent.length, 3);
  notices = make();
  await poll(); assert.equal(sent.length, 3);
  assert.deepEqual({ ...db.prepare("SELECT outcome FROM notices WHERE decision_id = 'second'").get() }, { outcome: "possibly-written" });
  state = "open"; await poll();
  state = "canceled"; await poll(); assert.equal(sent.length, 5);
  sent[3]!.receipts.written();
  decisions[0] = entry("first", ["CAI-2"]);
  await poll(); assert.match(sent[5]!.text, /"first"/u);
  decisions.splice(0);
  await poll(); assert.equal(db.prepare("SELECT 1 FROM notices").get(), undefined);
});

void test("unbuilt decisions reach the writer's crew and only its director", async context => {
  const folder = mkdtempSync(join(tmpdir(), "decision-crew-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = new ScriptedFeedSource("node-crew"), manager = new ScriptedFeedSource("node-director"), away = new ScriptedFeedSource("node-away");
  const feed = new FeedConsumer([source, manager, away], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const readers = { fleet: () => readFleet(feed, () => undefined), policyFor: () => ({ derive: { refreshIntervalMs: { project: Infinity, membership: Infinity }, reviewStates: new Map<string, never>() }, staleAfterMs: null }) };
  const crew = rawAgent("crew", { name: "crew-one", role: "orchestrator", agent_status: "idle" });
  const lane = rawAgent("lane", { name: "writer", role: "lane", parent_agent_id: crew.terminal_id });
  const director = rawAgent("director", { name: "director", role: "director", agent_status: "idle" });
  const designation = { ref: { kind: "session" as const, node: manager.nodeId, value: JSON.stringify(["claude", "session-director"]) },
    label: "director", updatedAt: new Date(0).toISOString() };
  const opened = openFastStore(":memory:");
  assert.ok(opened.kind === "opened");
  const store = opened.store, at = new Date(0).toISOString();
  function trackedProject(name: string, identifier: string): string {
    const projectRef = { connectionId: "tracker", externalId: name };
    const registered = store.register({ projectRef, words: "Build the project", tier: "now", doneCheck: { kind: "merged-prs" } });
    assert.ok(registered.kind === "registered");
    for (const [scope, snapshot] of [
      [{ role: "project" }, { name, url: new URL(`/project/${name}`, LINEAR_GRAPHQL_ENDPOINT).href }],
      [{ role: "membership" }, { members: [{ issueRef: { connectionId: "tracker", externalId: identifier }, presence: "present", identifier,
        title: "Ticket", url: new URL(`/issue/${identifier}`, LINEAR_GRAPHQL_ENDPOINT).href, teamId: "team", workflowStateId: "todo", workflowStateName: "Todo", category: "unstarted",
        priorityRank: 2, transitions: [], blockedBy: [], descriptionWait: null, sourceChangedAt: at, completedAt: null }] }],
    ] as const) {
      const begun = store.beginRefresh(projectRef, scope, at);
      assert.ok(begun.kind === "begun");
      assert.equal(store.commitRefresh(begun.ticket, { readAt: at, sourceChangedAt: null, outcome: "read", snapshot } as never).kind, "accepted");
    }
    return registered.itemId;
  }
  const itemId = trackedProject("project", "FOX-1"), otherItemId = trackedProject("other", "FOX-2"), thirdItemId = trackedProject("third", "FOX-3");
  const sharedPlan = { repository: "sample/project", changeId: "change" };
  const reader = { readDecisionTicketStates: (keys: readonly string[]) => Promise.resolve({ reads: new Map(keys.map(key => [key, { kind: "read", state: "canceled" }])) }) };
  try {
    source.open(1); manager.open(1); manager.emit(agentList([director])); away.open(1); away.emit(agentList([]));
    let awayGeneration = 1;
    const scenarios = [
      { name: "unnamed project follows foreign lanes", crews: ["crew-two"], expected: ["session-crew"], gone: true, unnamed: true, projectLane: true },
      { name: "unnamed project waits for current lane list", crews: ["crew-two"], expected: [], gone: true, unnamed: true, staleLaneList: true },
      { name: "found project with no crew beside unread project", crews: [], expected: ["session-director"], gone: true, unnamed: true, unreadMembership: true, knownProject: true, unknown: true },
      { name: "directed", crews: ["crew-one"], expected: ["session-crew", "session-director"] },
      { name: "foreign", crews: [], expected: ["session-crew"] },
      { name: "saved crew permits later director", crews: [], expected: ["session-crew"], laterDirector: true },
      { name: "foreign writer with another machine away", crews: [], expected: ["session-crew"], thirdAway: true },
      { name: "unparented foreign writer with another machine away", crews: [], expected: ["session-crew"], unparented: true, thirdAway: true },
      { name: "read foreign project beside unread project", crews: [], expected: ["session-crew"], gone: true, unreadMembership: true, knownProject: true },
      { name: "read directed project beside unread project", crews: ["crew-one"], expected: ["session-crew", "session-director"], gone: true, unreadMembership: true, knownProject: true },
      { name: "directed offline crew with another machine away", crews: ["crew-one"], expected: ["session-director"], gone: true, offline: true, thirdAway: true, returnCrew: true },
      { name: "listed writer without orchestrator", crews: [], expected: ["session-crew"], unparented: true },
      { name: "same names on another machine", crews: ["crew-one"], expected: ["session-crew", "session-director"], duplicateMachine: true },
      { name: "same writer name on one machine", crews: [], expected: ["session-crew"], duplicateWriter: true },
      { name: "ambiguous writer and no named project", crews: [], expected: [], duplicateWriter: true, noNamedProject: true },
      { name: "writer roster missing", crews: [], expected: [], missingRoster: true },
      { name: "writer roster missing with directed project", crews: ["crew-one"], expected: ["session-director"], missingRoster: true, knownProject: true },
      { name: "writer roster missing with foreign project", crews: [], expected: [], missingRoster: true, knownProject: true },
      { name: "parent links unreadable", crews: [], expected: ["session-crew"], unreadParent: true },
      { name: "parent roster unreadable with a saved link", crews: [], expected: ["session-crew"], unreadParentWithLink: true },
      { name: "parent unreadable and no named project", crews: [], expected: [], unreadParent: true, noNamedProject: true },
      { name: "tracked store unreadable", crews: [], expected: [], gone: true, missingStore: true },
      { name: "several crews share a repository", crews: ["crew-one"], expected: ["session-director"], gone: true, shared: true, twoCrews: true, unknown: true },
      { name: "abandoned project", crews: [], expected: ["session-director"], gone: true, abandoned: true, unknown: true },
      { name: "gone writer, foreign project", crews: [], expected: ["session-crew"], gone: true },
      { name: "gone writer, directed project", crews: ["crew-one"], expected: ["session-crew", "session-director"], gone: true },
      { name: "gone writer, directed offline crew", crews: ["crew-one"], expected: ["session-director"], gone: true, offline: true },
      { name: "gone writer, foreign offline crew", crews: [], expected: [], gone: true, offline: true },
      { name: "gone writer, first tracked ticket", crews: ["crew-one"], expected: ["session-crew", "session-director"], gone: true, earlier: true },
      { name: "gone writer, first crew is foreign", crews: ["crew-one"], expected: ["session-other"], gone: true, earlier: true, twoCrews: true },
      { name: "gone writer, first crew is directed", crews: ["crew-one"], expected: ["session-crew", "session-director"], gone: true, twoCrews: true },
      { name: "gone writer, unreadable crews", crews: ["crew-one"], expected: ["session-crew"], gone: true, unread: true },
      { name: "gone writer, project without crew", crews: ["crew-one"], expected: ["session-director"], gone: true, unnamed: true, unknown: true },
      { name: "unknown writer", crews: [], expected: ["session-director"], unknown: true },
      { name: "duplicate crew", crews: ["crew-one"], expected: [], duplicate: true, noNamedProject: true },
      { name: "unreadable crews", crews: ["crew-one"], expected: ["session-crew"], unread: true },
      { name: "project membership unreadable", crews: [], expected: [], gone: true, unreadMembership: true },
      { name: "project membership confirmed absent", crews: [], expected: ["session-director"], gone: true, membershipAbsent: true, unknown: true },
    ] as const;
    function laneFor(scenario: typeof scenarios[number]) {
      if ("unparented" in scenario) return { ...lane, parent_agent_id: null };
      if ("unreadParent" in scenario) return { ...lane, parent_agent_id: null, dispatch_roster_unavailable: true };
      if ("unreadParentWithLink" in scenario) return { ...lane, dispatch_roster_unavailable: true };
      return lane;
    }
    function rowsFor(scenario: typeof scenarios[number]) {
      return "offline" in scenario ? [] : [crew, ...("gone" in scenario ? [] : [laneFor(scenario)]),
        ...("projectLane" in scenario ? [{ ...lane, name: "builder", lane_ticket: "FOX-1" }] : []),
        ...("twoCrews" in scenario ? [rawAgent("other", { name: "crew-two", role: "orchestrator" })] : []),
        ...("duplicateWriter" in scenario ? [rawAgent("duplicate-writer", { name: "writer", role: "lane" })] : []),
        ...("duplicate" in scenario ? [rawAgent("duplicate", { name: "crew-one", role: "orchestrator" })] : [])];
    }
    function ticketsFor(scenario: typeof scenarios[number]) {
      if ("shared" in scenario) return ["FOX-1"];
      if ("unreadMembership" in scenario && !("knownProject" in scenario)) return ["FOX-4"];
      if ("earlier" in scenario) return ["FOX-2", "FOX-1"];
      if ("twoCrews" in scenario) return ["FOX-1", "FOX-2"];
      if ("unknown" in scenario && !("duplicate" in scenario) && !("unnamed" in scenario) && !("abandoned" in scenario) && !("membershipAbsent" in scenario)) return ["FOX-2"];
      if (("missingRoster" in scenario && !("knownProject" in scenario)) || "missingStore" in scenario || "noNamedProject" in scenario) return ["FOX-2"];
      return ["FOX-1"];
    }
    function prepareScenario(scenario: typeof scenarios[number]): string | undefined {
      source.emit(agentList(rowsFor(scenario)));
      manager.emit(agentList([director, ...("duplicateMachine" in scenario ? [rawAgent("remote-writer", { name: "writer", role: "lane" }), rawAgent("remote-crew", { name: "crew-one", role: "orchestrator" })] : [])]));
      assert.equal(store.setOrchestratorName(itemId, "unnamed" in scenario || "shared" in scenario ? null : "crew-one").kind, "saved");
      assert.equal(store.setOrchestratorName(otherItemId, "twoCrews" in scenario || "shared" in scenario ? "crew-two" : null).kind, "saved");
      assert.equal(store.setOrchestratorName(thirdItemId, "shared" in scenario ? "crew-one" : null).kind, "saved");
      for (const trackedId of [itemId, otherItemId, thirdItemId]) {
        assert.equal(store.updateInputs(trackedId, store.item(trackedId)!.version, { abandoned: trackedId === itemId && "abandoned" in scenario,
          keelSource: "shared" in scenario ? sharedPlan : null }).kind, "updated");
      }
      let unreadId: string | undefined;
      if ("unreadMembership" in scenario) {
        const unreadProject = store.register({ projectRef: { connectionId: "tracker", externalId: scenario.name }, words: "Other project", tier: "now", doneCheck: { kind: "merged-prs" } });
        assert.ok(unreadProject.kind === "registered"); unreadId = unreadProject.itemId;
      }
      if ("membershipAbsent" in scenario) {
        const begun = store.beginRefresh({ connectionId: "tracker", externalId: "project" }, { role: "membership" }, at);
        assert.ok(begun.kind === "begun");
        assert.equal(store.commitRefresh(begun.ticket, { readAt: at, sourceChangedAt: null, outcome: "absent" }).kind, "accepted");
      }
      if ("missingRoster" in scenario) source.close("test feed lost");
      if ("staleLaneList" in scenario) source.open(2);
      if ("thirdAway" in scenario) away.close("test feed lost");
      return unreadId;
    }
    async function verifyScenario(scenario: typeof scenarios[number]) {
      const unreadId = prepareScenario(scenario);
      const tickets = ticketsFor(scenario);
      const entry: CheckedDesignDecision = { entry: { id: scenario.name, tickets, words: "Words", covers: "work", proof: "test", node: source.nodeId,
        writtenBy: "gone" in scenario || ("unknown" in scenario && !("duplicate" in scenario)) ? "missing" : "writer", receipt: { kind: "none", reason: "test", conversation: "test" }, writtenAt: "date", saidAt: "date" }, check: { result: "found" } };
      let current = entry, active = true, crews: readonly string[] = scenario.crews;
      let unread = "unread" in scenario, recipientFails = false, newOccurrence = false;
      const sent: { sessionId: string; text: string; receipts: NoticeReceipts }[] = [], errors: unknown[] = [];
      let recipientCalls = 0;
      const make = () => designDecisionNotices({ statePath: join(folder, scenario.name), decisions: () => ({ kind: "read", decisions: active ? [current] : [] }),
        recipients: subject => {
          recipientCalls++; if (recipientFails) throw new Error("Recipients unreadable");
          const targets = crewNoticeTargets(feed, subject, () => designation, () => { if (unread) throw new Error("Crew list unreadable"); return crews; }, "missingStore" in scenario ? undefined : store, error => errors.push(error), readers);
          return newOccurrence && targets.crew !== undefined ? { ...targets, crew: { ...targets.crew, occurrenceId: "reconnected" } } : targets;
        },
        reports: { submitNotice: (target, text, receipts) => { assert.ok(receipts); sent.push({ sessionId: target.sessionId, text, receipts }); } }, diagnostics: error => errors.push(error) });
      let notices = make();
      const poll = () => notices(() => ({ reader } as never), new AbortController().signal);
      await poll();
      assert.deepEqual(sent.map(notice => notice.sessionId), scenario.expected, scenario.name);
      assert.equal(sent.some(notice => notice.text.includes("No crew could be determined")), "unknown" in scenario, scenario.name);
      if (scenario.name === "directed") {
        active = false; assert.equal(sent[0]!.receipts.wanted?.(), false); active = true;
      }
      if (scenario.name === "foreign") {
        assert.equal(sent[0]!.receipts.wanted?.(), true);
        unread = true; assert.equal(sent[0]!.receipts.wanted?.(), "wait"); unread = false;
        recipientFails = true; assert.equal(sent[0]!.receipts.wanted?.(), "wait"); recipientFails = false;
        newOccurrence = true; assert.equal(sent[0]!.receipts.wanted?.(), true); newOccurrence = false;
        source.emit(agentList([rawAgent("replacement", { name: "crew-one", role: "orchestrator" }), lane]));
        assert.equal(sent[0]!.receipts.wanted?.(), false);
        sent[0]!.receipts.settled("not-written");
        source.emit(agentList([crew, lane]));
        await poll();
        assert.equal(sent.length, 2);
        assert.equal(sent[1]!.receipts.wanted?.(), true);
        sent[1]!.receipts.written();
        notices = make(); await poll(); assert.equal(sent.length, 2);
      } else {
        for (const notice of sent) notice.receipts.written();
      }
      if (scenario.name === "directed") {
        const before = recipientCalls; notices = make(); await poll();
        assert.equal(recipientCalls, before, "saved crew and director receipts skip recipients after restart");
      }
      if ("laterDirector" in scenario) {
        notices = make(); crews = ["crew-one"]; await poll();
        assert.deepEqual(sent.map(notice => notice.sessionId), ["session-crew", "session-director"]);
      }
      if ("missingRoster" in scenario) {
        const database = new DatabaseSync(join(folder, scenario.name) + DESIGN_DECISION_NOTICES_SUFFIX);
        try { assert.equal(database.prepare("SELECT count(*) AS total FROM notices").get()?.total, scenario.expected.length); } finally { database.close(); }
        source.open(2); source.emit(agentList([crew, lane]));
        await poll();
        assert.deepEqual(sent.map(notice => notice.sessionId), [...scenario.expected, "session-crew"]);
      }
      if ("returnCrew" in scenario) {
        source.emit(agentList([crew])); await poll();
        assert.deepEqual(sent.map(notice => notice.sessionId), ["session-director", "session-crew"]);
      }
      if (unread) {
        assert.ok(errors.length > 0);
        unread = false;
        await poll();
        assert.deepEqual(sent.map(notice => notice.sessionId), ["session-crew", "session-director"]);
      }
      await poll();
      assert.equal(sent.length, scenario.expected.length + ("unread" in scenario || "missingRoster" in scenario || "returnCrew" in scenario || "laterDirector" in scenario || scenario.name === "foreign" ? 1 : 0), scenario.name);
      if ("offline" in scenario && scenario.crews.length === 0) {
        assert.equal(errors.filter(error => /not sent.*foreign/u.test(String(error))).length, 1);
        current = { ...entry, entry: { ...entry.entry, tickets: ["FOX-1", "FOX-2"] } };
        await poll(); await poll();
        assert.equal(errors.filter(error => /not sent.*foreign/u.test(String(error))).length, 2);
      }
      if (unreadId !== undefined) assert.equal(store.updateInputs(unreadId, store.item(unreadId)!.version, { abandoned: true }).kind, "updated");
      if ("thirdAway" in scenario) { away.open(++awayGeneration); away.emit(agentList([])); }
      if ("staleLaneList" in scenario) source.open(3);
    }
    for (const scenario of scenarios) await verifyScenario(scenario);
  } finally { feed.close(); store.close(); }
});
