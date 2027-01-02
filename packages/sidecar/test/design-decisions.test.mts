import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  PERSON_CHECK_UNCHANGED, DESIGN_DECISION_CHANGE, DESIGN_DECISION_END, DESIGN_DECISION_KEEP, ASK_TEXT_MAX_CHARS, DESIGN_DECISION_TICKET_LIMIT_MS, designDecisionRequestSchema, designDecisionResultLines, operatorAskRequestSchema, type AskOperation,
  type DesignDecisionRequestMessage, type DesignDecisionResultMessage, type ErrorMessage, type LinearTicketResponse, type OperatorAsk,
  type OperatorAskResultMessage,
} from "@cairn/contract";
import type { WorkflowCategory } from "@cairn/contract/tracked-work";
import { readDesignDecisionsInForce, replaceReceipt } from "../src/design-decision-store.ts";
import { designDecisionDisposition } from "../src/design-decisions.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { askAnswerDelivery } from "../src/operator-ask-delivery.ts";
import { personCheckContentDigest, type PersonWriteCheck } from "../src/person-check-http.ts";
import { operatorAskDisposition, type AskDelivery } from "../src/operator-asks.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { agentList, rawAgent, ScriptedFeedSource } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const host = "test-host";
type Request = Omit<DesignDecisionRequestMessage, "type" | "requestId">;
type Result = DesignDecisionResultMessage["result"];
type Entry = Extract<Result, { kind: "saved" }>["decision"];

const MUSE: Request = { action: "add", paneId: "pane-owner", words: "Muse goes through the gateway, the way Gemini does",
  saidAt: "2027-01-15T21:13:00-05:00", covers: "How Muse lanes reach their model", proof: "A Muse lane's request in the gateway log",
  message: "5107de0a5286403ceab58c3f143e1296", machine: "jetragon" };
const NO_RECEIPT: Request = { ...MUSE, message: undefined, machine: undefined };

const read = (category: WorkflowCategory): LinearTicketResponse => ({ outcome: "read", readAt: "2027-01-15T00:00:00.000Z",
  ticket: { key: "CAI-1", title: "A ticket", status: { name: "Some", category }, project: null, updatedAt: "2027-01-15T00:00:00.000Z" } });
const refused = (reason: Extract<LinearTicketResponse, { outcome: "refused" }>["reason"]): LinearTicketResponse => ({ outcome: "refused", reason });

