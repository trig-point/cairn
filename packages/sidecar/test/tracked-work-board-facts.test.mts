import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { pullRequestReview, REVIEWS_SUBJECT, type ApproachCheck, type ExternalRef, type WorkflowCategory } from "@cairn/contract/tracked-work";
import { reviewRoundText } from "@cairn/contract/tracked-work-page";
import { loadBoardFacts, type BoardSources } from "../src/tracked-work-board-facts.ts";
import { boardStep, isStopGone, type BoardInput } from "../src/tracked-work-board-step.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { fleetReader, orchestratorIdle } from "../src/tracked-work-owners.ts";
import { DirectorSweep } from "../src/tracked-work-director-sweep.ts";
import { ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { agent } from "./tracked-work-fleet-fixture.mts";
import { directorInboxDisposition } from "../src/director-inbox.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { NOTICE_SENDER } from "../src/router/report-prompts.ts";
import { postHostNotice } from "../src/agent-message.ts";
import { withRequirementReads, type DescriptionReads } from "../src/tracked-work-ticket-requirements.ts";
import { KEEL_SOURCE } from "./support/tracked-work-keel-sample.mts";
import { agentList, createQuestionHarness, rawAgent, readPromptFixture, withFakeClock } from "./feed-question-harness.mts";
import { at, fleetOf, host, issue, laneOn, LINEAR, MINUTE, nameOf, OTHER, PROJECT, pull, SETTINGS, START, unstamped } from "./support/tracked-work-board-host.mts";

void test("the director sweep combines findings and remembers them across checks", async (context) => {
  const run = host(context, { "TEST-1": "started", "TEST-2": "unstarted" }, ["TEST-1", "TEST-2"]);
  const item = run.store.listItems()[0]!;
  assert.equal(run.store.setOrchestratorName(item.itemId, "lead").kind, "saved");
  const other = run.store.register({ projectRef: OTHER, words: "Other project", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(other.kind, "registered");
  assert.equal(run.store.setOrchestratorName(other.itemId, "other").kind, "saved");
  run.poll(OTHER, { "TEST-3": "unstarted" }, ["TEST-3"]);
  run.commit(OTHER, { role: "project" }, { snapshot: { name: "Other project", url: `${LINEAR}/project/other`, keelSource: KEEL_SOURCE } });
  const leader = agent({ id: "lead", role: "orchestrator", node: "box" });
  assert.equal(orchestratorIdle({ ...leader.message, state: "waiting" }, "idle"), true);
  assert.equal(orchestratorIdle({ ...leader.message, state: "waiting" }, "working"), false);
  for (const message of [{ ...leader.message, state: "running" as const }, { ...leader.message, state: "unknown" as const }, { ...leader.message, state: "waiting" as const, background: true },
    { ...leader.message, state: "waiting" as const, activeRun: { label: "checks", startedAt: at(START) } }]) assert.equal(orchestratorIdle(message, "idle"), false);
  const lane = laneOn("box", "TEST-1");
  const waits = new ReadyWaits({ store: run.store, fleet: () => run.fleet!, hasTeam: () => true, now: () => run.now });
  const sent: string[] = [], diagnostics: unknown[] = [];
  let idle = false, unread: string[] = [], refuse = false, directorPresent = true, questionsAvailable = true;
  let crews = ["lead"];
  const director = { kind: "cairn", node: "box", value: "director" } as const;
  assert.equal(run.store.saveDirectorSweep("old-director", { findings: [{ key: "old", seenAt: START, toldAt: null }], pending: null }).kind, "saved");
  const options: ConstructorParameters<typeof DirectorSweep>[0] = { store: run.store, waits, now: () => run.now, policy: () => ({ derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null }),
    hasTeam: () => true, board: { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => questionsAvailable ? [] : undefined },
    director: () => directorPresent ? director : null, crews: () => crews, orchestrators: () => () => idle ? { kind: "idle", unread } : { kind: "active" },
    diagnostics: (message) => diagnostics.push(message), write: (_director, _id, text) => { if (refuse) return "busy"; sent.push(text); return "stored"; } };
  let sweep = new DirectorSweep(options);
  const check = async (working: boolean, disconnected = false) => {
    run.see(fleetOf(working ? [leader, lane] : [leader], disconnected ? { remote: "offline" } : {}));
    run.poll();
    for (const ticket of ["TEST-1", "TEST-2", "TEST-3"]) run.links(ticket);
    for (const project of run.store.listItems()) waits.evaluate(project, null);
    await sweep.run(new AbortController().signal);
  };
  const checks = [
    { name: "startup grace", run: async () => await check(false), count: 0 },
    { name: "no director", run: async () => { run.now += 6 * MINUTE; directorPresent = false; await check(false); }, count: 0 },
    { name: "no crews", run: async () => { directorPresent = true; crews = []; await check(false); }, count: 0 },
    { name: "restore crews", run: () => { crews = ["lead"]; return Promise.resolve(); }, count: 0 },
    { name: "healthy", run: async () => await check(true), count: 0 },
    { name: "unconfirmed lane", run: async () => await check(false), count: 0 },
    { name: "ticket becomes stalled", run: async () => { run.now += 60 * MINUTE; await check(false); assert.match(sent.at(-1)!, /TEST-1: started, no lane or open PR/u); }, count: 1 },
    { name: "same next hour", run: async () => { run.now += 60 * MINUTE; await check(false); }, count: 1 },
    { name: "restart", run: async () => { sweep = new DirectorSweep(options); run.now += 6 * MINUTE; await check(false); }, count: 1 },
    { name: "same after a day", run: async () => { run.now += 24 * 60 * MINUTE; await check(false); }, count: 2 },
    { name: "new crew", run: async () => { idle = true; unread = ["new"]; await check(false); assert.doesNotMatch(sent.at(-1)!, /board: idle/u); }, count: 3 },
    { name: "gone", run: async () => { idle = false; await check(true); }, count: 3 },
    { name: "back", run: async () => await check(false), count: 3 },
    { name: "not connected", run: async () => { idle = true; unread = ["offline"]; run.now += 24 * 60 * MINUTE; await check(false, true); assert.doesNotMatch(sent.at(-1)!, /board: idle/u); assert.match(sent.at(-1)!, /projects not known/u); }, count: 4 },
    { name: "write fails", run: async () => { unread = ["mail"]; refuse = true; run.now += 24 * 60 * MINUTE; await check(false); }, count: 4 },
    { name: "retry", run: async () => { run.now += 60 * MINUTE; refuse = false; await check(false); }, count: 5 },
    { name: "questions unavailable", run: async () => { questionsAvailable = false; unread = ["mail", "new"]; run.now += 24 * 60 * MINUTE; await check(false); assert.doesNotMatch(sent.at(-1)!, /board: idle/u); }, count: 6 },
  ];
  for (const checkCase of checks) { await checkCase.run(); assert.equal(sent.length, checkCase.count, `${checkCase.name}: ${JSON.stringify(sent)}`); }
  assert.deepEqual(run.store.directorSweep("old-director").findings, []);
  assert.match(sent[0]!, /board: idle, .*ready/u);
  assert.doesNotMatch(sent[2]!, /board: idle/u, "a newly idle crew does not repeat a recent project");
  assert.match(sent.at(-1)!, /lead: idle, 2 unread/u);
  assert.doesNotMatch(sent.at(-1)!, /0 projects ready/u, "unknown projects are not counted as zero");
  assert.ok(sent.every((text) => !text.includes("Other project")));
  assert.ok(diagnostics.some((message) => String(message).includes("inbox write failed")));
  questionsAvailable = true;
  run.now += 24 * 60 * MINUTE;
  unread = ["plan"];
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  waits.evaluate(run.store.item(item.itemId)!, null);
  run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE });
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 7);
  assert.doesNotMatch(sent.at(-1)!, /board: idle/u, "a failed plan cannot report idle work");
  idle = false;
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 8, "findings due after a day are reported after recovery");
  idle = true;
  unread = ["project"];
  run.now += 24 * 60 * MINUTE;
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  waits.evaluate(run.store.item(item.itemId)!, null);
  run.fail(PROJECT, { role: "project" });
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 9);
  assert.doesNotMatch(sent.at(-1)!, /board: idle/u, "a failed project read cannot report idle work");
  idle = false;
  run.poll();
  run.links("TEST-1", 7);
  run.status(7, "closed");
  run.links("TEST-2");
  run.now += 11 * MINUTE;
  run.poll();
  run.links("TEST-1", 7);
  run.links("TEST-2");
  waits.evaluate(run.store.item(item.itemId)!, null);
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 9, "an old closed pull request cannot prove there is no open work");
  run.see(fleetOf([leader, lane]));
  const unknownLane = { ...lane, message: { ...lane.message, ticket: { status: "unknown" as const } } };
  run.see(fleetOf([leader, unknownLane]));
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  waits.evaluate(run.store.item(item.itemId)!, null);
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 9, "an unreadable lane ticket cannot prove there is no lane");
  run.now += 24 * 60 * MINUTE;
  run.see(fleetOf([leader]));
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  waits.evaluate(run.store.item(item.itemId)!, null);
  run.refuseStarts();
  await sweep.run(new AbortController().signal);
  assert.equal(sent.length, 9, "an unreadable start cannot make a project idle");
  run.now += 24 * 60 * MINUTE;
  run.see(fleetOf([leader]));
  run.poll(PROJECT, { "TEST-1": "started" }, ["TEST-1"]);
  run.links("TEST-1");
  waits.evaluate(run.store.item(item.itemId)!, null);
  idle = true;
  unread = ["nothing-ready"];
  await sweep.run(new AbortController().signal);
  assert.doesNotMatch(sent.at(-1)!, /board: idle/u, "a project without ready tickets has no line");
  const empty = host(context, { "TEST-4": "started" }, ["TEST-4"]);
  const emptyItem = empty.store.listItems()[0]!;
  assert.equal(empty.store.setOrchestratorName(emptyItem.itemId, "lead").kind, "saved");
  empty.see(fleetOf([leader]));
  empty.now += 6 * MINUTE;
  empty.poll();
  empty.links("TEST-4");
  const emptyWaits = new ReadyWaits({ store: empty.store, fleet: () => empty.fleet!, hasTeam: () => true, now: () => empty.now });
  emptyWaits.evaluate(empty.store.item(emptyItem.itemId)!, null);
  const emptySent: string[] = [];
  const emptySweep = new DirectorSweep({ ...options, store: empty.store, waits: emptyWaits, now: () => empty.now,
    board: { fleet: () => empty.fleet!, sessions: empty.sessions, starts: empty.pool, questions: () => [] },
    write: (_director, _id, text) => { emptySent.push(text); return "stored"; } });
  empty.now += 6 * MINUTE;
  await emptySweep.run(new AbortController().signal);
  assert.equal(emptySent.length, 1);
  assert.doesNotMatch(emptySent[0]!, /board: idle/u, "a project with no ready tickets has no line");
  unread = ["nothing-ready", "another-message"];
  await emptySweep.run(new AbortController().signal);
  assert.equal(emptySent.length, 2, "new unread entries are reported before the daily repeat");
});