async function fixture(context: TestContext, imageLimit?: number, realDelivery = false) {
  const directory = await mkdtemp(join(tmpdir(), "design-decisions-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked"));
  if (opened.kind !== "opened") assert.fail(`tracked store: ${opened.kind}`);
  const tracked = opened.store;
  const hostFeed = new ScriptedFeedSource(host);
  const feed = new FeedConsumer([hostFeed], { heartbeatSilenceMs: timeout });
  hostFeed.open();
  hostFeed.emit(agentList([rawAgent("owner")]));
  const world = { tickets: new Map<string, LinearTicketResponse>(), teams: ["CAI"], gate: Promise.resolve(), unreadable: false, lookups: [] as string[],
    mergeProof: new Map<string, "unread" | "missing" | "mismatch" | "verified">(),
    silent: false, newTeams: [] as string[], afterTeamRead: new Map<string, LinearTicketResponse>(), asked: Promise.withResolvers<void>(),
    timeUp: undefined as (() => void) | undefined, clockMs: undefined as number | undefined,
    projects: new Map<string, { id: string; slugId: string }>(), trackedUnavailable: false };
  const identities = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: () => null, nowMs: () => world.clockMs ?? Date.now() });
  // Web-page words the host never confirmed: the receipt is known and could not be read, so any words are taken.
  identities.recordDelivery({ deliveryId: MUSE.message!, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" } });
  const path = join(directory, "asks");
  const delivered: string[] = [];
  const nextPrompt = Promise.withResolvers<string>();
  const leases = new LeaseRegistry({ ttlMs: timeout, schedule: () => () => undefined });
  const delivery: AskDelivery = realDelivery ? askAnswerDelivery(feed, leases, {
    handleClientMessage: (message) => {
      if (message.type === "session.prompt") {
        delivered.push(message.prompt);
        nextPrompt.resolve(message.prompt);
      }
      return Promise.resolve({ type: "prompt.delivered", requestId: message.requestId, sessionId: message.sessionId ?? "session-owner", epoch: 1 });
    },
  }, () => "owner", (error) => assert.fail(error.message), () => []) : {
    resolve: (machine: string, paneId: string) => paneId === "pane-owner" ? { target: { paneId, machine, sessionId: "session" } } : undefined,
    plan: () => ({ delivery: "sending" }), copiesCrew: () => false,
    send: (message: { answer: string; decisionOutcome?: string }) => {
      delivered.push([message.answer, message.decisionOutcome].join(" | "));
      return Promise.resolve({ delivery: "delivered" });
    },
    onError: (error: unknown) => assert.fail(String(error)),
  } as unknown as AskDelivery;
  // No browser origin: a host without a public web address.
  const open = () => operatorAskDisposition(path, undefined, true, delivery, undefined, undefined, undefined, {}, undefined,
    imageLimit === undefined ? {} : { limit: imageLimit });
  let asks = open();
  const database = () => asks.openDatabase()!;
  const errors: unknown[] = [];
  const start = () => designDecisionDisposition({
    database: () => {
      if (world.unreadable) throw new Error("broken store");
      return database();
    },
    postQuestion: (...args) => asks.postDecisionAsk(...args),
    trackedStore: () => world.trackedUnavailable ? undefined : tracked,
    feed, identities, lacksTeam: (team) => {
      for (const [key, answer] of world.afterTeamRead) world.tickets.set(key, answer);
      return Promise.resolve(world.teams.length > 0 && ![...world.teams, ...world.newTeams].includes(team));
    },
    onError: (error) => { errors.push(error); },
    mergeProof: (decision, key) => decision.entry.words === "" && !decision.replacement ? "missing" : world.mergeProof.get(key) ?? "unread",
    schedule: (delayMs, callback) => {
      assert.equal(delayMs, DESIGN_DECISION_TICKET_LIMIT_MS);
      world.timeUp = callback;
      return () => undefined;
    },
    lookUp: async (key) => {
      world.lookups.push(key);
      world.asked.resolve();
      await (world.silent ? new Promise<never>(() => undefined) : world.gate);
      return (onProject) => {
        const project = world.projects.get(key);
        if (project !== undefined) onProject?.({ ...project, link: {} }, "linear-test");
        return world.tickets.get(key) ?? refused("failed");
      };
    },
  });
  const handler = start();
  context.after(async () => {
    asks.close();
    feed.close();
    identities.close();
    tracked.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function ask<Kind extends Result["kind"]>(request: Request, kind?: Kind) {
    let result: Result | undefined;
    const caller = { laneNodeId: host, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
      send: (message: DesignDecisionResultMessage) => { result = message.result; } } as unknown as RouterHandlerContext;
    await handler.handle(designDecisionRequestSchema.parse({ type: "design-decision.request", requestId: randomUUID(), ...request }), caller);
    if (result === undefined || (kind !== undefined && result.kind !== kind)) assert.fail(JSON.stringify(result));
    return result as Extract<Result, { kind: Kind }>;
  }
  const add = async (request: Partial<Request> = {}) => (await ask({ ...MUSE, ...request }, "saved")).decision;
  const listed = async () => (await ask({ action: "list" }, "list")).decisions;
  const refusal = async (request: Request) => (await ask(request, "error")).detail;
  async function browser(operation: AskOperation, caller: Partial<Record<keyof RouterHandlerContext, unknown>> = {}) {
    let reply: OperatorAskResultMessage | ErrorMessage | undefined;
    await asks.handle(operatorAskRequestSchema.parse({ type: "operator.ask.request", requestId: randomUUID(), operation }), {
      operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER },
      nodeIdDefault: host, send: (message: OperatorAskResultMessage | ErrorMessage) => { reply = message; }, ...caller,
    } as unknown as RouterHandlerContext);
    return reply!;
  }
  const question = async (id: string): Promise<OperatorAsk> => {
    const reply = await browser({ action: "get", id });
    assert.ok(reply.type === "operator.ask.result" && reply.result.kind === "detail", JSON.stringify(reply));
    return reply.result.ask;
  };
  /** Answers as the page does: the chosen option, then the typed words. Gives the refusal, if there is one. */
  async function answer(id: string, option: string | undefined, typed = "", extra: Partial<Extract<AskOperation, { action: "answer" }>> = {}) {
    const { updatedAt } = await question(id);
    const reply = await browser({ action: "answer", id, answer: [option, typed].filter(Boolean).join(": "), option, updatedAt, ...extra });
    return reply.type === "error" ? reply.message : undefined;
  }
  const rows = () => Object.fromEntries(["asks", "design_decisions", "design_decision_pivots", "design_decision_endings"]
    .map((table) => [table, database().prepare(`SELECT count(*) AS total FROM ${table}`).get()!.total]));
  const postInbox = (operation: Extract<AskOperation, { action: "post" }>) => asks.postInboxAsk(host, "owner", "pane-owner", operation);
  return { world, tracked, errors, identities, start, ask, add, listed, refusal, database, browser, question, answer, rows, delivered, nextPrompt: nextPrompt.promise, postInbox,
    restart: () => { asks.close(); asks = open(); } };
}

const ticketStates = (entry: Entry) => entry.tickets.map(({ key, state }) => `${key} ${state}`);
const ID_MATCH_PROJECT = "00000000-0000-4000-8000-000000000001";

function seedWorkflowCases(tracked: TrackedWorkStore, at: string): void {
  for (const project of ["configured", "no-file", "unreadable", "no-repository", "failed-after-read", "known-unread", ID_MATCH_PROJECT]) {
    const projectRef = { connectionId: "linear-test", externalId: project };
    const registered = tracked.register({ projectRef, words: project, tier: "tier-1", doneCheck: { kind: "merged-prs" } });
    if (registered.kind !== "registered") assert.fail(`register: ${registered.kind}`);
    if (project === "no-repository") continue;
    if (project === "known-unread") {
      assert.equal(tracked.setWorkflowOverride(registered.itemId, { kind: "repository", repository: "example/project" }).kind, "saved");
      continue;
    }
    const refresh = tracked.beginRefresh(projectRef, { role: "workflow", repository: "example/project" }, at, registered.itemId);
    if (refresh.kind !== "begun") assert.fail(`refresh: ${refresh.kind}`);
    const result = project === "configured" || project === "failed-after-read" || project === ID_MATCH_PROJECT
      ? { outcome: "read" as const, readAt: at, sourceChangedAt: null, snapshot: { version: 1 as const, postMerge: { onMerge: "Awaiting launch", onDeploy: "Released" } } }
      : project === "no-file" ? { outcome: "absent" as const, readAt: at, sourceChangedAt: null }
        : { outcome: "failed" as const, readAt: at, failure: "workflow-unreadable" };
    assert.equal(tracked.commitRefresh(refresh.ticket, result).kind, "accepted");
    if (project === "failed-after-read") {
      const retry = tracked.beginRefresh(projectRef, { role: "workflow", repository: "example/project" }, at, registered.itemId);
      if (retry.kind !== "begun") assert.fail(`retry: ${retry.kind}`);
      assert.equal(tracked.commitRefresh(retry.ticket, { outcome: "failed", readAt: at, failure: "workflow-unreadable" }).kind, "accepted");
    }
  }
}

void test("completed tickets follow their project's post-merge setting", { timeout }, async (context) => {
  const { world, tracked, add, listed } = await fixture(context);
  const at = "2027-01-15T00:00:00.000Z";
  const cases = [
    { key: "TEST-1", project: "configured", status: "Awaiting launch", expected: "open" },
    { key: "TEST-2", project: "configured", status: "Released", expected: "done" },
    { key: "TEST-3", project: "no-file", status: "Awaiting launch", expected: "done" },
    { key: "TEST-4", project: "untracked", status: "Awaiting launch", expected: "done" },
    { key: "TEST-5", project: "unreadable", status: "Awaiting launch", expected: "done" },
    { key: "TEST-6", project: "no-repository", status: "Awaiting launch", expected: "done" },
    { key: "TEST-7", project: "failed-after-read", status: "Awaiting launch", expected: "open" },
    { key: "TEST-8", project: "failed-after-read", status: "Released", expected: "done" },
    { key: "TEST-9", project: "known-unread", status: "Awaiting launch", expected: "done" },
    { key: "TEST-10", project: ID_MATCH_PROJECT, status: "Awaiting launch", expected: "open" },
    { key: "TEST-11", project: "configured", status: "Released", expected: "unread" },
  ] as const;
  seedWorkflowCases(tracked, at);
  for (const entry of cases) {
    world.projects.set(entry.key, entry.project === ID_MATCH_PROJECT
      ? { id: entry.project, slugId: "different-slug" } : { id: "00000000-0000-4000-8000-000000000002", slugId: entry.project });
    const answer = read("completed");
    if (answer.outcome !== "read") assert.fail("ticket was not read");
    world.tickets.set(entry.key, { ...answer, ticket: { ...answer.ticket, key: entry.key, status: { category: "completed", name: entry.status } } });
  }
  await add({ tickets: cases.map(({ key }) => key) });
  assert.deepEqual(ticketStates((await listed())[0]!).slice(0, -1), cases.slice(0, -1).map(({ key, expected }) => `${key} ${expected}`));
  world.trackedUnavailable = true;
  assert.equal(ticketStates((await listed())[0]!).at(-1), `${cases.at(-1)!.key} ${cases.at(-1)!.expected}`);
});

void test("an agent's entry is kept with its writer and every kind of receipt, its check, and nobody is asked", { timeout }, async (context) => {
  const { add, listed, restart, database } = await fixture(context);
  const askId = randomUUID();
  database().prepare("INSERT INTO asks (id, position, record) VALUES (?, 1, ?)")
    .run(askId, JSON.stringify({ title: "Which?", body: "Pick one", status: "answered", answer: "Second", answeredOption: null }));
  const byMessage = await add();
  await add({ ...NO_RECEIPT, words: "Second", ask: askId });
  await add({ ...NO_RECEIPT, words: "Third", noMessageReason: "typed at a terminal", conversation: "lane on m1" });
  restart();
  const kept = await listed();
  assert.deepEqual(kept[0], byMessage);
  assert.deepEqual(kept.map(({ receipt, check }) => [receipt, check.result, check.reason ?? check.how]), [
    [{ kind: "message", id: MUSE.message, machine: "jetragon" }, "unreadable", "sender-not-confirmed"],
    [{ kind: "ask", id: askId }, "found", "said"],
    [{ kind: "none", reason: "typed at a terminal", conversation: "lane on m1" }, "unreadable", "no-message-id"],
  ]);
  assert.deepEqual([byMessage.node, byMessage.writtenBy, byMessage.saidAt], [host, "agent-owner", "2027-01-16T02:13:00.000Z"]);
  assert.equal(database().prepare("SELECT count(*) AS total FROM asks").get()?.total, 1);
});

void test("an add without one whole receipt is refused with what is missing and stores nothing", { timeout }, async (context) => {
  const { refusal, listed } = await fixture(context);
  const cases: [Partial<Request>, RegExp][] = [
    [{}, /Name one receipt/u],
    [{ message: MUSE.message, ask: randomUUID(), machine: "m1" }, /Name one receipt/u],
    [{ message: "not-hex", machine: "m1" }, /12 to 32 hex/u],
    [{ message: MUSE.message }, /message's machine/u],
    [{ ask: "65c6" }, /ask's whole ID/u],
    [{ noMessageReason: "typed at a terminal" }, /Name the conversation/u],
    [{ message: MUSE.message, machine: "m1", saidAt: "2027-01-15T21:13:00" }, /when it was said/u],
    [{ message: MUSE.message, machine: "m1", words: " " }, /operator's words/u],
  ];
  for (const [fields, said] of cases) assert.match(await refusal({ ...NO_RECEIPT, ...fields }), said);
  assert.deepEqual(await listed(), []);
});

void test("add refuses words that are not the operator's in that message, and saves the found ones with their result", { timeout }, async (context) => {
  const { add, refusal, listed, identities } = await fixture(context);
  const sent = (deliveryId: string, sender: "operator" | "agent") => identities.recordDelivery({ deliveryId, nodeId: host, sessionId: "session",
    sender: sender === "operator" ? { kind: "operator", via: "web" } : { kind: "agent", name: "director" },
    ...(sender === "operator" ? { operatorText: MUSE.words } : {}) });
  const message = "b".repeat(32);
  sent(message, "operator");
  sent("c".repeat(32), "agent");
  assert.match(await refusal({ ...MUSE, message, words: "Muse runs directly" }), /not in that message/u);
  assert.match(await refusal({ ...MUSE, message: "c".repeat(32) }), /operator did not send/u);
  assert.match(await refusal({ ...MUSE, message: "d".repeat(32) }), /no message with that ID/u);
  assert.deepEqual(await listed(), []);
  const saved = await add({ message });
  assert.deepEqual([saved.check.result, saved.check.how, saved.check.text], ["found", "said", MUSE.words]);
});

void test("the same decision added again with a readable source gives the old entry its receipt and keeps its words", { timeout }, async (context) => {
  const { add, ask, listed, identities } = await fixture(context);
  const first = await add();
  const message = "b".repeat(32);
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: MUSE.words });
  const other = (await ask({ ...MUSE, message, covers: "Something else" }, "same")).decision;
  assert.deepEqual(other.receipt, first.receipt);
  const again = (await ask({ ...MUSE, message, words: MUSE.words!.toUpperCase() }, "same")).decision;
  assert.deepEqual([again.id, again.words, again.check.result, again.receipt], [first.id, first.words, "found", { kind: "message", id: message, machine: "jetragon" }]);
  assert.equal((await listed()).length, 1);
});

void test("an entry that is still not checked takes the receipt of the same decision added again", { timeout }, async (context) => {
  const { add, ask, identities, database } = await fixture(context);
  const first = await add();
  database().prepare("UPDATE design_decision_checks SET result = ? WHERE id = ?").run(JSON.stringify({ result: "not-checked" }), first.id);
  const message = "b".repeat(32);
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: MUSE.words });
  const again = (await ask({ ...MUSE, message }, "same")).decision;
  assert.deepEqual([again.check.result, again.receipt], ["found", { kind: "message", id: message, machine: "jetragon" }]);
});

void test("the list still answers when a check cannot be saved", { timeout }, async (context) => {
  const { add, listed, database, errors } = await fixture(context);
  await add();
  database().exec("DELETE FROM design_decision_checks");
  database().exec("CREATE TRIGGER no_checks BEFORE INSERT ON design_decision_checks BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.deepEqual((await listed()).map(({ check }) => check.result), ["not-checked"]);
  assert.equal(errors.length, 1);
});

void test("the host reads a result that can still change again when it starts", { timeout }, async (context) => {
  const { add, database, start } = await fixture(context);
  await add();
  database().exec("DELETE FROM design_decision_checks");
  start();
  const inForce = readDesignDecisionsInForce(database, () => undefined);
  assert.deepEqual(inForce.kind === "read" && inForce.decisions.map(({ check }) => check.result), ["unreadable"]);
});

void test("of two entries with the same words, the one that covers the same takes the receipt", { timeout }, async (context) => {
  const { add, ask, listed, identities } = await fixture(context);
  const first = await add({ words: "Yes", covers: "X" });
  const second = await add({ words: "Yes", covers: "Y", different: true });
  const message = "b".repeat(32);
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: "Yes" });
  const again = (await ask({ ...MUSE, message, words: "Yes", covers: "Y" }, "same")).decision;
  assert.deepEqual([again.id, again.check.result], [second.id, "found"]);
  assert.deepEqual((await listed())[0]?.receipt, first.receipt);
});

void test("the list shows the start of a long message with its whole length, and a saved entry all of it", { timeout }, async (context) => {
  const { add, listed, identities } = await fixture(context);
  const message = "b".repeat(32);
  const text = `${MUSE.words} ${"more ".repeat(200)}`;
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: text });
  assert.equal((await add({ message })).check.text, text);
  const [entry] = await listed();
  assert.deepEqual([entry!.check.text, entry!.check.textLength], [text.slice(0, 500), text.length]);
  assert.match(designDecisionResultLines({ kind: "list", decisions: [entry!], total: 1 }).join("\n"), /first 500 of \d+ characters \(cairn receipt check shows more\)/u);
});

void test("add refuses a key in every text of an entry", { timeout }, async (context) => {
  const { refusal, listed } = await fixture(context);
  const key = ["ghp", "a".repeat(36)].join("_");
  const typed = { ...NO_RECEIPT, noMessageReason: "typed", conversation: "m1" };
  for (const request of [{ ...MUSE, covers: key }, { ...MUSE, proof: key }, { ...MUSE, machine: key },
    { ...typed, noMessageReason: key }, { ...typed, conversation: key }]) assert.match(await refusal(request), /text holds a key/u);
  assert.deepEqual(await listed(), []);
});

void test("an agent that sends a check's result along is refused", () => {
  for (const extra of [{ check: { result: "found" } }, { result: "found" }]) {
    const sent = { type: "design-decision.request", requestId: "one", ...MUSE, ...extra };
    assert.equal(designDecisionRequestSchema.safeParse(sent).success, false);
  }
});