void test("the director sweep keeps readings and recipients current", async (context) => {
  const create = (inner: TestContext) => {
    const run = host(inner, { "TEST-1": "unstarted" }, ["TEST-1"]);
    const item = run.store.listItems()[0]!;
    assert.equal(run.store.setOrchestratorName(item.itemId, "lead").kind, "saved");
    const leader = agent({ id: "lead", role: "orchestrator", node: "box" });
    run.see(fleetOf([leader]));
    const waits = new ReadyWaits({ store: run.store, fleet: () => run.fleet!, hasTeam: () => true, now: () => run.now });
    const director: { kind: "cairn"; node: string; value: string } = { kind: "cairn", node: "box", value: "director" };
    let recipient: typeof director = director;
    const sent: { recipient: typeof director; text: string }[] = [];
    const diagnostics: unknown[] = [];
    const sweep = new DirectorSweep({ store: run.store, waits, now: () => run.now,
      policy: (connection) => connection === "linear" ? { derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null } : undefined,
      hasTeam: () => true, board: { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => [] },
      director: () => recipient, crews: () => ["lead"], orchestrators: () => () => ({ kind: "idle", unread: ["message"] }),
      diagnostics: (message) => diagnostics.push(message), write: (target, _id, text) => { sent.push({ recipient: target as typeof director, text }); return "stored"; } });
    run.now += 6 * MINUTE;
    run.poll();
    run.links("TEST-1");
    waits.evaluate(run.store.item(item.itemId)!, null);
    return { run, item, waits, sweep, sent, diagnostics, setDirector: (target: typeof director) => { recipient = target; } };
  };
  await context.test("a membership read during a yield does not poison shared waits", async (inner) => {
    const { run, item, waits, sweep, diagnostics } = create(inner);
    assert.equal(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
    run.poll(PROJECT, {}, ["TEST-1"]);
    run.blocker = "TEST-99";
    run.poll(OTHER, { "TEST-1": "unstarted" }, []);
    assert.deepEqual(waits.answer(run.store.item(item.itemId)!, null).waits, []);
    const pending = sweep.run(new AbortController().signal);
    await nextTurn(); await nextTurn();
    run.blockerCategory = "completed";
    run.poll(OTHER, { "TEST-1": "unstarted" }, []);
    await pending;
    assert.equal(waits.answer(run.store.item(item.itemId)!, null).waits.length, 1);
    assert.deepEqual(diagnostics, []);
  });
  await context.test("a project registered during a yield does not stop the sweep", async (inner) => {
    const { run, sweep, diagnostics, sent } = create(inner);
    const pending = sweep.run(new AbortController().signal);
    await nextTurn();
    assert.equal(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
    await pending;
    assert.deepEqual(diagnostics, []);
    assert.equal(sent.length, 1);
  });
  await context.test("hidden ready projects are reported when their reads return", async (inner) => {
    const { run, item, waits, sweep, sent } = create(inner);
    const other = run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } });
    assert.equal(other.kind, "registered");
    assert.equal(run.store.setOrchestratorName(other.itemId, "lead").kind, "saved");
    run.poll(OTHER, {}, []);
    waits.evaluate(run.store.item(other.itemId)!, null);
    run.fail(OTHER, { role: "project" });
    await sweep.run(new AbortController().signal);
    assert.match(sent.at(-1)!.text, /projects not known/u);
    run.poll(OTHER, {}, []);
    waits.evaluate(run.store.item(item.itemId)!, null);
    waits.evaluate(run.store.item(other.itemId)!, null);
    await sweep.run(new AbortController().signal);
    assert.match(sent.at(-1)!.text, /lead: idle, 1 unread, 1 projects ready/u);
  });
  await context.test("a removed connection does not hide known project counts", async (inner) => {
    const { run, sweep, sent } = create(inner);
    const projectRef = { connectionId: "removed", externalId: "retired" };
    assert.equal(run.store.register({ projectRef, words: "retired", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
    await sweep.run(new AbortController().signal);
    assert.match(sent.at(-1)!.text, /lead: idle, 1 unread, 1 projects ready/u);
  });
  await context.test("a changed director gets no old summary", async (inner) => {
    const { sweep, sent, setDirector } = create(inner);
    const pending = sweep.run(new AbortController().signal);
    await nextTurn();
    setDirector({ kind: "cairn", node: "box", value: "replacement" });
    await pending;
    assert.deepEqual(sent, []);
  });
  await context.test("a start being sent covers a ready ticket", async (inner) => {
    const { run, sweep, sent } = create(inner);
    run.start("box", "TEST-1");
    await sweep.run(new AbortController().signal);
    assert.ok(sent.every(({ text }) => !text.includes("board: idle")));
    assert.ok(sent.every(({ text }) => !text.includes("1 projects ready")));
  });
});

void test("new findings come before repeats in the director summary", async (context) => {
  const run = host(context);
  const item = run.store.listItems()[0]!;
  assert.equal(run.store.setOrchestratorName(item.itemId, "outside").kind, "saved");
  const crews = Array.from({ length: 11 }, (_, index) => `lead-${index}`);
  run.see(fleetOf(crews.map((name) => agent({ id: name, role: "orchestrator", node: "box" }))));
  const waits = new ReadyWaits({ store: run.store, fleet: () => run.fleet!, hasTeam: () => true, now: () => run.now });
  const sent: string[] = [];
  const sweep = new DirectorSweep({ store: run.store, waits, now: () => run.now,
    policy: () => ({ derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null }),
    hasTeam: () => true, board: { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => [] },
    director: () => ({ kind: "cairn", node: "box", value: "director" }), crews: () => crews,
    orchestrators: () => () => ({ kind: "idle", unread: ["message"] }), diagnostics: (message) => assert.fail(String(message)),
    write: (_director, _id, text) => { sent.push(text); return "stored"; } });
  run.now += 6 * MINUTE;
  await sweep.run(new AbortController().signal);
  assert.match(sent[0]!, /1 more$/u);
  run.now += 24 * 60 * MINUTE;
  await sweep.run(new AbortController().signal);
  assert.match(sent[1]!, /^lead-10: idle/u);
});

void test("the director sweep judges closed pull requests and lanes without tickets", async (context) => {
  const cases = [
    { name: "closed before the project pass", pullState: "closed", recent: false, lane: "none", project: false, ticket: false },
    { name: "closed at the project pass", pullState: "closed", recent: true, sameTime: true, lane: "none", project: false, ticket: false },
    { name: "closed after the project pass", pullState: "closed", recent: true, lane: "none", project: true, ticket: false },
    { name: "merged before the project pass", pullState: "merged", recent: false, lane: "none", project: true, ticket: true },
    { name: "last lane has an unknown ticket", pullState: "none", recent: false, lane: "last", project: false, ticket: false },
    { name: "another lane has an unknown ticket", pullState: "none", recent: false, lane: "other", project: true, ticket: true },
  ] as const;
  for (const checkCase of cases) await context.test(checkCase.name, async (inner) => {
    const run = host(inner, { "TEST-1": "started", "TEST-2": "unstarted" }, ["TEST-1", "TEST-2"]);
    const item = run.store.listItems()[0]!;
    assert.equal(run.store.setOrchestratorName(item.itemId, "lead").kind, "saved");
    const leader = agent({ id: "lead", role: "orchestrator", node: "box" });
    const baseLane = laneOn("box", "TEST-1", "running", "lane");
    const lane = { ...baseLane, message: { ...baseLane.message, role: "lane" as const } };
    const unknown = { ...lane, message: { ...lane.message, ticket: { status: "unknown" as const } } };
    if (checkCase.lane === "last") run.see(fleetOf([leader, lane]));
    if (checkCase.pullState !== "none" && !checkCase.recent) run.status(7, checkCase.pullState, at(START - MINUTE));
    const waits = new ReadyWaits({ store: run.store, fleet: () => run.fleet!, hasTeam: () => true, now: () => run.now });
    const sent: string[] = [];
    const sweep = new DirectorSweep({ store: run.store, waits, now: () => run.now,
      policy: () => ({ derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null }),
      hasTeam: () => true, board: { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => [] },
      director: () => ({ kind: "cairn", node: "box", value: "director" }), crews: () => ["lead"],
      orchestrators: () => () => ({ kind: "active" }), diagnostics: (message) => assert.fail(String(message)),
      write: (_director, _id, text) => { sent.push(text); return "stored"; } });
    run.now += (checkCase.pullState === "merged" ? 66 : 6) * MINUTE;
    run.see(fleetOf(checkCase.lane === "none" ? [leader] : [leader, unknown]));
    run.poll();
    run.links("TEST-1", ...(checkCase.pullState === "none" ? [] : [7]));
    run.links("TEST-2");
    if (checkCase.pullState !== "none" && checkCase.recent) {
      if (!("sameTime" in checkCase)) run.now += 1;
      run.status(7, checkCase.pullState);
    }
    waits.evaluate(run.store.item(item.itemId)!, null);
    await sweep.run(new AbortController().signal);
    assert.equal(sent.some((text) => text.includes("board: idle")), checkCase.project, checkCase.name);
    assert.equal(sent.some((text) => text.includes("TEST-1: started, no lane or open PR")), checkCase.ticket, checkCase.name);
  });
});

void test("the director sweep writes an entry to the real inbox", async (context) => {
  const run = host(context, { "TEST-1": "started", "TEST-2": "unstarted" }, ["TEST-1", "TEST-2"]);
  assert.equal(run.store.setOrchestratorName(run.store.listItems()[0]!.itemId, "lead-0").kind, "saved");
  const folder = mkdtempSync(join(tmpdir(), "director-sweep-"));
  const director = { kind: "cairn", node: "box", value: "director" } as const;
  const designation = { ref: director, label: null, updatedAt: at(START) };
  const identities = new SenderIdentityStore({ path: join(folder, "roles.sqlite"), readDesignatedDirector: () => designation });
  const inboxPath = join(folder, "inbox.sqlite");
  const inbox = directorInboxDisposition({ path: inboxPath, hosted: true, feed: { getRoster: () => [] }, identities,
    asks: { readDirectorDesignation: () => designation, postInboxAsk: () => undefined }, crewFor: () => undefined,
    onError: (error) => assert.fail(String(error)), now: () => new Date(run.now) });
  context.after(() => { inbox.close(); identities.close(); rmSync(folder, { recursive: true, force: true }); });
  let wakeChanges = 0;
  inbox.onChange(() => { wakeChanges += 1; });
  const crews = Array.from({ length: 12 }, (_, index) => `lead-${index}`);
  const leaders = crews.map((name) => agent({ id: name, role: "orchestrator", node: "box" }));
  run.see(fleetOf(leaders));
  const lock = run.openRows();
  const diagnostics: unknown[] = [];
  let lockAfterWrite = true;
  let rosterReads = 0;
  const waits = new ReadyWaits({ store: run.store, fleet: () => run.fleet!, hasTeam: () => true, now: () => run.now });
  const sweep = new DirectorSweep({ store: run.store, waits, now: () => run.now, policy: () => ({ derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null }),
    hasTeam: () => true, board: { fleet: () => run.fleet!, sessions: run.sessions, starts: run.pool, questions: () => [] },
    director: () => director, crews: () => crews, orchestrators: roster => {
      assert.equal(roster, run.fleet!.roster);
      rosterReads += 1;
      return () => ({ kind: "idle", unread: [run.now >= START + 2 * 60 * MINUTE ? "new-mail" : "message"] });
    },
    diagnostics: (message) => diagnostics.push(message), write: (recipient, id, text) => {
      const result = postHostNotice(inbox, { kind: "director", ref: recipient }, { kind: "cairn", node: "box", value: NOTICE_SENDER }, id, text);
      if (lockAfterWrite) { lock.exec("BEGIN IMMEDIATE"); lockAfterWrite = false; }
      return result.kind === "entry" ? "stored" : JSON.stringify(result);
    } });
  run.now += 6 * MINUTE;
  run.poll();
  run.links("TEST-1");
  run.links("TEST-2");
  waits.evaluate(run.store.listItems()[0]!, null);
  await sweep.run(new AbortController().signal);
  assert.equal(rosterReads, 1);
  lock.exec("ROLLBACK");
  assert.ok(diagnostics.some((message) => String(message).includes("state store is busy")));
  const entries = inbox.openEntries(director);
  assert.equal(entries.length, 1);
  assert.equal(wakeChanges, 1, "the director wake sees the new entry");
  const body = entries[0]!.body;
  assert.equal(body.kind, "message");
  assert.match(body.text, /board: idle, 1 ready, oldest 0 min/u);
  assert.equal(body.text.split("\n").length, 11);
  assert.match(body.text, /\n4 more$/u);
  run.now += 60 * MINUTE;
  await sweep.run(new AbortController().signal);
  assert.equal(inbox.openEntries(director).length, 1, "retry reuses the stored text and ID");
  await sweep.run(new AbortController().signal);
  assert.equal(inbox.openEntries(director).length, 2, "findings beyond the first ten remain untold");
  run.now += 60 * MINUTE;
  const cancel = new AbortController();
  const yielded = sweep.run(cancel.signal);
  cancel.abort();
  await yielded;
  assert.equal(inbox.openEntries(director).length, 2, "a stopped pass cannot write after yielding");
});

void test("each ticket of the plan or the project gives one input, and a finished one is listed while something is left on it", (context) => {
  const run = host(context, { "CAI-1": "unstarted", "CAI-2": "started", "CAI-3": "completed", "CAI-4": "completed", "CAI-5": "completed", "CAI-6": "completed", "CAI-7": "completed", "CAI-8": "canceled", "CAI-9": "canceled" }, ["CAI-1", "CAI-3", "CAI-9", "CAI-10"]);
  run.outside("CAI-10", "completed");
  for (const [key, number, state] of [["CAI-3", 3, "merged"], ["CAI-4", 4, "merged"], ["CAI-5", 5, "open"], ["CAI-6", 6, "merged"]] as const) run.merged(key, number, state);
  run.see(fleetOf([laneOn("box", "CAI-4", "waiting")]));
  const { inputs, incomplete, finishedNotRead, finishedNoLongerRead, finished } = run.load();
  assert.deepEqual(inputs.map(({ key }) => key).sort(), ["CAI-1", "CAI-10", "CAI-2", "CAI-3", "CAI-4", "CAI-5", "CAI-9"]);
  assert.deepEqual([incomplete, finishedNotRead, finishedNoLongerRead], [null, ["CAI-7"], ["CAI-8"]]);
  assert.deepEqual([...finished], [["CAI-6", "nothing-left"], ["CAI-7", "not-read"], ["CAI-8", "no-longer-read"]].map(([key, left]) => [`["linear","id-${key}"]`, left]));
  assert.deepEqual(["CAI-9", "CAI-10"].map((key) => run.facts(key).delivery), [{ doubt: "no-longer-read" }, { doubt: "no-longer-read" }]);
  assert.deepEqual(["CAI-4", "CAI-5"].map((key) => nameOf(run.facts(key))), ["clean-up", "open-after-finish"]);
  run.now += 121 * MINUTE;
  assert.deepEqual(run.load().incomplete, "tickets-not-read");
  assert.deepEqual([run.load().finishedNotRead, run.load().finishedNoLongerRead], [["CAI-3", "CAI-5", "CAI-6", "CAI-7"], ["CAI-8", "CAI-9"]], "a project whose tickets were not read, and so no plan");
  run.poll();
  assert.deepEqual(run.facts("CAI-4").delivery, { doubt: "too-old" });
  assert.deepEqual(run.load().finishedNotRead, ["CAI-5", "CAI-6", "CAI-7"]);
});

void test("a finished lane with a ready signal over a draft keeps the board's unknown-state stop", async context => {
  const run = host(context, { "CAI-1": "completed" });
  run.merged("CAI-1", 1, "merged");
  await withFakeClock(async clock => {
    const feed = createQuestionHarness({ nodeId: "box" });
    try {
      feed.source.open(1);
      feed.source.inventorySession("board-fixture");
      feed.reader.screens.set("pane-lane", readPromptFixture("claude-2.1.358-windows-named-draft-ansi.txt"));
      feed.source.emit(agentList([rawAgent("lane", {
        agent_status: "idle", interactive_ready: true, role: "lane", lane_ticket: "CAI-1",
      })]));
      await clock.flush();
      assert.equal(feed.consumer.getRoster()[0]?.message.state, "waiting");
      const readBoardFleet = fleetReader(feed.consumer, {
        hostNodeId: "box", hostHasUplink: true, hostHasConnector: true, protocolOf: () => undefined,
      }, () => undefined, { screenOnly: true });
      run.see(readBoardFleet());
      assert.equal(nameOf(run.facts()), "lane-state-unknown");
    } finally {
      feed.close();
    }
  });
});

void test("an unrecognized orchestrator screen cannot cause an idle notice", async context => {
  const run = host(context, { "TEST-1": "unstarted" }, ["TEST-1"]);
  const item = run.store.listItems()[0]!;
  assert.equal(run.store.setOrchestratorName(item.itemId, "lead").kind, "saved");
  await withFakeClock(async clock => {
    const feed = createQuestionHarness({ nodeId: "box" });
    try {
      feed.source.open(1);
      feed.source.inventorySession("board-fixture");
      feed.reader.screens.set("pane-lead", readPromptFixture("claude-2.1.358-windows-named-draft-ansi.txt"));
      feed.source.emit(agentList([rawAgent("lead", { name: "lead", agent_status: "idle", interactive_ready: true, role: "orchestrator" })]));
      await clock.flush();
      const sources = { hostNodeId: "box", hostHasUplink: true, hostHasConnector: true, protocolOf: () => undefined };
      const readDefault = fleetReader(feed.consumer, sources, () => undefined);
      const readBoard = fleetReader(feed.consumer, sources, () => undefined, { screenOnly: true });
      assert.equal(readDefault().roster[0]?.message.state, "waiting");
      assert.equal(readBoard().roster[0]?.message.state, "unknown");
      run.see(readBoard());
      const waits = new ReadyWaits({ store: run.store, fleet: readBoard, hasTeam: () => true, now: () => run.now });
      const sent: string[] = [];
      const sweep = new DirectorSweep({ store: run.store, waits, now: () => run.now,
        policy: () => ({ derive: { refreshIntervalMs: { project: 60 * MINUTE, membership: 60 * MINUTE }, reviewStates: new Map() }, staleAfterMs: null }),
        hasTeam: () => true, board: { fleet: readBoard, sessions: run.sessions, starts: run.pool, questions: () => [] },
        director: () => ({ kind: "cairn", node: "box", value: "director" }), crews: () => ["lead"],
        orchestrators: () => (entry) => orchestratorIdle(entry.message, "idle") ? { kind: "idle", unread: ["message"] } : { kind: "active" },
        diagnostics: (message) => assert.fail(String(message)), write: (_director, _id, text) => { sent.push(text); return "stored"; } });
      run.now += 6 * MINUTE;
      run.poll();
      run.links("TEST-1");
      waits.evaluate(run.store.item(item.itemId)!, null);
      await sweep.run(new AbortController().signal);
      assert.ok(sent.every((text) => !text.includes("lead: idle")));
    } finally { feed.close(); }
  });
});

void test("a machine that is off is named for a ticket only while a session of it was open there", async (context) => {
  type Pass = readonly [minute: number, ...tickets: readonly string[]];
  const lastSeen: Readonly<Record<string, readonly [expected: boolean, passes: readonly Pass[]]>> = {
    "its session was open": [true, [[0, "CAI-1"], [10, "CAI-1"]]],
    "its session had ended": [false, [[0, "CAI-1", "CAI-9"], [10, "CAI-9"]]],
    "the machine's last list was empty": [false, [[0, "CAI-1"], [10]]],
    "only another ticket's session": [false, [[0, "CAI-9"]]],
    "the session went to another ticket": [false, [[0, "same:CAI-1"], [10, "same:CAI-9"]]],
    "the session came back while the clock stepped back": [true, [[10, "same:CAI-9"], [0, "same:CAI-1"]]],
  };
  for (const [name, [expected, passes]] of Object.entries(lastSeen)) await context.test(name, (inner) => {
    const run = host(inner);
    for (const [minute, ...tickets] of passes) run.sessions.record(fleetOf(tickets.map((ticket) => laneOn("laptop", ticket.replace("same:", ""), "running", ticket.startsWith("same:") ? "same" : undefined)), {}, ["box", "laptop"]), START + minute * MINUTE);
    run.fleet = fleetOf([], { laptop: "offline" });
    const lanes = (sources?: Partial<BoardSources>) => { const { lastSeenOn, silent, doubt } = run.facts("CAI-1", sources).lanes; return { lastSeenOn, silent, doubt }; };
    assert.deepEqual(lanes(), { lastSeenOn: expected ? ["laptop machine"] : [], silent: expected ? [] : ["laptop machine"], doubt: null });
    run.reopenSessions();
    // After a host restart an empty last list is not known any more, so the lane before it still counts.
    const afterRestart = expected || name === "the machine's last list was empty";
    assert.deepEqual(lanes().lastSeenOn, afterRestart ? ["laptop machine"] : []);
    run.sessions.close();
    assert.equal(lanes().doubt, "lane-ticket-not-read");
    run.fleet = fleetOf();
    assert.equal(lanes().doubt, "lane-ticket-not-read");
  });
});

void test("an old or never read fact says so and is never handed over as none", (context) => {
  const run = host(context, { "CAI-1": "started" });
  assert.equal(run.facts().pullRequests.doubt, "pull-requests-not-read");
  run.links("CAI-1", 7);
  run.status(7);
  const read = () => { const { open: [open], doubt } = run.facts().pullRequests; return [open?.checks, open === undefined || "doubt" in open.review ? open?.review : open.review.value === "not-needed" ? open.review.value : open.review.value?.result, doubt]; };
  assert.deepEqual(read(), ["passed", { doubt: "not-read" }, null]);
  run.reviews(8);
  assert.deepEqual(read(), ["passed", { doubt: "not-read" }, null]);
  run.reviews(7);
  assert.deepEqual(read(), ["passed", "SHIP", null]);
  run.now += 16 * MINUTE;
  assert.deepEqual(read(), ["unknown", { doubt: "too-old" }, "pull-requests-too-old"]);
  assert.deepEqual(run.facts("CAI-1", { questions: undefined, fleet: undefined }).questions, { doubt: "not-read" });
  assert.equal(run.facts("CAI-1", { fleet: undefined }).lanes.doubt, "lanes-not-read");
  assert.deepEqual(run.facts("CAI-1", { questions: [{ id: "ask-1", ticket: "cai-1" }, { id: "ask-2", ticket: "CAI-2" }] }).questions, { value: ["ask-1"], readAt: null });
});

void test("a read that failed after a good one leaves no clear answer standing", async (context) => {
  const rows: Readonly<Record<string, readonly [stop: string, fail: (run: ReturnType<typeof host>) => void]>> = {
    "the pull request": ["pull-requests-not-read", (run) => run.fail(pull(7), { role: "pr-status" })],
    "the ticket's links": ["pull-requests-not-read", (run) => run.fail(issue("CAI-1"), { role: "open-links" })],
    "the reviews": ["review-not-read", (run) => run.fail(REVIEWS_SUBJECT, { role: "reviews" })],
    "the project's tickets": ["tickets-not-read", (run) => run.fail(PROJECT, { role: "membership" })],
    "the plan": ["plan-not-read", (run) => run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE })],
    "the project, whose link names the plan": ["plan-not-read", (run) => run.fail(PROJECT, { role: "project" })],
  };
  for (const [name, [stop, fail]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "started" });
    run.links("CAI-1", 7);
    run.status(7);
    run.reviews(7);
    assert.equal(nameOf(run.facts()), "clear-to-merge");
    fail(run);
    assert.equal(nameOf(run.facts()), stop);
    assert.deepEqual(run.facts().pullRequests.open.map(({ id }) => id), ["o/r#7"]);
  });
  const run = host(context, { "CAI-1": "unstarted", "CAI-3": "completed" }, ["CAI-1", "CAI-3", "CAI-8"]);
  run.merged("CAI-3", 3, "merged");
  run.blocker = "CAI-8";
  run.poll();
  run.links("CAI-1");
  run.now += MINUTE;
  run.outside("CAI-8", "completed");
  assert.deepEqual([nameOf(run.facts()), nameOf(run.facts("CAI-3")), "value" in run.facts("CAI-8").ticket], ["start-build", "nothing-to-do", true]);
  run.outside("CAI-8", "completed", true);
  const row = run.store.listObservations("links", issue("CAI-3"))[0]!;
  run.fail(issue("CAI-3"), row.scope);
  // A blocker's last confirmed answer still counts by its read time after a failed refresh, while CAI-8 itself is failed.
  assert.deepEqual([nameOf(run.facts()), nameOf(run.facts("CAI-3")), run.facts("CAI-8").ticket], ["start-build", "merge-not-read", { doubt: "failed" }]);
});

void test("whether the ticket holds the requirements of its approach check comes from the stored read", (context) => {
  const run = host(context);
  const check: ApproachCheck = { runId: "run-2", result: "approved-with-requirements", approved: 2, asked: 2, at: at(START), requirements: [{ seatId: "codex", count: 1 }] };
  Object.assign(run, { classes: ["judgment"], check });
  run.poll();
  run.links("CAI-1");
  run.reviews();
  type Answer = DescriptionReads["reads"] extends ReadonlyMap<string, infer Read> ? Read : never;
  const answerAfter = (answer: Answer) => {
    const entries = withRequirementReads(run.store.ticketRequirements("linear"), [{ issueId: "id-CAI-1", updatedAt: at(run.changed), check }], new Map([["id-CAI-1", answer]]), at(run.now));
    assert.equal(run.store.saveTicketRequirements("linear", entries).kind, "saved");
    return nameOf(run.facts());
  };
  const holding = (description: string) => answerAfter({ kind: "answered", found: true, description });
  assert.equal(nameOf(run.facts()), "requirements-not-recorded");
  assert.equal(holding("No list yet"), "copy-requirements");
  assert.equal(holding("## Approach requirements, run run-1\n- codex 1"), "copy-requirements");
  assert.equal(holding("## Approach requirements, run run-2\n- codex 1"), "start-build");
  run.now = run.changed = START + MINUTE;
  run.poll();
  assert.equal(answerAfter({ kind: "failed", reason: "unreachable" }), "requirements-not-recorded");
  assert.equal(holding("## Approach requirements, run run-2\n- codex 1"), "start-build");
  run.fail(REVIEWS_SUBJECT, { role: "reviews" });
  assert.deepEqual([nameOf(run.facts()), run.facts().requirements], ["approach-not-read", "not-recorded"]);
});