void test("the same words within a day give the stored entry back, and a different decision gets its own", { timeout }, async (context) => {
  const { add, ask, listed, identities } = await fixture(context);
  const first = await add();
  const repeat = await ask({ ...MUSE, words: "  muse goes through the\nGATEWAY, the way Gemini does ", saidAt: "2027-01-16T20:00:00-05:00" }, "same");
  assert.deepEqual(repeat.decision, first);
  assert.equal((await ask({ ...MUSE, saidAt: "2027-01-17T21:14:00-05:00", machine: "m1" }, "same")).decision.id, first.id);
  identities.recordDelivery({ deliveryId: "b".repeat(32), nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" } });
  await add({ saidAt: "2027-01-17T21:14:00-05:00", message: "b".repeat(32) });
  await add({ different: true, covers: "How Muse reviews reach their model" });
  assert.equal((await listed()).length, 3);
});

void test("two adds of the same words that wait for Linear together make one entry", { timeout }, async (context) => {
  const { world, ask, listed } = await fixture(context);
  const gate = Promise.withResolvers<void>();
  world.gate = gate.promise;
  const both = [1, 2].map(() => ask({ ...MUSE, tickets: ["CAI-1"] }));
  gate.resolve();
  const results = await Promise.all(both) as Extract<Result, { kind: "saved" }>[];
  assert.deepEqual(results.map(({ kind }) => kind).sort(), ["same", "saved"]);
  assert.equal(results[0]!.decision.id, results[1]!.decision.id);
  assert.equal((await listed()).length, 1);
});

void test("build adds tickets, once each, and changes nothing else", { timeout }, async (context) => {
  const { world, add, ask, listed, refusal } = await fixture(context);
  world.tickets.set("CAI-1", read("started"));
  const before = await add({ tickets: ["cai-1"] });
  world.tickets.set("CAI-2", read("backlog"));
  const { decision } = await ask({ action: "build", paneId: "pane-owner", id: before.id, tickets: ["CAI-2", "CAI-1"] }, "saved");
  assert.deepEqual(ticketStates(decision), ["CAI-1 open", "CAI-2 open"]);
  assert.deepEqual({ ...decision, tickets: before.tickets }, before);
  assert.deepEqual(await listed(), [decision]);
  assert.match(await refusal({ action: "build", paneId: "pane-owner", id: randomUUID(), tickets: ["CAI-2"] }), /No design decision/u);
});

void test("a key Linear does not have is refused, and one it cannot read is taken", { timeout }, async (context) => {
  const { world, add, refusal, listed } = await fixture(context);
  world.tickets.set("CAI-9", refused("not-found"));
  world.tickets.set("ZZZ-1", refused("not-connected"));
  assert.match(await refusal({ ...MUSE, tickets: ["CAI-9"] }), /Linear has no ticket CAI-9/u);
  assert.match(await refusal({ ...MUSE, tickets: ["ZZZ-1"] }), /No connected workspace has the team of ZZZ-1/u);
  assert.deepEqual(await listed(), []);
  assert.deepEqual(ticketStates(await add({ tickets: ["CAI-3"] })), ["CAI-3 unread"]);
  world.teams = [];
  assert.deepEqual(ticketStates(await add({ words: "No workspace at all", tickets: ["ZZZ-1"] })), ["ZZZ-1 unread"]);
});

void test("ticket states are read each time, and nobody builds it only when every ticket is canceled or gone", { timeout }, async (context) => {
  const { world, add, listed } = await fixture(context);
  for (const key of ["CAI-1", "CAI-2", "CAI-3"]) world.tickets.set(key, read("started"));
  await add({ tickets: ["CAI-1", "CAI-2", "CAI-3"] });
  const now = async () => {
    const [entry] = await listed();
    return [ticketStates(entry!).join(), entry!.nobodyBuilds, entry!.built];
  };
  world.tickets.set("CAI-1", read("completed")).set("CAI-2", read("canceled")).set("CAI-3", refused("failed"));
  assert.deepEqual(await now(), ["CAI-1 done,CAI-2 canceled,CAI-3 unread", false, false]);
  world.tickets.set("CAI-1", read("canceled"));
  assert.deepEqual(await now(), ["CAI-1 canceled,CAI-2 canceled,CAI-3 unread", false, false]);
  world.tickets.set("CAI-3", refused("not-found"));
  assert.deepEqual(await now(), ["CAI-1 canceled,CAI-2 canceled,CAI-3 not-found", true, false]);
  const empty = await add({ words: "No ticket yet" });
  assert.equal(empty.nobodyBuilds, true);
  assert.equal(empty.built, false);
  world.tickets.set("CAI-1", read("completed"));
  world.mergeProof.set("CAI-1", "missing");
  const done = await add({ words: "A done ticket", tickets: ["CAI-1"] });
  assert.equal(done.built, false);
  world.mergeProof.set("CAI-1", "mismatch");
  const mismatched = (await listed()).find(({ id }) => id === done.id)!;
  assert.equal(mismatched.built, false);
  assert.match(designDecisionResultLines({ kind: "saved", decision: mismatched }).join("\n"), /merge proof mismatch \(check by hand: compare the reviewed commit against the merged commit on GitHub or with git diff\)/u);
  world.mergeProof.set("CAI-1", "verified");
  const verified = (await listed()).find(({ id }) => id === done.id)!;
  assert.equal(verified.built, true);
  assert.deepEqual(verified.tickets, [{ key: "CAI-1", state: "done", mergeProof: "verified" }]);
  assert.ok(designDecisionResultLines({ kind: "saved", decision: verified }).includes("  Built"));
  world.tickets.set("CAI-1", read("started"));
  assert.equal((await listed()).find(({ id }) => id === done.id)?.built, false);
});

void test("an empty list and a store that cannot be read are different answers", { timeout }, async (context) => {
  const { world, errors, ask, listed } = await fixture(context);
  assert.deepEqual(await listed(), []);
  world.unreadable = true;
  assert.equal((await ask({ action: "list" }, "error")).code, "unreadable");
  assert.equal(errors.length, 1);
  assert.deepEqual(readDesignDecisionsInForce(() => undefined, () => undefined), { kind: "unreadable" });
});

void test("the entries in force carry the check the host wrote, without asking Linear", { timeout }, async (context) => {
  const { world, add, database } = await fixture(context);
  const { id } = await add({ tickets: ["CAI-1"] });
  database().prepare("INSERT OR REPLACE INTO design_decision_checks VALUES (?, ?, '2027-01-16T00:00:00.000Z')").run(id, JSON.stringify({ result: "found" }));
  world.lookups.length = 0;
  const inForce = readDesignDecisionsInForce(database, () => undefined);
  assert.deepEqual(inForce.kind === "read" && inForce.decisions.map(({ entry, check }) => [entry.id, check]),
    [[id, { result: "found", at: "2027-01-16T00:00:00.000Z" }]]);
  assert.deepEqual(world.lookups, []);
});

void test("a write needs the caller's live pane, and a read needs none", { timeout }, async (context) => {
  const { refusal, listed } = await fixture(context);
  for (const paneId of [undefined, "pane-gone"]) assert.match(await refusal({ ...MUSE, paneId }), /Agent pane unavailable/u);
  assert.deepEqual(await listed(), []);
});

void test("the list comes in pages of ten, oldest first", { timeout }, async (context) => {
  const { add, ask } = await fixture(context);
  for (let number = 0; number < 11; number += 1) await add({ words: `Decision ${number}` });
  const first = await ask({ action: "list" }, "list");
  assert.deepEqual([first.decisions.length, first.nextOffset, first.decisions[0]?.words], [10, 10, "Decision 0"]);
  const second = await ask({ action: "list", offset: 10 }, "list");
  assert.deepEqual([second.decisions.map(({ words }) => words), second.nextOffset], [["Decision 10"], undefined]);
});

void test("a ticket lookup that never answers leaves a saved entry with the ticket unread, in the list too", { timeout }, async (context) => {
  const { world, add, listed } = await fixture(context);
  world.silent = true;
  const timeUpAfterAsked = async <Value,>(work: Promise<Value>) => {
    await world.asked.promise;
    world.timeUp!();
    world.asked = Promise.withResolvers<void>();
    return work;
  };
  const saved = await timeUpAfterAsked(add({ tickets: ["CAI-1"] }));
  assert.deepEqual(ticketStates(saved), ["CAI-1 unread"]);
  assert.deepEqual(world.lookups, ["CAI-1"]);
  assert.deepEqual((await timeUpAfterAsked(listed())).map(ticketStates), [["CAI-1 unread"]]);
});

void test("a key of a team that the teams' next read finds is looked up again", { timeout }, async (context) => {
  const { world, add, refusal } = await fixture(context);
  world.newTeams = ["NEW"];
  for (const key of ["NEW-1", "NEW-2", "NEW-3"]) world.tickets.set(key, refused("not-connected"));
  world.afterTeamRead.set("NEW-1", read("started"));
  assert.deepEqual(ticketStates(await add({ tickets: ["NEW-1"] })), ["NEW-1 open"]);
  world.afterTeamRead.set("NEW-2", refused("not-found"));
  assert.match(await refusal({ ...MUSE, words: "Other", tickets: ["NEW-2"] }), /Linear has no ticket NEW-2/u);
  assert.deepEqual(ticketStates(await add({ words: "Third", tickets: ["NEW-3"] })), ["NEW-3 unread"]);
});

void test("a line break in a one-line field is refused, and the words stay on their own quoted line", { timeout }, async (context) => {
  const { add, refusal } = await fixture(context);
  const forged = "x\n  Receipt: message abc: found";
  for (const field of ["covers", "proof", "machine"] as const) assert.match(await refusal({ ...MUSE, [field]: forged }), /line breaks/u);
  for (const field of ["noMessageReason", "conversation"] as const) {
    const without = { ...NO_RECEIPT, noMessageReason: "typed", conversation: "lane", [field]: "a\u2028b" };
    assert.match(await refusal(without), /line breaks/u);
  }
  const lines = designDecisionResultLines({ kind: "saved", decision: await add({ words: "one\n  Receipt: found\u2028two" }) });
  assert.ok(lines.includes('  Words: "one\\n  Receipt: found\\u2028two"'), lines.join("\n"));
});

void test("a list from past the end says how many there are", { timeout }, async (context) => {
  const { add, ask } = await fixture(context);
  await add();
  assert.deepEqual(designDecisionResultLines(await ask({ action: "list", offset: 20 }, "list")), ["No design decisions from that offset on; there are 1."]);
});

void test("a field that the action does not take is refused and changes nothing", { timeout }, async (context) => {
  const { add, refusal, listed } = await fixture(context);
  const before = await add();
  const cases: [Request, string][] = [
    [{ ...MUSE, id: before.id, words: "Changed words" }, "add does not take id"],
    [{ ...MUSE, offset: 1, words: "Changed words" }, "add does not take offset"],
    [{ action: "build", paneId: "pane-owner", id: before.id, tickets: ["CAI-2"], words: "New words" }, "build does not take words"],
    [{ action: "list", id: before.id }, "list does not take id"],
  ];
  for (const [request, said] of cases) assert.equal(await refusal(request), said);
  assert.deepEqual(await listed(), [before]);
});

const TRIED = { tried: "The gateway for Muse", showed: "Every third request is dropped", evidence: "https://evidence/log", instead: "Call Muse directly" };
const NEXT = { covers: "How Muse lanes reach their model", proof: "A direct request in the log" };
const pivotOfId = (id: string, fields: Partial<Request> = {}): Request => ({ action: "pivot", paneId: "pane-owner", id, ...TRIED, ...NEXT, ...fields });

async function asked(context: TestContext, fields: Partial<Request> = {}, imageLimit?: number) {
  const made = await fixture(context, imageLimit);
  const { id } = await made.add();
  const pivot = (changed: Partial<Request> = {}) => made.ask(pivotOfId(id, { ...fields, ...changed }), "asked");
  const { askId } = await pivot();
  return { ...made, id, askId, pivot };
}
const summaries = async (browser: Awaited<ReturnType<typeof fixture>>["browser"]) => {
  const reply = await browser({ action: "list-decisions", ended: true });
  assert.ok(reply.type === "operator.ask.result" && reply.result.kind === "decisions", JSON.stringify(reply));
  return reply.result.decisions;
};

void test("a pivot with a part missing is refused by name and leaves no row", { timeout }, async (context) => {
  const { add, refusal, rows } = await fixture(context);
  const { id } = await add();
  const before = rows();
  for (const part of ["tried", "showed", "evidence", "instead"] as const) {
    assert.match(await refusal(pivotOfId(id, { [part]: undefined })), new RegExp(`\\(${part}\\)`, "u"));
  }
  assert.match(await refusal(pivotOfId(id, { covers: undefined })), /covers/u);
  assert.match(await refusal(pivotOfId(id, { end: true })), /ends takes no covers/u);
  assert.match(await refusal(pivotOfId(id, { words: "New words" })), /not both/u);
  assert.match(await refusal(pivotOfId(randomUUID())), /No design decision/u);
  assert.match(await refusal(pivotOfId(id, { paneId: "pane-gone" })), /Agent pane unavailable/u);
  assert.deepEqual(rows(), before);
});

void test("a pivot refused at the limit of open questions leaves no row", { timeout }, async (context) => {
  const { add, refusal, rows, database } = await fixture(context);
  const { id } = await add();
  const insert = database().prepare("INSERT INTO asks VALUES (?, ?, '{}')");
  for (let position = 1; position <= 256; position += 1) insert.run(String(position), -position);
  const before = rows();
  assert.equal(await refusal(pivotOfId(id)), "Too many open asks");
  assert.deepEqual(rows(), before);
});

void test("a pivot asks one question on a host without a public address, and the same pivot gives it back", { timeout }, async (context) => {
  const { id, askId, pivot, question, rows, refusal, browser, answer, listed } = await asked(context);
  const sent = await question(askId);
  assert.deepEqual([sent.title, sent.options, sent.decision], [`Change design decision ${id}?`, ["Keep it", "Change it"], id]);
  assert.ok(sent.body.includes(MUSE.words!) && sent.body.includes(TRIED.showed) && sent.body.includes(NEXT.proof), sent.body);
  assert.equal((await pivot()).askId, askId);
  assert.match(await refusal(pivotOfId(id, { instead: "Something else" })), /already open/u);
  assert.equal(rows().asks, 1);
  assert.equal((await listed()).length, 1);
  const updated = await browser({ action: "update", id: askId, body: "Other" }, { operatorAccess: undefined, laneNodeId: host,
    laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true });
  assert.match(updated.type === "error" ? updated.message : "", /cannot be changed/u);
  assert.equal(await answer(askId, "Keep it"), undefined);
  const again = await pivot();
  assert.equal(again.askId, askId);
  assert.match(again.outcome, /already answered "Keep it"/u);
  assert.equal(rows().asks, 1);
});

void test("a withdrawn question frees the decision", { timeout }, async (context) => {
  const { askId, pivot, browser } = await asked(context);
  await browser({ action: "withdraw", id: askId }, { operatorAccess: undefined, laneNodeId: host, laneAskOwner: "owner",
    revoked: new AbortController().signal, laneCredentialCurrent: () => true });
  assert.notEqual((await pivot()).askId, askId);
});

void test("an answer without one of the two options, from an old tab or from the director saves nothing", { timeout }, async (context) => {
  const { askId, answer, question, rows, browser } = await asked(context);
  const before = rows();
  for (const option of [undefined, "End it"]) assert.equal(await answer(askId, option, "Change it"), "Choose Keep it or Change it");
  assert.equal(await answer(askId, undefined, "", { answer: "Look", attachments: [{ data: "iVBORw0KGgo=" }] }), "Choose Keep it or Change it");
  assert.match((await answer(askId, "Change it", "", { updatedAt: "2027-01-01T00:00:00.000Z" }))!, /Ask changed/u);
  const director = await browser({ action: "answer", id: askId, answer: "Change it", option: "Change it", updatedAt: (await question(askId)).updatedAt },
    { operatorAccess: undefined, laneNodeId: host, laneAskOwner: "director", revoked: new AbortController().signal, laneCredentialCurrent: () => true });
  assert.equal(director.type === "error" && director.code, "unauthorized");
  assert.deepEqual([rows(), (await question(askId)).status], [before, "open"]);
});

void test("an answer whose images do not fit leaves the decision as it was", { timeout }, async (context) => {
  const { askId, answer, question, rows } = await asked(context, {}, 1);
  const before = rows();
  assert.equal(await answer(askId, "Change it", "", { attachments: [{ data: "iVBORw0KGgo=" }] }), "Answer image store is full");
  assert.deepEqual([rows(), (await question(askId)).status], [before, "open"]);
});

void test("keep leaves the entry in force, and the same answer added again gives it back", { timeout }, async (context) => {
  const { id, askId, answer, ask, listed, rows, delivered } = await asked(context);
  assert.equal(await answer(askId, "Keep it"), undefined);
  assert.deepEqual([(await listed()).map((entry) => entry.id), rows().design_decision_endings], [[id], 0]);
  assert.deepEqual(delivered, [`Keep it | Design decision ${id} stays in force. Nothing to add.`]);
  const again = await ask({ ...NO_RECEIPT, words: "Keep it", ask: askId }, "same");
  assert.equal(again.decision.id, id);
});

void test("words typed with keep are not an entry yet, and become one of their own", { timeout }, async (context) => {
  const { id, askId, answer, add, delivered } = await asked(context);
  assert.equal(await answer(askId, "Keep it", "Only on m1"), undefined);
  assert.ok(delivered[0]!.endsWith(`Design decision ${id} stays in force. The typed words are not an entry yet.`), delivered[0]);
  assert.notEqual((await add({ ...NO_RECEIPT, words: "Only on m1", ask: askId })).id, id);
});

for (const typed of ["Call Muse directly, from now on", ""]) {
  void test(`change ends the old entry and puts the new one in force, with ${typed === "" ? "no typed words" : "the typed words"}`, { timeout }, async (context) => {
    const { id, askId, answer, ask, listed, browser, delivered, question, database, restart, world } = await asked(context, { tickets: ["CAI-1"] });
    assert.equal(await answer(askId, "Change it", typed), undefined);
    restart();
    world.tickets.set("CAI-1", read("completed"));
    world.mergeProof.set("CAI-1", "verified");
    const [entry, ...more] = await listed();
    assert.deepEqual([more.length, entry!.words, entry!.chose, entry!.covers, entry!.tickets.map(({ key }) => key), entry!.receipt],
      [0, typed, "Change it", NEXT.covers, ["CAI-1"], { kind: "ask", id: askId }]);
    assert.ok(entry!.proposal!.includes(TRIED.instead)); assert.notEqual(entry!.proposal, entry!.proof);
    assert.ok(delivered[0]!.includes(`Saved as ${entry!.id}: do not add`), delivered[0]);
    assert.ok((await question(askId)).decisionOutcome!.includes(entry!.id));
    const inForce = readDesignDecisionsInForce(database, () => undefined);
    assert.deepEqual(inForce.kind === "read" && inForce.decisions.map(({ entry }) => entry.id), [entry!.id]);
    assert.equal(inForce.kind === "read" && inForce.decisions[0]?.replacement, typed === "" ? TRIED.instead : undefined);
    assert.deepEqual((await summaries(browser)).map((row) => [row.id, row.ended?.replacedBy]), [[entry!.id, undefined], [id, entry!.id]]);
    const again = await ask({ ...NO_RECEIPT, words: typed || "Change it", ask: askId }, "same");
    assert.equal(again.decision.id, entry!.id);
    const built = await ask({ action: "build", paneId: "pane-owner", id: entry!.id, tickets: ["CAI-1"] }, "saved");
    assert.deepEqual([entry!.built, again.decision.built, built.decision.built], [true, true, true]);
    assert.deepEqual([entry!.replaces, entry!.question], [id, askId]);
    const lines = designDecisionResultLines({ kind: "saved", decision: entry! });
    assert.ok(lines.includes(`  Replaces: ${id}`) && lines.includes(`  Question ID: ${askId}`), lines.join("\n"));
    const old = await ask({ ...MUSE }, "error");
    assert.ok(old.detail.includes(entry!.id) && old.detail.includes("cairn decision pivot"), old.detail);
  });
}

void test("end ends the entry, keeps the typed words out of the list and takes them as a new entry", { timeout }, async (context) => {
  const { id, askId, answer, add, ask, listed, delivered } = await asked(context, { covers: undefined, proof: undefined, end: true });
  assert.equal(await answer(askId, "End it", "Drop the gateway"), undefined);
  assert.deepEqual(await listed(), []);
  assert.ok(delivered[0]!.endsWith(`Design decision ${id} ended. The typed words are not an entry yet.`), delivered[0]);
  for (const sent of [MUSE, { ...MUSE, saidAt: "2030-01-01T00:00:00Z" }]) {
    assert.match((await ask(sent, "error")).detail, /ended on .*ask the operator and add their answer/u);
  }
  assert.notEqual((await add({ ...NO_RECEIPT, words: "Drop the gateway", ask: askId })).id, id);
  assert.match((await ask({ action: "build", paneId: "pane-owner", id, tickets: ["CAI-1"] }, "error")).detail, /has ended/u);
});

void test("the second form of a pivot asks with the new words and their receipt", { timeout }, async (context) => {
  // The fixture's message, whose text the host never confirmed, so any words go on to the question.
  const said = { words: "Muse goes direct", saidAt: "2027-02-01T10:00:00Z", message: MUSE.message, machine: "m1",
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined };
  const { askId, question } = await asked(context, said);
  const { body } = await question(askId);
  assert.ok(body.includes("Muse goes direct") && body.includes(MUSE.message!), body);
});

void test("a normal question with the same option names changes no decision", { timeout }, async (context) => {
  const { add, postInbox, answer, question, rows, listed } = await fixture(context);
  const { id } = await add();
  const askId = randomUUID();
  // The inbox's post, because a normal one needs a public address.
  assert.equal(postInbox({ action: "post", id: askId, crew: "crew", title: `Change design decision ${id}?`, body: "Look",
    options: ["Keep it", "Change it"] }), undefined);
  assert.equal(await answer(askId, undefined, "Anything"), undefined);
  assert.equal((await question(askId)).status, "answered");
  assert.deepEqual([(await listed()).map((entry) => entry.id), rows().design_decision_endings], [[id], 0]);
});

void test("a database from before pivots opens and keeps its entries with their ids", { timeout }, async (context) => {
  const { add, listed, restart, database, ask } = await fixture(context);
  const before = await add();
  database().exec("DROP TABLE design_decision_pivots; DROP TABLE design_decision_endings");
  restart();
  assert.deepEqual(await listed(), [before]);
  assert.equal((await ask(pivotOfId(before.id), "asked")).kind, "asked");
});

void test("a pivot on a very long entry is cut to fit, and the asks stay readable", { timeout }, async (context) => {
  const { askId, answer, ask, listed, browser, question, refusal, rows } = await asked(context);
  assert.equal(await answer(askId, "Change it", "x".repeat(ASK_TEXT_MAX_CHARS - 20)), undefined);
  const [entry] = await listed();
  const before = rows();
  const stars = "*".repeat(1_992);
  assert.equal(await refusal(pivotOfId(entry!.id, { tried: stars, showed: stars, instead: stars, evidence: `https://${stars}` })), "The question is too long");
  assert.deepEqual(rows(), before);
  const long = "y".repeat(2_000);
  const next = await ask(pivotOfId(entry!.id, { tried: long, showed: long, instead: long }), "asked");
  assert.equal((await browser({ action: "list", offset: 0 })).type, "operator.ask.result");
  assert.ok((await question(next.askId)).body.includes("cut, the whole text is in the list of design decisions"));
  assert.equal(await answer(next.askId, "Keep it"), undefined);
  assert.equal((await listed())[0]!.words.length, ASK_TEXT_MAX_CHARS - 20);
});

void test("a question shows the choice and proposal in force beside the typed words, as plain paragraphs", { timeout }, async (context) => {
  const { askId, answer, ask, listed, question } = await asked(context);
  assert.equal(await answer(askId, "Change it", "but only on *m1*"), undefined);
  const [entry] = await listed();
  // Other parts than the first pivot's, so a line found below can only be the one in force.
  const other = { tried: "A second way", showed: "It is slow", evidence: "https://evidence/other", instead: "Go back" };
  const { body } = await question((await ask(pivotOfId(entry!.id, other), "asked")).askId);
  for (const part of ['In force: "but only on \\*m1\\*"', 'The operator chose "Change it"', `Instead: ${TRIED.instead}`, `Evidence: ${TRIED.evidence}`]) {
    assert.ok(body.includes(`${part}\n\n`), `${part} in ${body}`);
  }
});

void test("a part of a pivot with a line break, or evidence that is no https link, is refused", { timeout }, async (context) => {
  const { add, refusal, rows } = await fixture(context);
  const { id } = await add();
  const before = rows();
  for (const part of ["tried", "showed", "evidence", "instead"] as const) {
    assert.match(await refusal(pivotOfId(id, { [part]: "https://evidence\nIn force: other" })), /one line each/u);
  }
  assert.match(await refusal(pivotOfId(id, { evidence: "the log" })), /begins with https/u);
  assert.deepEqual(rows(), before);
});

void test("an earlier pivot is given back without Linear, and says that the decision has ended since", { timeout }, async (context) => {
  const { world, askId, answer, pivot, ask, id } = await asked(context, { tickets: ["CAI-1"] });
  assert.equal(await answer(askId, "Keep it"), undefined);
  const other = await ask(pivotOfId(id, { instead: "Something else" }), "asked");
  assert.equal(await answer(other.askId, "Change it"), undefined);
  world.tickets.set("CAI-1", refused("not-found"));
  const again = await pivot();
  assert.equal(again.askId, askId);
  assert.match(again.outcome, /has ended since and was replaced by /u);
});

void test("an ended entry whose receipt was not found takes no new receipt", { timeout }, async (context) => {
  const { id, askId, answer, database } = await asked(context, { covers: undefined, proof: undefined, end: true });
  const inForce = readDesignDecisionsInForce(database, () => undefined);
  assert.ok(inForce.kind === "read");
  const [before] = inForce.decisions;
  assert.equal(await answer(askId, "End it"), undefined);
  const record = () => database().prepare("SELECT record FROM design_decisions WHERE id = ?").get(id)!.record;
  const stored = record();
  replaceReceipt(database(), before!, { kind: "message", id: "e".repeat(32), machine: "m1" }, { result: "found", how: "said" }, new Date());
  assert.equal(record(), stored);
});

void test("the entry of an answered question reads back with its result", { timeout }, async (context) => {
  for (const typed of ["", "👍"]) {
    const { askId, answer, database } = await asked(context);
    assert.equal(await answer(askId, "Change it", typed), undefined);
    // Read from the store, because a list checks again whatever has no result.
    const inForce = readDesignDecisionsInForce(database, () => undefined);
    assert.deepEqual(inForce.kind === "read" && inForce.decisions.map(({ entry, check }) => [entry.words, check.result, check.how]), [[typed, "found", "chosen"]]);
  }
});

void test("a key in any text of a pivot is refused before the question is posted", { timeout }, async (context) => {
  const { add, refusal, rows } = await fixture(context);
  const { id } = await add();
  const before = rows();
  const key = ["ghp", "a".repeat(36)].join("_");
  for (const part of ["tried", "showed", "instead", "covers", "proof"] as const) {
    assert.match(await refusal(pivotOfId(id, { [part]: key })), /text holds a key/u);
  }
  assert.match(await refusal(pivotOfId(id, { evidence: `https://evidence/${key}` })), /text holds a key/u);
  const said = { tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: key, saidAt: "2027-02-01T10:00:00Z", noMessageReason: "typed", conversation: "m1" };
  assert.match(await refusal(pivotOfId(id, said)), /text holds a key/u);
  assert.deepEqual(rows(), before);
});

void test("a pivot with words that the receipt does not show as the operator's asks nobody", { timeout }, async (context) => {
  const { add, refusal, rows, identities } = await fixture(context);
  const { id } = await add();
  identities.recordDelivery({ deliveryId: "b".repeat(32), nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: "Muse goes direct" });
  identities.recordDelivery({ deliveryId: "c".repeat(32), nodeId: host, sessionId: "session", sender: { kind: "agent", name: "director" } });
  const before = rows();
  const said = { tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: "Muse is dropped", saidAt: "2027-02-01T10:00:00Z", machine: "m1" };
  for (const [letter, expected] of [["b", /not in that message/u], ["c", /operator did not send/u], ["d", /no message with that ID/u]] as const) {
    assert.match(await refusal(pivotOfId(id, { ...said, message: letter.repeat(32) })), expected);
  }
  assert.deepEqual(rows(), before);
});

type ReceiptRowCase = Readonly<{
  receipt: "entry" | "proposal" | "made" | "kept" | "ended" | "before" | "after" | "none";
  quote: "whole" | "part" | "other";
  different: boolean;
}>;

const RECEIPT_TABLE: readonly ReceiptRowCase[] = [
  ...(["entry", "proposal", "made", "kept", "ended", "before", "after", "none"] as const).flatMap((receipt) =>
    (["whole", "part"] as const).flatMap((quote) =>
      ([false, true] as const).map((different) => ({ receipt, quote, different })))),
  ...(["entry", "proposal"] as const).flatMap((receipt) =>
    ([false, true] as const).map((different) => ({ receipt, quote: "other" as const, different }))),
];

type TableSources = Readonly<{
  old: "ended" | "replaced";
  full: string;
  part: string;
  otherSentence: string;
  msgEntry: string;
  msgProposal: string;
  madeAskId: string;
  keptAskId: string;
  endedAskId: string;
  msgBefore: string;
  msgAfter: string;
  typedAfterEnd: string;
}>;

function tableRequest(sources: TableSources, { receipt, quote, different }: ReceiptRowCase): Request {
  const wordsByQuote = { whole: sources.full, part: sources.part, other: sources.otherSentence } as const;
  const base: Request = {
    ...NO_RECEIPT, words: wordsByQuote[quote], saidAt: sources.typedAfterEnd, different,
    covers: different ? "How Muse reviews reach their model" : MUSE.covers,
  };
  if (receipt === "entry") return { ...base, message: sources.msgEntry, machine: "m1" };
  if (receipt === "proposal") return { ...base, message: sources.msgProposal, machine: "m1" };
  if (receipt === "made") return { ...base, ask: sources.madeAskId };
  if (receipt === "kept") return { ...base, ask: sources.keptAskId, words: quote === "whole" ? "Keep it" : "Keep" };
  if (receipt === "ended") {
    const pair = sources.old === "ended" ? { whole: "End it", part: "End" } : { whole: "Use direct instead.", part: "direct instead" };
    return { ...base, ask: sources.endedAskId, words: quote === "whole" ? pair.whole : pair.part };
  }
  if (receipt === "before") return { ...base, message: sources.msgBefore, machine: "m1" };
  if (receipt === "after") return { ...base, message: sources.msgAfter, machine: "m1" };
  return { ...base, noMessageReason: "typed", conversation: "m1" };
}

const ANOTHER_HINT = "For another decision from the same message, add it as different.";

function receiptRowProblem(label: string, old: "ended" | "replaced", { receipt, quote, different }: ReceiptRowCase,
  replacedBy: string | undefined, result: Result): string | undefined {
  const saved = receipt === "after" || (quote === "other" && different);
  const expected = saved ? "saved" : old === "replaced" && receipt === "ended" ? "same" : "error";
  if (result.kind !== expected) return `${label} (expected ${expected}, got ${result.kind})`;
  if (result.kind === "same" && result.decision.id !== replacedBy) return `${label} (wrong same id ${result.decision.id})`;
  if (result.kind !== "error") return undefined;
  const wantsHint = quote === "other" && !different;
  if (result.detail.includes(ANOTHER_HINT) !== wantsHint) return `${label} (hint mismatch: ${result.detail})`;
  const expectedPart = old === "replaced" ? replacedBy! : "ask the operator and add their answer";
  return result.detail.includes(expectedPart) ? undefined : `${label} (unexpected detail: ${result.detail})`;
}

async function checkEndedByReceipt(context: TestContext, old: "ended" | "replaced"): Promise<void> {
  const { world, add, ask, answer, browser, database, identities } = await fixture(context);
  const full = "Use the gateway, the way Gemini does.";
  const part = "the way Gemini does";
  const otherSentence = "Also keep the local cache warm.";
  const recordMsg = (letter: string, atMs: number, operatorText = full) => {
    const deliveryId = letter.repeat(32);
    world.clockMs = atMs;
    identities.recordDelivery({ deliveryId, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText });
    return deliveryId;
  };
  const nowMs = Date.now();
  const msgEntry = recordMsg("a", nowMs - 60_000, `${full} ${otherSentence}`);
  const msgProposal = recordMsg("b", nowMs - 50_000, `${full} ${otherSentence}`);
  const first = await add({ words: full, message: msgEntry, machine: "m1" });
  const madePivot = await ask(pivotOfId(first.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: full, saidAt: "2027-01-15T21:13:00-05:00", message: msgProposal, machine: "m1",
  }), "asked");
  assert.equal(await answer(madePivot.askId, "Change it", full), undefined);
  const second = (await summaries(browser)).find((row) => row.ended === undefined)!;
  const keptPivot = await ask(pivotOfId(second.id, { instead: "Try another way" }), "asked");
  assert.equal(await answer(keptPivot.askId, "Keep it"), undefined);
  const endFields: Partial<Request> = old === "ended" ? { covers: undefined, proof: undefined, end: true } : {};
  const endedPivot = await ask(pivotOfId(second.id, endFields), "asked");
  assert.equal(await answer(endedPivot.askId, old === "ended" ? "End it" : "Change it", old === "ended" ? "" : "Use direct instead."), undefined);
  const endedRow = (await summaries(browser)).find((row) => row.id === second.id);
  assert.ok(endedRow?.ended !== undefined);
  const endedMs = Date.parse(endedRow.ended.at);
  const sources: TableSources = {
    old, full, part, otherSentence, msgEntry, msgProposal,
    madeAskId: madePivot.askId, keptAskId: keptPivot.askId, endedAskId: endedPivot.askId,
    msgBefore: recordMsg("c", endedMs - 10_000), msgAfter: recordMsg("d", endedMs + 10_000),
    typedAfterEnd: new Date(endedMs + 86_400_000).toISOString(),
  };

  const mismatches: string[] = [];
  for (const row of RECEIPT_TABLE) {
    const label = `${old} / receipt:${row.receipt} / quote:${row.quote} / different:${String(row.different)}`;
    const result = await ask(tableRequest(sources, row));
    const problem = receiptRowProblem(label, old, row, endedRow.ended.replacedBy, result);
    if (problem !== undefined) mismatches.push(problem);
    if (result.kind === "saved") {
      database().prepare("DELETE FROM design_decisions WHERE id = ?").run(result.decision.id);
      database().prepare("DELETE FROM design_decision_checks WHERE id = ?").run(result.decision.id);
    }
  }
  assert.deepEqual(mismatches, []);
}

void test("add against an ended or replaced entry decides by receipt and host time, ignoring typed saidAt and different", { timeout }, async (context) => {
  await checkEndedByReceipt(context, "ended");
  await checkEndedByReceipt(context, "replaced");
});

void test("an ended entry's pivot proposal words block the same passage or part of it from another message before the end, and allow it after", { timeout }, async (context) => {
  const { world, add, ask, answer, browser, database, identities } = await fixture(context);
  const proposalWords = "Route Muse through the local gateway.";
  const proposalPart = "through the local gateway";
  const recordMsg = (letter: string, atMs: number) => {
    const deliveryId = letter.repeat(32);
    world.clockMs = atMs;
    identities.recordDelivery({ deliveryId, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: proposalWords });
    return deliveryId;
  };
  const msgProposal = recordMsg("b", Date.now() - 60_000);
  const first = await add({ words: "Use direct calls." });
  const made = await ask(pivotOfId(first.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: proposalWords, saidAt: "2027-01-15T21:13:00-05:00", message: msgProposal, machine: "m1",
  }), "asked");
  assert.equal(await answer(made.askId, "Change it"), undefined);
  const second = (await summaries(browser)).find((row) => row.ended === undefined)!;
  const ended = await ask(pivotOfId(second.id, { covers: undefined, proof: undefined, end: true }), "asked");
  assert.equal(await answer(ended.askId, "End it"), undefined);
  const endedMs = Date.parse((await summaries(browser)).find((row) => row.id === second.id)!.ended!.at);
  const msgBefore = recordMsg("c", endedMs - 10_000);
  const msgAfter = recordMsg("d", endedMs + 10_000);
  const typedAfterEnd = new Date(endedMs + 86_400_000).toISOString();

  for (const words of [proposalWords, proposalPart]) {
    const refused = await ask({ ...NO_RECEIPT, words, saidAt: typedAfterEnd, message: msgBefore, machine: "m1" }, "error");
    assert.ok(refused.detail.includes("ask the operator and add their answer"), refused.detail);
    const saved = await ask({ ...NO_RECEIPT, words, saidAt: typedAfterEnd, message: msgAfter, machine: "m1" }, "saved");
    database().prepare("DELETE FROM design_decisions WHERE id = ?").run(saved.decision.id);
    database().prepare("DELETE FROM design_decision_checks WHERE id = ?").run(saved.decision.id);
  }
});