void test("a lane that lost its ticket still counts, and one that ended does not", async (context) => {
  for (const [category, free] of [["started", "clear-to-merge"], ["unstarted", "start-build"]] as const) await context.test(category, (inner) => {
    const run = host(inner, { "CAI-1": category });
    run.links("CAI-1", ...category === "started" ? [7] : []);
    run.status(7);
    run.reviews(7);
    const lane = laneOn("box", "CAI-1");
    run.see(fleetOf([lane]));
    assert.equal(nameOf(run.facts()), "nothing-to-do");
    run.see(fleetOf([unstamped(lane)]));
    assert.deepEqual([nameOf(run.facts()), run.facts().lanes.doubt], ["lanes-not-read", "lane-ticket-not-read"]);
    run.see(fleetOf());
    run.now += 2 * MINUTE;
    run.links("CAI-1", ...category === "started" ? [7] : []);
    run.status(7);
    run.reviews(7);
    assert.deepEqual([nameOf(run.facts()), run.facts().lanes.doubt], [free, null]);
  });
});

void test("another project's unread plan holds a ticket only when it named the ticket or was never read", async (context) => {
  type Run = ReturnType<typeof host>;
  const project = (run: Run, link: object = {}, ref = OTHER) => run.commit(ref, { role: "project" }, { snapshot: { name: ref.externalId, url: `${LINEAR}/cai/project/${ref.externalId}`, ...link } });
  const plan = (run: Run, ticket: string) => { project(run, { keelSource: KEEL_SOURCE }); run.commit(OTHER, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }],
    tasks: [{ task: "1.1", section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard" }] } }); };
  const failed = (run: Run) => run.fail(OTHER, { role: "keel", ...KEEL_SOURCE });
  const deleted = (run: Run) => run.commit(OTHER, { role: "project" }, { outcome: "absent" });
  const rows: Readonly<Record<string, readonly [held: boolean, change: (run: Run) => void]>> = {
    "it named the ticket and failed since": [true, (run) => { plan(run, "CAI-1"); failed(run); }],
    "it did not name the ticket and failed since": [false, (run) => { plan(run, "CAI-2"); failed(run); }],
    "it was never read": [true, (run) => project(run, { keelSource: KEEL_SOURCE })],
    "its link cannot be read": [true, (run) => project(run, { keelLinkUnreadable: true })],
    "its project was never read": [true, () => {}],
    "it named the ticket and its project was deleted": [true, (run) => { plan(run, "CAI-1"); deleted(run); }],
    "it did not name the ticket and its project was deleted": [false, (run) => { plan(run, "CAI-2"); deleted(run); }],
    "its project had no plan and was deleted": [false, (run) => { project(run); deleted(run); }],
  };
  for (const [name, [held, change]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "unstarted", "CAI-2": "unstarted" }, ["CAI-2"]);
    assert.ok(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
    change(run);
    assert.equal(nameOf(run.facts()), held ? "plan-not-read" : "pull-requests-not-read");
  });
  const run = host(context, { "CAI-1": "unstarted" }, ["CAI-9"]);
  assert.equal(run.load().incomplete, "plan-ticket-not-read");
  project(run, {}, PROJECT);
  assert.equal(run.load().incomplete, null, "a plan whose link was taken away names nothing");
  const blind = host(context, { "CAI-1": "unstarted" }, ["CAI-9"]);
  blind.sessions.close();
  assert.equal(blind.load().incomplete, "sessions-not-read", "it covers every ticket, so it goes before one that is missing");
});

void test("a moved ticket that a failed plan names by its old key is not offered to start, and a missing file holds nothing", (context) => {
  const run = host(context);
  run.renamed = { "CAI-1": "WEB-4" };
  run.poll(PROJECT, undefined, []);
  run.commit(PROJECT, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }],
    tasks: [{ task: "1.1", section: 1, title: "CAI-1", text: "CAI-1", checked: false, ticket: "CAI-1", noPr: null, dependsOn: [], complexity: "standard", waitsFor: "a release" }] } });
  run.outside("CAI-1", "unstarted");
  run.links("CAI-1");
  run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE });
  assert.equal(nameOf(run.facts("WEB-4")), "plan-not-read");
  run.commit(PROJECT, { role: "keel", ...KEEL_SOURCE }, { outcome: "failed", failure: "keel-not-found" });
  assert.equal(nameOf(run.facts("WEB-4")), "start-build");
});