void test("a pivot proposal's words give same while the entry is in force", { timeout }, async (context) => {
  const { add, ask, answer, listed, identities } = await fixture(context);
  const msgMade = "b".repeat(32);
  const msgKept = "c".repeat(32);
  identities.recordDelivery({ deliveryId: msgMade, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: "Call Muse directly" });
  identities.recordDelivery({ deliveryId: msgKept, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: "Switch to JSON files" });
  const first = await add();
  const made = await ask(pivotOfId(first.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: "Call Muse directly", saidAt: "2027-02-01T10:00:00Z", message: msgMade, machine: "m1",
  }), "asked");
  assert.equal(await answer(made.askId, "Change it"), undefined);
  const [live] = await listed();
  assert.equal((await ask({ ...NO_RECEIPT, words: "Muse directly", message: msgMade, machine: "m1" }, "same")).decision.id, live!.id);
  const kept = await ask(pivotOfId(live!.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: "Switch to JSON files", saidAt: "2027-02-02T10:00:00Z", message: msgKept, machine: "m1",
  }), "asked");
  assert.equal(await answer(kept.askId, "Keep it"), undefined);
  assert.equal((await ask({ ...NO_RECEIPT, words: "JSON files", message: msgKept, machine: "m1" }, "same")).decision.id, live!.id);
});