void test("a ticket two projects list from reads started together is offered to start by its own project's read", (context) => {
  const run = host(context);
  assert.ok(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
  run.poll(OTHER, { "CAI-1": "started" }, []);
  run.links("CAI-1");
  assert.equal(nameOf(run.facts()), "start-build");
});

void test("an unknown name in another plan changes nothing about a ticket that is started", async (context) => {
  const rows: Readonly<Record<string, (run: ReturnType<typeof host>) => void>> = {
    "with a pull request": (run) => { run.links("CAI-1", 7); run.status(7); run.reviews(7); },
    "with a lane": (run) => { run.links("CAI-1"); run.see(fleetOf([laneOn("box", "CAI-1", "waiting")])); },
  };
  for (const [name, work] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "started", "CAI-2": "unstarted" }, ["CAI-2"]);
    work(run);
    const without = boardStep(run.facts(), SETTINGS);
    assert.ok(run.store.register({ projectRef: OTHER, words: "other", tier: "now", doneCheck: { kind: "merged-prs" } }).kind === "registered");
    run.poll(OTHER, {}, ["CAI-9"]);
    assert.deepEqual(boardStep(run.facts(), SETTINGS), without);
  });
});

void test("a ticket started under its new key is not offered to start by an older answer under its old one", (context) => {
  const run = host(context, {}, ["OLD-1"]);
  const answer = (category: "unstarted" | "started", minutes: number) => ({ failure: null, answer: { readAt: at(run.now - minutes * MINUTE),
    ticket: { issueId: "id-X", key: "NEW-1", url: `${LINEAR}/cai/issue/NEW-1`, statusName: category, category, blockedBy: [], descriptionWait: null } } });
  run.store.saveOutsideTickets("linear", new Map([["OLD-1", answer("unstarted", 5)], ["NEW-1", answer("started", 0)]]));
  assert.deepEqual(run.load().inputs.map(({ ticket }) => "value" in ticket && ticket.value.category), ["started"]);
});

void test("a ticket that two tasks name is not offered to start", (context) => {
  const run = host(context);
  run.renamed = { "CAI-1": "WEB-4" };
  run.poll(PROJECT, undefined, []);
  run.commit(PROJECT, { role: "keel", ...KEEL_SOURCE }, { snapshot: { sections: [{ section: 1, title: "Build" }], tasks: ["CAI-1", "WEB-4"].map((ticket, index) =>
    ({ task: `1.${index + 1}`, section: 1, title: ticket, text: ticket, checked: false, ticket, noPr: null, dependsOn: [], complexity: "standard" })) } });
  run.outside("CAI-1", "unstarted", false, { issueId: "id-CAI-1", key: "WEB-4" });
  run.links("CAI-1");
  assert.equal(nameOf(run.facts("WEB-4")), "plan-not-read");
});