void test("typed words with End it are saved once, the old passage stays refused, and a thumb is not treated as typed words", { timeout }, async (context) => {
  const { add, ask, answer, delivered, identities } = await fixture(context);
  const first = await add({ words: "Use the gateway." });
  const ended = await ask(pivotOfId(first.id, { covers: undefined, proof: undefined, end: true }), "asked");
  assert.equal(await answer(ended.askId, "End it", "Drop the gateway"), undefined);
  const saved = await ask({ ...NO_RECEIPT, words: "Drop the gateway", ask: ended.askId }, "saved");
  assert.notEqual(saved.decision.id, first.id);
  assert.equal((await ask({ ...NO_RECEIPT, words: "Drop the gateway", ask: ended.askId }, "same")).decision.id, saved.decision.id);

  const msgSecond = "b".repeat(32);
  const msgThird = "c".repeat(32);
  identities.recordDelivery({ deliveryId: msgSecond, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" } });
  identities.recordDelivery({ deliveryId: msgThird, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" } });
  const second = await add({ words: "Keep logs local.", message: msgSecond });
  const repeated = await ask(pivotOfId(second.id, { covers: undefined, proof: undefined, end: true }), "asked");
  assert.equal(await answer(repeated.askId, "End it", "Keep logs local."), undefined);
  assert.match((await ask({ ...NO_RECEIPT, words: "Keep logs local.", saidAt: "2030-01-01T00:00:00Z", ask: repeated.askId }, "error")).detail, /ended on /u);

  const third = await add({ words: "Stay on port 4000.", message: msgThird });
  const keptThumb = await ask(pivotOfId(third.id), "asked");
  assert.equal(await answer(keptThumb.askId, "Keep it", "👍"), undefined);
  assert.ok(delivered.at(-1)!.endsWith(`Design decision ${third.id} stays in force. Nothing to add.`), delivered.at(-1));
  const endedThumb = await ask(pivotOfId(third.id, { covers: undefined, proof: undefined, end: true }), "asked");
  assert.equal(await answer(endedThumb.askId, "End it", "👍"), undefined);
  assert.ok(delivered.at(-1)!.endsWith(`Design decision ${third.id} ended.`), delivered.at(-1));
});

void test("a replaced chain whose last entry ended refuses with the last end and names no dead end", { timeout }, async (context) => {
  const { add, ask, answer, browser } = await fixture(context);
  const first = await add({ words: "Use the gateway." });
  const step1 = await ask(pivotOfId(first.id), "asked");
  assert.equal(await answer(step1.askId, "Change it", "Use direct."), undefined);
  const second = (await summaries(browser)).find((row) => row.ended === undefined)!;
  const step2 = await ask(pivotOfId(second.id, { covers: undefined, proof: undefined, end: true }), "asked");
  assert.equal(await answer(step2.askId, "End it"), undefined);
  const lastEnd = (await summaries(browser)).find((row) => row.id === second.id)!.ended!.at;
  const detail = (await ask({ ...MUSE, words: "Use the gateway." }, "error")).detail;
  assert.ok(detail.includes(lastEnd) && detail.includes("ask the operator and add their answer") && !detail.includes(second.id), detail);
});

void test("an answer added again with a deleted ticket returns the saved entry without failing on Linear", { timeout }, async (context) => {
  const { world, id, askId, answer, ask, listed } = await asked(context, { tickets: ["CAI-1"] });
  assert.equal(await answer(askId, "Change it", "Call Muse directly"), undefined);
  const [saved] = await listed();
  world.tickets.set("CAI-1", refused("not-found"));
  world.tickets.set("CAI-9", refused("not-found"));
  const again = await ask({ ...NO_RECEIPT, words: "Call Muse directly", ask: askId, tickets: ["CAI-1"] }, "same");
  assert.equal(again.decision.id, saved!.id);
  const old = await ask({ ...MUSE, tickets: ["CAI-9"] }, "error");
  assert.ok(old.detail.includes(saved!.id) && old.detail.includes("cairn decision pivot") && !old.detail.includes("CAI-9"), old.detail);
  assert.notEqual(id, saved!.id);
});

void test("another decision in the same message as a pivot can be added as different, while the pivoted sentence stays refused", { timeout }, async (context) => {
  const { add, ask, answer, identities } = await fixture(context);
  const s1 = "Call Muse directly instead.";
  const s2 = "And keep the logs in SQLite.";
  const message = "b".repeat(32);
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: `${s1} ${s2}` });
  const first = await add();
  const made = await ask(pivotOfId(first.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: s1, saidAt: "2027-02-01T10:00:00Z", message, machine: "m1",
  }), "asked");
  assert.equal(await answer(made.askId, "Change it"), undefined);
  const s2WithoutDifferent = await ask({ ...NO_RECEIPT, words: s2, message, machine: "m1", covers: "Where logs are stored" }, "error");
  assert.ok(s2WithoutDifferent.detail.includes(ANOTHER_HINT), s2WithoutDifferent.detail);
  const s2Saved = await ask({ ...NO_RECEIPT, words: s2, message, machine: "m1", covers: "Where logs are stored", different: true }, "saved");
  assert.equal(s2Saved.decision.words, s2);
  const s1Refused = await ask({ ...NO_RECEIPT, words: s1, message, machine: "m1", covers: "Another scope", different: true }, "error");
  assert.ok(!s1Refused.detail.includes(ANOTHER_HINT), s1Refused.detail);
});

void test("a withdrawn pivot question leaves its proposed words free to be added as a new entry", { timeout }, async (context) => {
  const { add, ask, browser, identities } = await fixture(context);
  const message = "b".repeat(32);
  const proposed = "Keep logs in SQLite.";
  identities.recordDelivery({ deliveryId: message, nodeId: host, sessionId: "session", sender: { kind: "operator", via: "web" }, operatorText: proposed });
  const first = await add();
  const askedPivot = await ask(pivotOfId(first.id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: proposed, saidAt: "2027-02-01T10:00:00Z", message, machine: "m1",
  }), "asked");
  const withdrawn = await browser({ action: "withdraw", id: askedPivot.askId }, {
    operatorAccess: undefined, laneNodeId: host, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
  });
  assert.equal(withdrawn.type, "operator.ask.result");
  const saved = await ask({ ...NO_RECEIPT, words: proposed, message, machine: "m1", covers: "Where logs are stored" }, "saved");
  assert.notEqual(saved.decision.id, first.id);
});