void test("a finished ticket outside the plan stays listed while a session of it may still be open", (context) => {
  const run = host(context, { "CAI-1": "unstarted", "CAI-4": "completed" });
  run.merged("CAI-4", 4, "merged");
  run.see(fleetOf([laneOn("laptop", "CAI-4", "waiting")], {}, ["box", "laptop"]));
  assert.equal(nameOf(run.facts("CAI-4")), "clean-up");
  run.fleet = fleetOf([], { laptop: "offline" });
  assert.equal(nameOf(run.facts("CAI-4")), "lane-not-visible");
  run.fleet = fleetOf([], { laptop: "roster-stale" });
  assert.equal(nameOf(run.facts("CAI-4")), "lanes-not-read");
  run.sessions.close();
  assert.equal(run.load().incomplete, "sessions-not-read");
  run.fail(PROJECT, { role: "membership" });
  assert.equal(run.load().incomplete, "tickets-not-read");
  const alone = host(context, { "CAI-4": "completed" }, []);
  alone.merged("CAI-4", 4, "merged");
  const left = (sources?: Partial<BoardSources>) => [...alone.load(sources).finished.values()];
  assert.deepEqual([left(), left({ fleet: undefined })], [["nothing-left"], ["not-read"]]);
  alone.fail(PROJECT, { role: "membership" });
  assert.deepEqual(left(), ["not-read"], "the ticket itself was not read");
  alone.poll();
  alone.sessions.close();
  assert.deepEqual(left(), ["not-read"], "a session of it may still be open");
});

void test("a start on its way is work, one that nobody confirmed holds its ticket, and one that may be its own is not recorded", async (context) => {
  const rows: Readonly<Record<string, readonly [BoardInput["unconfirmed"], (run: ReturnType<typeof host>) => void]>> = {
    "no open start": ["none", () => {}],
    "a start of this ticket on its way": ["sending", (run) => { run.start("box", "CAI-1"); }],
    "a start of this ticket that nobody confirmed": ["held", (run) => run.loseStart("box", "CAI-1")],
    "one of each": ["held", (run) => { run.start("laptop", "CAI-1"); run.loseStart("box", "CAI-1"); }],
    "an open start of another ticket": ["none", (run) => { run.start("box", "CAI-2"); }],
    "a resume where this ticket's lane was": ["not-recorded", (run) => { run.see(fleetOf([laneOn("box", "CAI-1")])); run.start("box"); }],
    "a resume on another machine": ["none", (run) => { run.see(fleetOf([laneOn("box", "CAI-1")])); run.start("laptop"); }],
    "a resume while the sessions cannot be read": ["not-recorded", (run) => { run.sessions.close(); run.start("laptop"); }],
    "a store that refuses": ["not-recorded", (run) => run.refuseStarts()],
  };
  for (const [name, [expected, change]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner);
    change(run);
    assert.equal(run.facts().unconfirmed, expected);
  });
  const run = host(context);
  const finished = host(context, { "CAI-4": "completed", "CAI-5": "completed" }, []);
  finished.merged("CAI-4", 4, "merged");
  finished.merged("CAI-5", 5, "merged");
  finished.loseStart("box", "CAI-4");
  const { inputs, finished: left } = finished.load();
  assert.deepEqual([inputs.map(({ key, unconfirmed }) => `${key} ${unconfirmed}`), [...left.values()]], [["CAI-4 held"], ["nothing-left"]], "a start is still open");
  finished.refuseStarts();
  assert.deepEqual([...finished.load().finished.values()], ["not-read", "not-read"], "nobody knows what starts are open");
  const unnamed = { openStartsForTicket: () => ({ starts: [], ticketNotRecorded: 1 }), openStartsWithoutTicket: () => [] };
  assert.equal(run.facts("CAI-1", { starts: unnamed }).unconfirmed, "not-recorded");
});

void test("a ticket read before one of its pull requests merged is unknown until it is read again", async (context) => {
  type Run = ReturnType<typeof host>;
  const merged = (minute?: number) => (run: Run) => { run.now = START + 2 * MINUTE; run.links("CAI-1", 7); run.status(7, "merged", minute === undefined ? undefined : at(START + minute * MINUTE)); };
  const rows: Readonly<Record<string, readonly [known: boolean, category: WorkflowCategory, change: (run: Run) => void]>> = {
    "it merged after the read": [false, "started", merged(1)],
    "it merged while the project's tickets were being read": [false, "started", (run) => { run.readTakes = 2 * MINUTE; run.poll(); run.readTakes = 0; merged(1)(run); }],
    "it merged before the read": [true, "started", merged(-1)],
    "the merge has no time": [false, "started", merged()],
    "the ticket was not started yet": [false, "unstarted", merged(1)],
  };
  for (const [name, [known, category, change]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": category });
    change(run);
    const settled = category === "started" ? "started-without-work" : "start-build";
    if (known) assert.equal(nameOf(run.facts()), settled);
    else assert.deepEqual([nameOf(run.facts()), run.facts().ticket], ["tickets-not-read", { doubt: "older-than-merge" }]);
    run.now += MINUTE;
    run.poll();
    assert.equal(nameOf(run.facts()), settled);
  });
  const members: Record<string, WorkflowCategory> = { "CAI-1": "started" };
  const run = host(context, members, ["CAI-1", "CAI-8"]);
  run.outside("CAI-8", "started");
  run.links("CAI-8", 7);
  merged(1)(run);
  assert.deepEqual(run.facts("CAI-8").ticket, { doubt: "older-than-merge" }, "a ticket in no tracked project");
  members["CAI-1"] = "completed";
  run.poll();
  assert.equal(nameOf(run.facts()), "merge-not-read");
  members["CAI-1"] = "started";
  run.now += MINUTE;
  run.poll();
  assert.equal(nameOf(run.facts()), "started-without-work", "someone opened it again");
});

void test("a started ticket in a declared status clears its no-work stop after a merge", (context) => {
  const ticket = "TEST-1";
  const statusName = "Queued for rollout";
  const run = host(context, { [ticket]: "started" }, [ticket]);
  const membership = run.store.readObservation(PROJECT, { role: "membership" });
  assert.ok("confirmed" in membership && membership.confirmed?.outcome === "read");
  const [member] = membership.confirmed.snapshot.members;
  assert.ok(member?.presence === "present");
  const { completion, retainedHistory, ...source } = member;
  assert.deepEqual([completion, retainedHistory], [null, undefined]);
  run.commit(PROJECT, { role: "membership" }, { snapshot: { members: [{ ...source, workflowStateName: statusName }] } });
  run.commit(PROJECT, { role: "workflow", repository: KEEL_SOURCE.repository }, { snapshot: { version: 1, postMerge: { onMerge: statusName } } });
  run.links(ticket);
  const before = boardStep(run.facts(ticket), SETTINGS);
  assert.equal(before.kind, "stop");
  assert.equal(before.type, "started-without-work");

  run.links(ticket, 7);
  run.status(7, "merged", at(START - MINUTE));
  assert.equal(nameOf(run.facts(ticket)), "nothing-to-do");
  assert.equal(isStopGone(before.cause, run.facts(ticket), SETTINGS), true);
  assert.equal(nameOf(run.facts(ticket, { fleet: fleetOf([laneOn("box", ticket, "waiting")]) })), "nothing-to-do", "idle lane after merge");

  run.commit(PROJECT, { role: "workflow", repository: KEEL_SOURCE.repository }, { snapshot: { version: 1, postMerge: { onMerge: "Shipped" } } });
  assert.equal(nameOf(run.facts(ticket)), "started-without-work");
  assert.equal(isStopGone(before.cause, run.facts(ticket), SETTINGS), false);
});

void test("the board leaves a merged waiting ticket's idle lane in place", (context) => {
  const ticket = "TEST-1";
  const run = host(context, { [ticket]: "completed" }, []);
  run.merged(ticket, 7, "merged");
  run.see(fleetOf([laneOn("box", ticket, "waiting")]));
  const scope = { role: "workflow", repository: KEEL_SOURCE.repository } as const;
  run.commit(PROJECT, scope, { snapshot: { version: 1, postMerge: { onMerge: "completed", onDeploy: "Shipped" } } });
  assert.equal(nameOf(run.facts(ticket)), "nothing-to-do");
  run.see(fleetOf());
  assert.equal(run.load().finished.size, 0);
  run.see(fleetOf([laneOn("box", ticket, "waiting")]));
  run.commit(PROJECT, scope, { snapshot: { version: 1, postMerge: { onMerge: "completed" } } });
  assert.equal(nameOf(run.facts(ticket)), "clean-up");
  run.commit(PROJECT, scope, { snapshot: { version: 1, postMerge: { onMerge: "completed", onDeploy: "Shipped" } } });
  const unmerged = "TEST-2";
  run.now += MINUTE;
  run.poll(PROJECT, { [unmerged]: "completed" }, []);
  const current = run.store.readObservation(PROJECT, { role: "membership" });
  assert.ok("confirmed" in current && current.confirmed?.outcome === "read");
  const [member] = current.confirmed.snapshot.members;
  assert.ok(member?.presence === "present" && member.completion !== null);
  run.commit(member.issueRef, { role: "links", completion: member.completion }, { snapshot: { links: [] } });
  run.see(fleetOf([laneOn("box", unmerged, "waiting")]));
  assert.equal(nameOf(run.facts(unmerged)), "finished-without-merge");
});

void test("a read from before a lane's last work on the ticket is unknown until the next one", async (context) => {
  type Run = ReturnType<typeof host>;
  const reads = { links: (run: Run) => run.links("CAI-1", 7), status: (run: Run) => run.status(7), reviews: (run: Run) => run.reviews(7) };
  const doubts = { links: ["pull-requests-not-read", "links-older-than-work"], status: ["pull-requests-not-read", "pull-request-older-than-work"], reviews: ["review-too-old", "older-than-work"], none: ["clear-to-merge", null] } as const;
  const idle = (changedAt: string | undefined) => fleetOf([laneOn("box", "CAI-1", "waiting", "one", changedAt)]);
  const doubtOf = (run: Run) => { const { doubt, open: [open] } = run.facts().pullRequests; return doubt ?? (open !== undefined && "doubt" in open.review ? open.review.doubt : null); };
  for (const lane of ["idle", "gone", "gone before a host restart"]) for (const [older, [name, doubt]] of Object.entries(doubts)) await context.test(`the lane is ${lane}, older read: ${older}`, (inner) => {
    const run = host(inner, { "CAI-1": "started" });
    if (older !== "none") reads[older as keyof typeof reads](run);
    run.now += MINUTE;
    run.see(idle(at(run.now)));
    if (lane !== "idle") run.see(fleetOf());
    if (lane === "gone before a host restart") { run.reopenSessions(); run.see(fleetOf()); }
    run.now += 2 * MINUTE;
    for (const [kind, read] of Object.entries(reads)) if (kind !== older) read(run);
    assert.deepEqual([nameOf(run.facts()), doubtOf(run)], [name, doubt]);
    for (const read of Object.values(reads)) read(run);
    assert.equal(nameOf(run.facts()), "clear-to-merge");
  });
  const ready = (inner: TestContext) => { const run = host(inner, { "CAI-1": "started" }); for (const read of Object.values(reads)) read(run); return run; };
  await context.test("a host that just started takes each lane as just changed", (inner) => {
    const run = ready(inner);
    run.see(idle(at(run.now)));
    assert.deepEqual([nameOf(run.facts()), doubtOf(run)], ["pull-requests-not-read", "links-older-than-work"]);
  });
  await context.test("a lane without a time of its last change", (inner) => {
    const run = ready(inner);
    const lane = laneOn("box", "CAI-1", "waiting");
    delete (lane.message as { changedAt?: string }).changedAt;
    run.see(fleetOf([lane]));
    assert.equal(doubtOf(run), "links-older-than-work");
  });
  await context.test("a stored end of a session may be a minute early", (inner) => {
    const run = host(inner, { "CAI-1": "started" });
    run.see(idle(at(START)));
    run.see(fleetOf());
    run.now += MINUTE / 2;
    for (const read of Object.values(reads)) read(run);
    assert.equal(doubtOf(run), "links-older-than-work");
  });
  await context.test("a pull request that was closed, and one that merged", (inner) => {
    const run = host(inner, { "CAI-1": "unstarted" });
    run.links("CAI-1", 7);
    run.status(7, "closed");
    run.now += MINUTE;
    run.see(fleetOf([laneOn("box", "CAI-1", "running", "one", at(run.now))]));
    run.see(fleetOf());
    assert.equal(nameOf(run.facts()), "pull-requests-not-read");
    run.status(7, "merged", at(START - MINUTE));
    run.now += 2 * MINUTE;
    run.links("CAI-1", 7);
    assert.equal(nameOf(run.facts()), "start-build", "a merge is final");
  });
  await context.test("a finished ticket is unknown only when that read found no merge", (inner) => {
    const run = host(inner, { "CAI-3": "completed", "CAI-4": "completed" }, ["CAI-3", "CAI-4"]);
    run.merged("CAI-3", 3, "open");
    run.merged("CAI-4", 4, "merged");
    run.now += MINUTE;
    const answers = () => ["CAI-3", "CAI-4"].map((key) => nameOf(run.facts(key)));
    run.see(fleetOf(["CAI-3", "CAI-4"].map((key) => laneOn("box", key, "waiting", key, at(run.now)))));
    assert.deepEqual([answers(), run.facts("CAI-3").delivery], [["merge-not-read", "clean-up"], { doubt: "older-than-work" }]);
    run.see(fleetOf());
    assert.deepEqual(answers(), ["merge-not-read", "nothing-to-do"]);
    run.now += 2 * MINUTE;
    run.merged("CAI-3", 3, "open");
    assert.deepEqual(answers(), ["open-after-finish", "nothing-to-do"]);
  });
});

void test("two open pull requests are one stop when both reads are current, in any order and after a new key", async (context) => {
  const rows: Readonly<Record<string, readonly [stop: string, old: readonly number[]]>> = {
    "both current": ["two-pull-requests", []], "one old": ["pull-requests-not-read", [8]], "both old": ["pull-requests-not-read", [7, 8]] };
  for (const [name, [stop, old]] of Object.entries(rows)) await context.test(name, (inner) => {
    const run = host(inner, { "CAI-1": "started" });
    const idle = (key: string) => run.see(fleetOf([laneOn("box", key, "waiting", "one", at(START + MINUTE))]));
    for (const number of old) run.status(number);
    idle("CAI-1");
    run.now += 2 * MINUTE;
    for (const number of [7, 8]) if (!old.includes(number)) run.status(number);
    const causeOf = (...numbers: readonly number[]) => { run.links("CAI-1", ...numbers); const answer = boardStep(run.facts(run.renamed["CAI-1"]), SETTINGS); return answer.kind === "stop" ? [answer.type, answer.cause] : assert.fail(); };
    const first = causeOf(7, 8);
    assert.equal(first[0], stop);
    assert.deepEqual(causeOf(8, 7), first);
    run.renamed = { "CAI-1": "NEW-1" };
    run.poll();
    idle("NEW-1");
    assert.deepEqual(causeOf(7, 8), first);
  });
});

void test("the facts of a project read each stored row once", (context) => {
  const keys = Array.from({ length: 60 }, (_, index) => `CAI-${index + 1}`);
  const run = host(context, Object.fromEntries(keys.map((key, index) => [key, index % 3 === 0 ? "started" : "unstarted"])), keys);
  // Two tickets share each pull request, so a read for each ticket would show.
  keys.forEach((key, index) => run.links(key, Math.floor(index / 2) + 1));
  for (let number = 1; number <= 30; number += 1) run.status(number);
  run.reviews(...Array.from({ length: 30 }, (_, index) => index + 1));
  const reads = new Map<string, number>();
  const counted = (name: string) => reads.set(name, (reads.get(name) ?? 0) + 1);
  const [readObservation, listObservations] = [run.store.readObservation.bind(run.store), run.store.listObservations.bind(run.store)];
  run.store.readObservation = (subject, scope) => { counted(`${scope.role} ${subject.externalId}`); return readObservation(subject, scope); };
  run.store.listObservations = (role, subject) => { counted(`${role} ${subject.externalId}`); return listObservations(role, subject); };
  for (const name of ["readyWaits", "outsideTickets", "ticketRequirements", "listItems"] as const) {
    const read = run.store[name].bind(run.store) as (argument: string) => never;
    run.store[name] = ((argument: string) => { counted(name); return read(argument); }) as never;
  }
  const item = run.store.listItems()[0]!;
  reads.clear();
  const began = performance.now();
  const { inputs } = loadBoardFacts(item, { hasTeam: () => true, store: run.store, evidenceOf: (tracked) => loadItemEvidence(run.store, tracked), fleet: run.fleet, sessions: run.sessions, starts: run.pool,
    questions: [], staleAfterMs: () => 60 * MINUTE, now: run.now, startedAt: START - 60 * MINUTE });
  const loaded = performance.now();
  const answers = inputs.map((input) => boardStep(input, SETTINGS));
  context.diagnostic(`${inputs.length} tickets: load ${(loaded - began).toFixed(0)} ms, judge ${(performance.now() - loaded).toFixed(0)} ms`);
  assert.equal(answers.length, 60);
  assert.deepEqual([...reads].filter(([, count]) => count > 1), []);
  // 60 link rows, 30 pull requests, and one each of project, membership, keel, workflow, workflow teams, reviews, ready waits, outside tickets, requirements and items.
  assert.equal(reads.size, 100);
});