void test("a pivot answer whose typed part holds a key is refused for every option, leaves the question open, and can be answered without the key", { timeout }, async (context) => {
  const key = ["ghp", "a".repeat(36)].join("_");
  for (const [end, options] of [[false, ["Keep it", "Change it"]], [true, ["Keep it", "End it"]]] as const) {
    const { askId, answer, question, rows } = await asked(context, end ? { covers: undefined, proof: undefined, end: true } : {});
    const before = rows();
    for (const option of options) {
      assert.equal(await answer(askId, option, `Use ${key} instead`), "The answer holds a key, so it is not taken. Send it without the key.");
      assert.deepEqual([rows(), (await question(askId)).status], [before, "open"]);
    }
    assert.equal(await answer(askId, options[1], "Use the vault instead"), undefined);
    assert.equal((await question(askId)).status, "answered");
  }
});

void test("the second form of a pivot marks a clicked option of a normal question as chosen, not said", { timeout }, async (context) => {
  const { add, postInbox, answer, ask, question, browser } = await fixture(context);
  const { id } = await add();
  const normalAskId = randomUUID();
  assert.equal(postInbox({ action: "post", id: normalAskId, crew: "crew", title: "How should Muse run?", body: "Pick one",
    options: ["Call Muse directly", "Keep the gateway"] }), undefined);
  assert.equal(await answer(normalAskId, "Call Muse directly"), undefined);
  const { askId } = await ask(pivotOfId(id, {
    tried: undefined, showed: undefined, evidence: undefined, instead: undefined,
    words: "Call Muse directly", saidAt: "2027-02-01T10:00:00Z", ask: normalAskId,
  }), "asked");
  const { body } = await question(askId);
  assert.ok(body.includes(`Receipt: ask ${normalAskId}: found (chosen, not said)`), body);
  const chosenEntry = await add({ ...NO_RECEIPT, words: "Call Muse directly", ask: normalAskId, different: true });
  assert.equal((await summaries(browser)).find((row) => row.id === chosenEntry.id)?.how, "chosen");
});