void test("a skipped project does not extend outside ticket freshness in board facts", (context) => {
  const run = host(context, {}, ["FAKE-19"]);
  run.outside("FAKE-19", "unstarted");
  run.now += 100 * MINUTE;
  run.poll();
  const facts = run.load({ staleAfterMs: (_connectionId, itemId) => (itemId === undefined ? 60 : 120) * MINUTE });
  assert.ok(facts.inputs.every(({ ticket }) => !("value" in ticket)));
});

void test("requirements use the ticket holder's freshness limit", (context) => {
  const run = host(context, {}, ["FAKE-19"]), holder = run.store.register({ projectRef: OTHER, words: "Other project", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(holder.kind, "registered");
  const check: ApproachCheck = { runId: "run-2", result: "approved-with-requirements", approved: 2, asked: 2, at: at(START), requirements: [{ seatId: "codex", count: 1 }] };
  Object.assign(run, { classes: ["judgment"], check }); run.poll(OTHER, { "FAKE-19": "unstarted" }, []);
  const entries = withRequirementReads(run.store.ticketRequirements("linear"), [{ issueId: "id-FAKE-19", updatedAt: at(run.changed), check }], new Map([["id-FAKE-19", { kind: "answered", found: true, description: "## Approach requirements, run run-2\n- codex 1" }]]), at(run.now));
  assert.equal(run.store.saveTicketRequirements("linear", entries).kind, "saved");
  run.now += 91 * MINUTE; run.poll(PROJECT, {}, ["FAKE-19"]); run.commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: [{ ticket: "FAKE-19", check }], pullRequests: [] } });
  assert.deepEqual(run.facts("FAKE-19", { staleAfterMs: (_connectionId, itemId) => (itemId === holder.itemId ? 120 : 60) * MINUTE }).requirements, { run: "run-2", inTicket: true });
});

void test("an outside ticket with unread blockers or a pre-change member without descriptionWait reads as tickets-not-read, while a read outside ticket reports its blockers and description wait", (context) => {
  const run = host(context, { "CAI-1": "unstarted" }, ["CAI-1", "PER-8"]);
  run.links("CAI-1");
  run.descriptionWait = undefined;
  run.poll();
  const missingDesc = boardStep(run.facts("CAI-1"), SETTINGS);
  assert.ok(missingDesc.kind === "stop");
  assert.deepEqual([missingDesc.type, missingDesc.facts], ["tickets-not-read", { doubt: "description-not-read" }], "pre-change member without descriptionWait is not ready and names description-not-read");
  run.descriptionWait = null;
  run.poll();
  run.outside("PER-8", "unstarted", false, { blockedBy: undefined, descriptionWait: undefined });
  const missingOutsideDesc = boardStep(run.facts("PER-8"), SETTINGS);
  assert.ok(missingOutsideDesc.kind === "stop");
  assert.deepEqual([missingOutsideDesc.type, missingOutsideDesc.facts], ["tickets-not-read", { doubt: "description-not-read" }], "pre-change outside entry is not taken as no blockers");
  run.outside("PER-8", "unstarted", false, { blockedBy: undefined, descriptionWait: null });
  const missingOutsideBlockers = boardStep(run.facts("PER-8"), SETTINGS);
  assert.ok(missingOutsideBlockers.kind === "stop");
  assert.deepEqual([missingOutsideBlockers.type, missingOutsideBlockers.facts], ["tickets-not-read", { doubt: "blockers-not-read" }], "outside entry with unread blockers names blockers-not-read");
  run.outside("PER-8", "unstarted", false, { blockedBy: [{ issueId: "id-CAI-9", identifier: "CAI-9", category: "started" }], descriptionWait: null });
  const blocked = boardStep(run.facts("PER-8"), SETTINGS);
  assert.ok(blocked.kind === "stop");
  assert.deepEqual([blocked.type, blocked.facts], ["waits-for-blocker", { blockers: ["CAI-9"] }]);
  run.outside("PER-8", "unstarted", false, { blockedBy: [], descriptionWait: "after deploy" });
  const described = boardStep(run.facts("PER-8"), SETTINGS);
  assert.ok(described.kind === "stop");
  assert.deepEqual([described.type, described.facts, described.action], ["waits-for-description", { wait: "after deploy" }, "take-wait-out-of-ticket"]);
  run.outside("PER-8", "unstarted", false, { blockedBy: [], descriptionWait: null });
  run.links("PER-8");
  assert.equal(nameOf(run.facts("PER-8")), "class-not-read", "read outside entry with no blockers or description wait passes readiness");
});

void test("a blocker reopened after the ticket read restores waits-for-blocker by issue ID and names the blocker's current key", (context) => {
  const run = host(context, { "CAI-1": "unstarted" }, ["CAI-1"]);
  run.blocker = "CAI-8";
  run.blockerCategory = "completed";
  run.poll();
  run.links("CAI-1");
  assert.equal(nameOf(run.facts("CAI-1")), "start-build");
  run.now += MINUTE;
  run.outside("CAI-8", "started", false, { issueId: "id-CAI-8", key: "OPS-8" });
  const reopened = boardStep(run.facts("CAI-1"), SETTINGS);
  assert.ok(reopened.kind === "stop");
  assert.deepEqual([reopened.type, reopened.facts], ["waits-for-blocker", { blockers: ["OPS-8"] }]);
  run.outside("CAI-8", "started", true, { issueId: "id-CAI-8", key: "OPS-8" });
  const retainedAfterFailure = boardStep(run.facts("CAI-1"), SETTINGS);
  assert.ok(retainedAfterFailure.kind === "stop");
  assert.deepEqual([retainedAfterFailure.type, retainedAfterFailure.facts], ["waits-for-blocker", { blockers: ["OPS-8"] }], "retained blocker answer still holds after a later failed refresh");
});

void test("a failed read of the project's own plan puts only the tickets it names in doubt", (context) => {
  const run = host(context, { "CAI-1": "unstarted", "CAI-2": "unstarted" }, ["CAI-2"]);
  run.fail(PROJECT, { role: "keel", ...KEEL_SOURCE });
  assert.deepEqual(run.load().inputs.map(({ key, plan }) => [key, "doubt" in plan]).sort(), [["CAI-1", false], ["CAI-2", true]]);
});

void test("the board finds the last round of a pull request stored under a renamed repository's present name", (context) => {
  const run = host(context, { "CAI-1": "started" });
  const present: ExternalRef = { connectionId: "github", externalId: "new/engine#7" };
  run.commit(issue("CAI-1"), { role: "open-links" }, { snapshot: { links: [{ prRef: present }] } });
  run.commit(present, { role: "pr-status" }, { snapshot: { repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "open", draft: false, checks: "passed", headOid: "a".repeat(40) } });
  run.commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: [], links: [{ githubId: 7, present: "new/engine", first: "o/r", names: ["o/r", "new/engine"] }],
    pullRequests: [{ repository: "o/r", number: 7, round: { number: 1, result: "SHIP", commit: "a".repeat(40), at: at(run.now), worst: "none", touches: [] } }] } });
  const [open] = run.facts().pullRequests.open;
  assert.equal(open === undefined || "doubt" in open.review ? open?.review.doubt : open.review.value === "not-needed" ? open.review.value : open.review.value?.result, "SHIP");
});

void test("a finished ticket's open pull request says who works on it", (context) => {
  const run = host(context, { "CAI-5": "completed" }, []);
  run.merged("CAI-5", 5, "open");
  const [input] = run.load({ workersOf: () => ({ state: "nobody", agents: [] }) }).inputs;
  assert.deepEqual(input?.agents, [{ pullRequest: "o/r#5", state: "nobody", agents: [] }]);
});

void test("only the current pull request, head and base can skip review", (context) => {
  const run = host(context, { "CAI-1": "started" });
  const head = "a".repeat(40), targetBranch = "main";
  run.links("CAI-1", 7);
  const publish = (currentHead: string, baseBranch?: string, repository = "o/r", number = 7) => {
    run.commit(pull(7), { role: "pr-status" }, { snapshot: {
      repositoryRef: { connectionId: "github", externalId: "o/r" }, state: "open", draft: false,
      checks: "pending", headOid: currentHead, ...(baseBranch === undefined ? {} : { baseBranch }),
    } });
    run.commit(REVIEWS_SUBJECT, { role: "reviews" }, { snapshot: { tickets: [], pullRequests:
      [{ repository, number, round: null, noPanel: { head, targetBranch } },
        ...(repository === "o/r" && number === 7 ? [] : [{ repository: "o/r", number: 7, round: null }])] } });
    return nameOf(run.facts());
  };
  assert.equal(publish(head, targetBranch), "checks-pending");
  const reviews = run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  const review = pullRequestReview(reviews, { repository: "o/r", number: 7 }, head, run.now, targetBranch);
  assert.deepEqual(review, { state: "not-needed" });
  assert.equal(reviewRoundText(review), "No review needed");
  assert.equal(publish("b".repeat(40), targetBranch), "start-review-round");
  assert.equal(publish(head, "release"), "start-review-round");
  assert.equal(publish(head), "start-review-round");
  assert.equal(publish(head, targetBranch, "o/r", 8), "start-review-round");
  assert.equal(publish(head, targetBranch, "other/repo"), "start-review-round");
});