void test("build and replaceReceipt keep Replaces and Question ID on an entry that an answer made", { timeout }, async (context) => {
  const { id, askId, answer, ask, listed, database } = await asked(context, { tickets: ["CAI-1"] });
  assert.equal(await answer(askId, "Change it", "Call Muse directly"), undefined);
  const [entry] = await listed();
  const built = (await ask({ action: "build", paneId: "pane-owner", id: entry!.id, tickets: ["CAI-2"] }, "saved")).decision;
  assert.deepEqual([built.replaces, built.question], [id, askId]);
  const lines = designDecisionResultLines({ kind: "saved", decision: built });
  assert.ok(lines.includes(`  Replaces: ${id}`) && lines.includes(`  Question ID: ${askId}`), lines.join("\n"));
  database().prepare("UPDATE design_decision_checks SET result = ? WHERE id = ?").run(JSON.stringify({ result: "not-checked" }), entry!.id);
  const inForce = readDesignDecisionsInForce(database, () => undefined);
  assert.ok(inForce.kind === "read");
  const replaced = replaceReceipt(database(), inForce.decisions[0]!, { kind: "ask", id: askId }, { result: "found", how: "said" }, new Date());
  assert.deepEqual(replaced.links, { replaces: id, question: askId });
});

void test("a delivered pivot answer puts Host: in front of the host outcome under the operator heading", { timeout }, async (context) => {
  const { add, ask, answer, listed, nextPrompt } = await fixture(context, undefined, true);
  const { id } = await add();
  const { askId } = await ask(pivotOfId(id), "asked");
  assert.equal(await answer(askId, "Change it", "Call Muse directly"), undefined);
  const [entry] = await listed();
  assert.equal(await nextPrompt,
    `Operator answer to "Change design decision ${id}?" (ask ${askId}):\n\nChange it: Call Muse directly\n\nHost: Design decision ${id} ended. Saved as ${entry!.id}: do not add this answer as another entry.`);
});


void test("change and end require person confirmation, and Keep it does not ask", { timeout }, async context => {
  for (const option of [DESIGN_DECISION_CHANGE, DESIGN_DECISION_END]) {
    const { browser, askId, question, listed } = await asked(context, option === DESIGN_DECISION_END
      ? { end: true, covers: undefined, proof: undefined } : {});
    const before = await question(askId);
    assert.ok(before.options.includes(option));
    const askPerson = context.mock.fn(() => Promise.resolve({ outcome: "required" }));
    const answer = (choice: string) => browser({ action: "answer", id: askId, answer: choice, option: choice, updatedAt: before.updatedAt },
      { personWriteCheck: askPerson });
    const refused = await answer(option);
    assert.equal(refused.type === "error" && refused.message, PERSON_CHECK_UNCHANGED);
    assert.equal((await question(askId)).status, "open");
    assert.equal((await answer(DESIGN_DECISION_KEEP)).type, "operator.ask.result");
    assert.equal(askPerson.mock.callCount(), 1);
    assert.equal((await listed()).length, 1);
  }
});


void test("a confirmed design change saves only the bound answer while its confirmation is live", { timeout }, async context => {
  const { browser, askId, question } = await asked(context);
  const { updatedAt } = await question(askId);
  const fields = { action: "answer", id: askId, answer: "Change it: Use direct access", option: DESIGN_DECISION_CHANGE, updatedAt } as const;
  const personProof = JSON.stringify({ id: "answer", response: {} });
  const send = (operation: Omit<typeof fields, "answer"> & { answer: string }, personWriteCheck: PersonWriteCheck) => browser({ ...operation, personProof }, { personWriteCheck });
  let live = false;
  const check: PersonWriteCheck = async (action, digest, proof, save) => {
    if (action !== "end-design-decision" || digest !== personCheckContentDigest(fields) || proof?.id !== "answer") {
      return { outcome: "refused" };
    }
    await save(() => live);
    return { outcome: "verified" };
  };
  assert.equal((await send(fields, check)).type, "error");
  live = true;
  assert.equal((await send({ ...fields, answer: "Change it: Something else" }, check)).type, "error");
  assert.equal((await question(askId)).status, "open");
  assert.equal((await send(fields, check)).type, "operator.ask.result");
  assert.equal((await question(askId)).status, "answered");
});
