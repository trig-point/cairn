import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  DIRECTOR_INBOX_MAX_UNREAD_BYTES, DIRECTOR_INBOX_MAX_UNREAD_ENTRIES, parseServerMessage,
  type DirectorInboxRequestMessage, type DirectorInboxResultMessage, type HostInboxBox,
} from "@cairn/contract";
import { directorInboxDisposition, type HostInboxOwner } from "../src/director-inbox.ts";
import { orchestratorWakeRecipients } from "../src/agent-message.ts";
import { directorInboxWake, GATHER_MS, REMIND_MS, WAKE_INTERVAL_MS, WAKE_TEXT } from "../src/director-inbox-wake.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { harnessSuccessors } from "../src/harness-successors.ts";
import { SessionInputHandler, type DaemonInputPort } from "../src/input/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { directorNoticeTarget } from "../src/operator-ask-delivery.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { agentList, rawAgent, ScriptedFeedSource } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";

const node = "test-host";
const director = { kind: "session", node, value: JSON.stringify(["claude", "session-director"]) } as const;
const successor = { kind: "session", node, value: JSON.stringify(["claude", "session-other"]) } as const;
const poster = { kind: "session", node, value: JSON.stringify(["claude", "session-orch"]) } as const;
const cairnPoster = { kind: "cairn", node, value: "orch-cairn-id" } as const;
const cairnSuccessor = { kind: "cairn", node, value: "successor-cairn-id" } as const;
const start = Date.parse("2026-12-17T14:00:00.000Z");
type Operation = DirectorInboxRequestMessage["operation"];
type Result = DirectorInboxResultMessage["result"];
type Port = Parameters<DaemonInputPort["submitPrompt"]>;
type Send = (validator: Port[3], late?: Port[4]) => Promise<void>;
const written: Send = validator => { validator.onWriteSent?.(); return Promise.resolve(); };
const refusedByConnector: Send = () => Promise.reject(Object.assign(new Error("the input line holds a draft"), { nothingTyped: true }));
const brokeAfterSending: Send = validator => { validator.onWriteSent?.(); return Promise.reject(new Error("socket closed")); };
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve)); };

function fakeClock(initial: number) {
  let clock = initial;
  const timers = new Set<{ at: number; callback: () => void }>();
  const timer = (callback: () => void, delayMs: number) => {
    const armed = { at: clock + delayMs, callback };
    timers.add(armed);
    return () => { timers.delete(armed); };
  };
  async function advance(milliseconds: number): Promise<void> {
    const end = clock + milliseconds;
    await settle();
    for (;;) {
      const next = [...timers].filter(armed => armed.at <= end).sort((left, right) => left.at - right.at)[0];
      if (next === undefined) break;
      timers.delete(next);
      clock = next.at;
      next.callback();
      await settle();
    }
    clock = end;
  }
  return { now: () => clock, step: (ms: number) => { clock += ms; }, timer, advance };
}

async function fixture(context: TestContext, enableOrchestrator = false) {
  const directory = await mkdtemp(join(tmpdir(), "director-wake-"));
  const source = new ScriptedFeedSource(node);
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: timeout });
  source.open(1);
  let boundSuccessor = false;
  const status = (agentStatus: "idle" | "working" | "blocked", other: "idle" | "working" = "idle", orch: "idle" | "working" = "idle") => {
    source.emit(agentList([rawAgent("orch", { agent_status: orch }), rawAgent("director", { agent_status: agentStatus }),
      rawAgent("other", { agent_status: other, ...(boundSuccessor ? { cairn_agent_id: cairnSuccessor.value, cairn_agent_id_status: "bound" } : {}) })]));
  };
  status("idle");
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  const successors = harnessSuccessors(asks.openDatabase);
  asks.openDatabase()!.prepare("INSERT INTO director_designation VALUES (1, ?)")
    .run(JSON.stringify({ ref: director, label: null, updatedAt: new Date(start).toISOString() }));
  const identities = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: asks.readDirectorDesignation });
  identities.setRole(poster, "orchestrator");
  identities.setRole(successor, "orchestrator");

  const schedule = fakeClock(start);
  const timer = schedule.timer;
  const advance = schedule.advance;

  const registry = new LeaseRegistry({ ttlMs: timeout });
  let claims = 0;
  let wakeReads = 0;
  const port = { send: written, screen: "", connected: true, question: false, failLook: false, onScreenRead: undefined as (() => void) | undefined };
  const orchestrator = { capable: true, supported: true, fault: false, discoveryFault: false, hidden: false, cairnRef: false,
    realDiscovery: false, changed: () => {}, checks: [] as unknown[] };
  let directorChanged: () => void = () => undefined;
  function designate(ref: typeof director | typeof successor): void {
    asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?")
      .run(JSON.stringify({ ref, label: null, updatedAt: new Date(schedule.now()).toISOString() }));
    directorChanged();
  }
  const typed: { at: number; text: string; options: Port[6] }[] = [];
  const failures: unknown[] = [];
  const inboxPath = join(directory, "inbox.sqlite");
  function open() {
    const input = new SessionInputHandler({
      leases: registry, occurrenceLocator: feed,
      locator: { locate: (nodeId, sessionId) => feed.locateSession(nodeId, sessionId) },
      port: {
        submitPrompt: async (...[, , text, validator, late, , options]: Port) => {
          assert.equal(validator.admit().kind, "ok");
          await port.send(validator, late);
          typed.push({ at: schedule.now() - start, text, options });
        },
      } as Partial<DaemonInputPort> as DaemonInputPort,
      promptSender: {
        mintDeliveryId: () => randomUUID().replaceAll("-", ""),
        recordDelivery: delivery => delivery.sender.kind === "automation" ? "failed" : identities.recordDelivery(delivery),
        recordImages: () => false,
        deleteDelivery: deliveryId => identities.deleteDelivery(deliveryId),
      },
      observer: { readRecent: () => Promise.resolve("") },
      readScreen: () => {
        const meanwhile = port.onScreenRead;
        port.onScreenRead = undefined;
        meanwhile?.();
        return Promise.resolve(port.screen);
      },
      occupiedLineReason: screen => screen === "" ? undefined : screen,
      deliveryTimeoutMs: timeout, pollIntervalMs: 1, observationLines: 40,
    });
    const inbox = directorInboxDisposition({ path: inboxPath, hosted: true, feed, identities, asks,
      inboxPredecessors: successors.inboxPredecessors,
      crewFor: () => undefined, now: () => new Date(schedule.now()), onError: error => { failures.push(error); } });
    const discover = () => orchestratorWakeRecipients({ feed, director: asks.readDirectorDesignation,
      machines: () => [node], savedRole: ref => identities.roleForRef(ref), hidden: () => false, inbox,
      diagnostics: error => { failures.push(error); }, successor: successors.successor }, identities);
    const wake = directorInboxWake({
      predecessors: successors.predecessors,
      ...(enableOrchestrator ? { orchestrators: {
        inbox: { ...inbox.hostInbox, openEntriesForWake: (owner: HostInboxOwner) => {
          if (orchestrator.fault) throw new Error("corrupt inbox");
          return inbox.hostInbox.openEntriesForWake(owner);
        } },
        recipients: () => {
          if (orchestrator.discoveryFault) throw new Error("Recipient discovery failed");
          if (orchestrator.realDiscovery) return discover();
          return [poster, successor].flatMap(ref => {
            if (ref === poster && orchestrator.hidden) return [];
            const owner = ref === poster && orchestrator.cairnRef ? { ref: cairnPoster, provenAlias: poster } : { ref };
            return [{ ...owner, target: () => directorNoticeTarget(feed, { ref, label: null, updatedAt: new Date(start).toISOString() }) }];
          });
        },
        onChange: listener => { orchestrator.changed = listener; return () => {}; },
        requireIdleComposerFor: () => orchestrator.capable,
      } } : {}),
      inbox: { ...inbox, openEntries: ref => {
        wakeReads += 1;
        if (port.failLook || orchestrator.fault) { port.failLook = false; throw new Error("store busy"); }
        return inbox.openEntries(ref);
      } },
      asks: { onDirectorChange: listener => { directorChanged = listener; return () => undefined; },
        readDirectorDesignation: () => { wakeReads += 1; return asks.readDirectorDesignation(); } },
      feed: {
        getRoster: options => feed.getRoster(options).map(frame => ({ ...frame, message: { ...frame.message,
          state: port.question ? "question" as const : frame.message.state,
          agentKind: !orchestrator.supported && frame.message.paneId === "pane-orch" ? "other" : frame.message.agentKind,
        } })),
        locateOccurrence: (...args) => feed.locateOccurrence(...args), rosterGenerationFor: nodeId => feed.rosterGenerationFor(nodeId),
        subscribe: listener => feed.subscribe(listener), onRosterComplete: listener => feed.onRosterComplete(listener),
      },
      director: () => { wakeReads += 1; return directorNoticeTarget(feed, asks.readDirectorDesignation()); },
      authority: { holderOf: () => undefined, onFenceAcknowledged: () => () => undefined,
        controlReadiness: () => ({ leg: undefined, acknowledgedFence: 1, daemonGeneration: 1 }) },
      isConnected: () => port.connected, holdsOperatorView: () => false,
      leases: { claim: (...args) => { claims += 1; return registry.claim(...args); }, release: (...args) => registry.release(...args) },
      input: { handleClientMessage: input.handleClientMessage.bind(input), occupiedLine: (target, guard) => {
        const isReplacement = target.sessionId === "session-other" && orchestrator.realDiscovery;
        if (target.sessionId !== "session-orch" && !isReplacement) return input.occupiedLine(target, guard);
        orchestrator.checks.push(guard);
        const meanwhile = port.onScreenRead;
        port.onScreenRead = undefined;
        meanwhile?.();
        return Promise.resolve(undefined);
      } }, sendLimitMs: timeout, now: schedule.now, timer, diagnostics: error => { failures.push(error); },
    });
    return { inbox, wake, discover, close: () => { wake.close(); inbox.close(); } };
  }
  let instance = open();
  context.after(async () => {
    instance.close();
    feed.close();
    identities.close();
    asks.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function request<Kind extends Result["kind"]>(operation: Operation, kind: Kind, pane = "director") {
    const replies: unknown[] = [];
    const caller: RouterHandlerContext = {
      ownerId: pane, laneNodeId: node, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
      socketOpen: () => true, nodeIdDefault: node, version: 1, peerCapabilities: [],
      send: message => { replies.push(message); }, sendWithCompletion: () => Promise.resolve(), terminate: reason => assert.fail(reason),
    };
    await instance.inbox.handle({ type: "director.inbox.request", requestId: randomUUID(), paneId: `pane-${pane}`, operation }, caller);
    const reply = parseServerMessage(replies[0]);
    if (reply.type !== "director.inbox.result" || reply.result.kind !== kind) assert.fail(JSON.stringify(reply));
    await settle();
    return reply.result as Extract<Result, { kind: Kind }>;
  }
  const post = async (need = "Select a release") => (await request({ action: "post", id: randomUUID(),
    body: { kind: "decision", ticket: "CAI-7345", need, evidence: "#1", options: ["Ship"] } }, "entry", "orch")).entry;
  const read = () => request({ action: "read" }, "unread");
  const stored = () => {
    const database = new DatabaseSync(inboxPath);
    try { return database.prepare("SELECT record FROM entries ORDER BY sequence").all().map(row => JSON.parse(String(row.record)) as { id: string; readAt?: string; wakeProblem?: string }); }
    finally { database.close(); }
  };
  const host = () => instance.inbox.hostInbox;
  const owner = { ref: poster };
  const mail = (box: HostInboxBox, question = false, urgent?: { kind: "live-fault"; reason: string }, recipient: HostInboxOwner = owner) => {
    const result = host().send(recipient, { id: randomUUID(), senderRef: successor, text: "New mail", written: "test", question, ...(urgent && { urgent }) },
      { box, priority: "normal", senderName: "Other", senderMachine: node, ...(urgent && { senderRole: "director", senderRelation: "your" }) });
    assert.equal(result.kind, "committed");
    orchestrator.changed();
    return result.receipt.entryId;
  };
  const notice = (sequence: number, subjectLaneRef = successor) => {
    const completionIdentity = { generation: 1, sequence };
    assert.equal(host().upsertNotice(owner, { subjectLaneRef, noticeKind: "turn", completionIdentity, text: "Turn finished" }).kind, "stored");
    orchestrator.changed();
  };
  const readBox = (box: HostInboxBox) => { assert.equal(host().read(owner, box).kind, "page"); orchestrator.changed(); };
  const switchOrchestrator = (bindSuccessor = false) => {
    asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("test-switch", cairnPoster.value,
      JSON.stringify({ predecessor: { ref: cairnPoster, sessionRef: poster }, children: [] }),
      JSON.stringify({ ref: successor, sessionRef: successor }));
    if (bindSuccessor) { boundSuccessor = true; status("idle"); }
    orchestrator.changed();
  };
  return { tryUrgent: (id: string) => instance.wake.tryUrgent(poster, id), advance, status, port, typed, post, read, request, stored, failures, inboxPath, orchestrator, mail, notice, readBox, host,
    claims: () => claims, wakeReads: () => wakeReads, designate, switchOrchestrator, discover: () => instance.discover(),
    restart: () => { instance.close(); instance = open(); } };
}

const times = (typed: readonly { at: number }[]) => typed.map(prompt => prompt.at);

void test("three entries within a minute bring one prompt", { timeout }, async context => {
  const { advance, post, typed } = await fixture(context);
  await post();
  await advance(20_000);
  await post();
  await advance(20_000);
  await post();
  await advance(GATHER_MS);
  assert.deepEqual(typed.map(({ at, text }) => ({ at, text })), [{ at: GATHER_MS, text: WAKE_TEXT }]);
});

void test("an empty inbox brings no prompt in an hour", { timeout }, async context => {
  const { advance, typed, claims } = await fixture(context);
  await advance(REMIND_MS);
  assert.equal(typed.length, 0);
  assert.equal(claims(), 0);
});

void test("a working, asking or occupied director is not typed at and takes no lease, then gets one prompt", { timeout }, async context => {
  const { advance, status, post, port, typed, claims } = await fixture(context);
  status("working");
  await post();
  await advance(GATHER_MS);
  status("blocked");
  await advance(GATHER_MS);
  port.screen = "text in the line";
  status("idle");
  await advance(GATHER_MS);
  assert.deepEqual([typed.length, claims()], [0, 0]);
  port.screen = "";
  await advance(GATHER_MS);
  assert.deepEqual([typed.length, claims()], [1, 1]);
});

for (const [name, change] of [
  ["starts to work", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.status("working"); }],
  ["gets a question", (fake: Awaited<ReturnType<typeof fixture>>) => { fake.port.question = true; }],
] as const) {
  void test(`a director that ${name} during the screen read is not typed at`, { timeout }, async context => {
    const fake = await fixture(context);
    fake.port.onScreenRead = () => { change(fake); };
    await fake.post();
    await fake.advance(GATHER_MS);
    assert.deepEqual([fake.typed.length, fake.claims()], [0, 0]);
  });
}

void test("each director keeps its own interval and refusal", { timeout }, async context => {
  const { advance, status, post, port, request, typed, stored, designate } = await fixture(context);
  designate(successor);
  await post();
  designate(director);
  await post();
  await advance(GATHER_MS);
  designate(successor);
  await advance(0);
  await request({ action: "read" }, "unread", "other");
  designate(director);
  await advance(0);
  assert.equal(typed.length, 2);
  status("idle", "working");
  port.send = validator => { designate(successor); return refusedByConnector(validator); };
  await advance(WAKE_INTERVAL_MS);
  assert.equal(stored()[0]!.wakeProblem, undefined);
});

void test("a read before the text goes out does not answer the prompt", { timeout }, async context => {
  const { advance, post, read, port, typed } = await fixture(context);
  for (let index = 0; index <= DIRECTOR_INBOX_MAX_UNREAD_ENTRIES; index += 1) await post();
  port.onScreenRead = () => { void read(); };
  await advance(GATHER_MS + WAKE_INTERVAL_MS + REMIND_MS);
  assert.deepEqual(times(typed), [GATHER_MS, GATHER_MS + WAKE_INTERVAL_MS, GATHER_MS + WAKE_INTERVAL_MS + REMIND_MS]);
});

void test("a look that fails is tried again", { timeout }, async context => {
  const { advance, post, port, typed } = await fixture(context);
  await post();
  port.failLook = true;
  await advance(GATHER_MS);
  assert.equal(typed.length, 0);
  await advance(60_000);
  assert.equal(typed.length, 1);
});

void test("a draft that appears after the host's check is refused by the Claude connector check", { timeout }, async context => {
  const { advance, post, port, typed, stored } = await fixture(context);
  const checks: unknown[] = [];
  port.send = validator => { checks.push(validator); return refusedByConnector(validator); };
  await post();
  await advance(GATHER_MS);
  assert.equal(typed.length, 0);
  assert.equal(checks.length, 1);
  assert.match(stored()[0]!.wakeProblem!, /holds a draft/);
  port.send = written;
  await advance(GATHER_MS);
  assert.deepEqual(typed.map(prompt => (prompt.options as { requireIdleEmpty?: unknown }).requireIdleEmpty), [{ claudeSessionId: "session-director" }]);
});

void test("an escalated entry never wakes", { timeout }, async context => {
  const { advance, post, request, typed } = await fixture(context);
  const entry = await post();
  await request({ action: "escalate", id: entry.id }, "entry");
  await advance(2 * REMIND_MS);
  assert.equal(typed.length, 0);
});

void test("a frame reads nothing while no prompt is due", { timeout }, async context => {
  const { advance, status, post, typed, wakeReads } = await fixture(context);
  const unmoved = async () => {
    await advance(0);
    const before = wakeReads();
    status("working");
    status("idle");
    await advance(0);
    assert.equal(wakeReads(), before);
  };
  await unmoved();
  await post();
  await unmoved();
  status("working");
  await advance(GATHER_MS);
  status("idle");
  await advance(0);
  assert.equal(typed.length, 1);
});

void test("a read entry wakes only after 60 minutes", { timeout }, async context => {
  const { advance, post, read, typed } = await fixture(context);
  await post();
  await read();
  await advance(REMIND_MS - 1);
  assert.equal(typed.length, 0);
  await advance(1);
  assert.equal(typed.length, 1);
});

void test("a refused prompt is tried again after 60 seconds and shows on the entry", { timeout }, async context => {
  const { advance, status, post, port, typed, stored, read, failures } = await fixture(context);
  let tries = 0;
  port.send = validator => { tries += 1; return refusedByConnector(validator); };
  await post();
  await advance(GATHER_MS);
  for (let frame = 0; frame < 3; frame += 1) status("idle");
  await advance(59_999);
  assert.equal(tries, 1);
  await advance(1);
  assert.equal(tries, 2);
  assert.equal(failures.filter(failure => /holds a draft/.test(String(failure))).length, 1);
  assert.match((await read()).entries[0]!.wakeProblem!, /holds a draft/);
  assert.equal(stored()[0]!.wakeProblem, undefined);
  assert.equal(typed.length, 0);
});

void test("a possibly written prompt starts the 15 minutes", { timeout }, async context => {
  const { advance, post, port, typed } = await fixture(context);
  port.send = brokeAfterSending;
  await post();
  await advance(GATHER_MS);
  port.send = written;
  await advance(WAKE_INTERVAL_MS - 1);
  assert.equal(typed.length, 0);
  await advance(1);
  assert.equal(typed.length, 1);
});

void test("a prompt that is never read is repeated after 15 minutes, then every 60", { timeout }, async context => {
  const { advance, status, post, typed, stored } = await fixture(context);
  await post();
  await advance(GATHER_MS + WAKE_INTERVAL_MS + REMIND_MS);
  assert.deepEqual(times(typed), [GATHER_MS, GATHER_MS + WAKE_INTERVAL_MS, GATHER_MS + WAKE_INTERVAL_MS + REMIND_MS]);
  status("working");
  await advance(WAKE_INTERVAL_MS);
  assert.equal(stored()[0]!.wakeProblem, "prompt written, not read");
});

void test("an entry posted while the director works is found when the turn ends", { timeout }, async context => {
  const { advance, status, post, typed } = await fixture(context);
  status("working");
  await post();
  await advance(5 * GATHER_MS);
  status("idle");
  await advance(0);
  assert.equal(typed.length, 1);
});

void test("a new entry behind a full page is returned first", { timeout }, async context => {
  const { post, read } = await fixture(context);
  for (let index = 0; index < DIRECTOR_INBOX_MAX_UNREAD_ENTRIES; index += 1) await post();
  for (let page = 0; page < 2; page += 1) await read();
  const newest = await post();
  assert.equal((await read()).entries[0]!.id, newest.id);
});

void test("read entries beyond one page are all shown again without a wake every 15 minutes", { timeout }, async context => {
  const { advance, post, read, typed } = await fixture(context);
  const ids: string[] = [];
  for (let index = 0; index <= DIRECTOR_INBOX_MAX_UNREAD_ENTRIES; index += 1) ids.push((await post()).id);
  const first = await read();
  await advance(1_000);
  const second = await read();
  assert.equal(new Set([...first.entries, ...second.entries].map(entry => entry.id)).size, ids.length);
  await advance(REMIND_MS);
  assert.equal(typed.length, 1);
  const third = await read();
  const fourth = await read();
  assert.equal(new Set([...third.entries, ...fourth.entries].map(entry => entry.id)).size, ids.length);
  await advance(3 * WAKE_INTERVAL_MS);
  assert.equal(typed.length, 1);
});

void test("a full page stays within its limits once stamped", { timeout }, async context => {
  const { post, read, request } = await fixture(context);
  const probe = await post("x");
  await request({ action: "ack", id: probe.id }, "entry");
  // Sixteen of 500 bytes fit a page as saved, and only fifteen once each carries its read time.
  const need = "x".repeat(501 - JSON.stringify(probe).length);
  for (let index = 0; index < 16; index += 1) assert.equal(JSON.stringify(await post(need)).length, 500);
  const page = await read();
  assert.ok(page.hasMore);
  assert.equal(page.entries.length, 15);
  assert.ok(page.entries.every(entry => entry.readAt !== undefined));
  assert.ok(Buffer.byteLength(JSON.stringify(page.entries)) <= DIRECTOR_INBOX_MAX_UNREAD_BYTES);
});

void test("a machine without a connection takes no lease", { timeout }, async context => {
  const { advance, post, port, claims } = await fixture(context);
  port.connected = false;
  await post();
  await advance(REMIND_MS);
  assert.equal(claims(), 0);
});

void test("a restart finds the unread entries", { timeout }, async context => {
  const { advance, status, post, restart, typed } = await fixture(context);
  status("working");
  await post();
  await advance(GATHER_MS);
  restart();
  status("idle");
  await advance(0);
  assert.equal(typed.length, 1);
});

void test("a restart between send and answer releases the lease and prompts again", { timeout }, async context => {
  const { advance, post, port, restart, typed, stored } = await fixture(context);
  port.send = validator => { validator.onWriteSent?.(); return new Promise(() => undefined); };
  await post();
  await advance(GATHER_MS);
  restart();
  await settle();
  assert.equal(stored()[0]!.wakeProblem, undefined);
  port.send = written;
  restart();
  await advance(GATHER_MS);
  assert.equal(typed.length, 1);
});

void test("a row without the new fields is read and a failed stamp still answers", { timeout }, async context => {
  const { post, read, stored, failures, inboxPath } = await fixture(context);
  await post();
  assert.equal(stored()[0]!.readAt, undefined);
  const database = new DatabaseSync(inboxPath);
  database.exec("CREATE TRIGGER no_stamp BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'no stamp'); END");
  database.close();
  const page = await read();
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0]!.readAt, undefined);
  assert.match(String(failures.at(-1)), /no stamp/);
});

void test("orchestrator boxes keep their gather and reminder deadlines through a partial read", { timeout }, async context => {
  const { advance, mail, readBox, typed } = await fixture(context, true);
  mail("orchestrators", true);
  mail("lanes");
  await advance(14_999);
  assert.deepEqual(times(typed), []);
  await advance(1);
  readBox("lanes");
  await advance(15 * 60_000 - 15_000);
  assert.deepEqual(times(typed), [15_000, 15 * 60_000]);
  readBox("orchestrators");
  await advance(60 * 60_000 - 15 * 60_000 + 15_000);
  assert.deepEqual(times(typed), [15_000, 15 * 60_000, 60 * 60_000 + 15_000]);
});

void test("orchestrator reads release the retry floor and notice replacements keep coverage", { timeout }, async context => {
  const { advance, notice, mail, readBox, typed, host } = await fixture(context, true);
  const alias = { ...successor, value: JSON.stringify(["claude", "session-previous"]) };
  assert.equal(host().bindAlias({ ref: successor, provenAlias: alias }).kind, "bound");
  notice(1);
  await advance(15_000);
  notice(2);
  await advance(15 * 60_000);
  await advance(60 * 60_000);
  assert.deepEqual(times(typed), [15_000, 915_000, 4_515_000]);
  readBox("lanes");
  await advance(1);
  notice(3, alias);
  await advance(0);
  assert.equal(typed.length, 3);
  mail("lanes");
  await advance(15_000);
  assert.deepEqual(times(typed).slice(3), [4_530_001]);
});

void test("orchestrator store faults report once per episode and preserve the wake cycle", { timeout }, async context => {
  const { advance, mail, typed, failures, orchestrator } = await fixture(context, true);
  mail("lanes");
  await advance(15_000);
  orchestrator.fault = true;
  orchestrator.changed();
  await advance(2 * 60_000);
  assert.equal(failures.length, 1);
  orchestrator.fault = false;
  orchestrator.changed();
  await advance(0);
  assert.deepEqual(times(typed), [15_000]);
  orchestrator.fault = true;
  orchestrator.changed();
  await advance(0);
  assert.equal(failures.length, 2);
});

void test("orchestrator wakes visibly refuse missing guards and use the strict host precheck", { timeout }, async context => {
  const { advance, mail, typed, orchestrator, host } = await fixture(context, true);
  orchestrator.capable = false;
  mail("lanes");
  const problem = () => {
    const open = host().openEntries({ ref: poster }, "lanes");
    const item = open.kind === "open" ? open.entries[0] : undefined;
    return item?.store === "orchestrator" ? item.entry.wakeProblem : undefined;
  };
  await advance(15_000);
  assert.match(problem() ?? "", /connector.*idle composer/i);
  orchestrator.capable = true;
  orchestrator.supported = false;
  await advance(60_000);
  assert.match(problem() ?? "", /agent.*idle composer/i);
  assert.deepEqual([times(typed), orchestrator.checks], [[], []]);
  orchestrator.supported = true;
  await advance(60_000);
  assert.deepEqual(orchestrator.checks, [{ atRest: true, strict: true }]);
  assert.deepEqual([typed[0]?.text, typed[0]?.options?.requireIdleComposer], ["Inbox waiting. Run the shell command cairn agent inbox read.", true]);
});

void test("a director send in flight leaves the orchestrator free to wake", { timeout }, async context => {
  const { advance, mail, post, port, typed, read, readBox, status, designate, orchestrator } = await fixture(context, true);
  let finish: (() => void) | undefined;
  port.send = validator => {
    if (validator.inputAdmission.sessionId !== "session-director") return written(validator);
    return new Promise<void>(resolve => { finish = resolve; });
  };
  await post();
  await advance(45_000);
  mail("lanes");
  await advance(15_000);
  assert.ok(finish);
  assert.deepEqual(times(typed), [60_000]);
  await read();
  finish();
  await advance(0);
  await advance(15 * 60_000);
  assert.deepEqual(times(typed), [60_000, 60_000, 960_000]);
  readBox("lanes");
  status("working");
  await post();
  await advance(60_000);
  mail("lanes");
  await advance(15_000);
  assert.deepEqual(times(typed), [60_000, 60_000, 960_000, 1_035_000]);
  port.send = written;
  orchestrator.discoveryFault = true;
  designate(successor);
  status("idle");
  await advance(0);
  assert.equal(typed.length, 4);
});

void test("reading one box leaves the other box on its existing retry deadline", { timeout }, async context => {
  const { advance, mail, readBox, typed } = await fixture(context, true);
  mail("orchestrators");
  await advance(885_000);
  mail("lanes");
  await advance(15_000);
  readBox("lanes");
  await advance(0);
  assert.deepEqual(times(typed), [900_000]);
  await advance(900_000);
  readBox("lanes");
  await advance(2 * 60 * 60_000);
  assert.deepEqual(times(typed), [900_000, 1_800_000, 5_400_000, 9_000_000]);
});

for (const [name, change] of [
  ["the recipient drops from one discovery", async (fake: Awaited<ReturnType<typeof fixture>>) => {
    fake.orchestrator.hidden = true;
    fake.orchestrator.changed();
    await fake.advance(0);
    fake.orchestrator.hidden = false;
    fake.orchestrator.changed();
  }],
  ["the recipient gains a Cairn ref with the session as proven alias", async (fake: Awaited<ReturnType<typeof fixture>>) => {
    fake.orchestrator.cairnRef = true;
    fake.orchestrator.changed();
    await fake.advance(0);
  }],
] as const) {
  void test(`an orchestrator keeps its wake history when ${name}`, { timeout }, async context => {
    const fake = await fixture(context, true);
    fake.mail("lanes");
    await fake.advance(15_000);
    assert.deepEqual(times(fake.typed), [15_000]);
    await change(fake);
    await fake.advance(0);
    assert.deepEqual(times(fake.typed), [15_000]);
    await fake.advance(WAKE_INTERVAL_MS - 1);
    assert.deepEqual(times(fake.typed), [15_000]);
    await fake.advance(1);
    assert.deepEqual(times(fake.typed), [15_000, 15_000 + WAKE_INTERVAL_MS]);
  });
}

void test("acknowledging the last item after a refused wake frees the next Lanes item", { timeout }, async context => {
  const fake = await fixture(context, true);
  fake.orchestrator.capable = false;
  fake.mail("lanes");
  await fake.advance(15_000);
  assert.deepEqual(times(fake.typed), []);
  const lanes = fake.host().openEntries({ ref: poster }, "lanes");
  const item = lanes.kind === "open" ? lanes.entries[0] : undefined;
  assert.ok(item !== undefined);
  const acked = fake.host().ack({ ref: poster }, [{ store: "orchestrator", id: item.entry.id }]);
  assert.equal(acked.kind, "acks");
  if (acked.kind === "acks") assert.equal(acked.results[0]?.kind, "acked");
  fake.orchestrator.changed();
  await fake.advance(0);
  fake.orchestrator.capable = true;
  fake.mail("lanes");
  await fake.advance(14_999);
  assert.deepEqual(times(fake.typed), []);
  await fake.advance(1);
  assert.deepEqual(times(fake.typed), [30_000]);
});

const fault = { kind: "live-fault", reason: "Service stopped" } as const;

for (const state of ["waiting", "acknowledged", "urgent already attempted", "ordinary wake already sent", "sent before binding the successor"] as const) {
  void test(`a successor inbox keeps one entry and its wake state when it is ${state}`, { timeout }, async context => {
    const fake = await fixture(context, true);
    fake.orchestrator.realDiscovery = true;
    const previous = fake.discover().find(owner => owner.ref.value === poster.value);
    assert.ok(previous?.target());
    assert.equal(fake.host().bindAlias({ ref: cairnPoster, provenAlias: poster }).kind, "bound");
    const urgent = state === "urgent already attempted";
    const id = fake.mail(urgent ? "orchestrators" : "lanes", false, urgent ? fault : undefined);
    if (state === "acknowledged") assert.equal(fake.host().ack({ ref: poster }, [{ store: "orchestrator", id }]).kind, "acks");
    if (urgent) assert.deepEqual(fake.host().urgentAttempt(id, "attempt", "one-attempt"), { kind: "updated", changed: true });
    const bindSuccessor = state === "sent before binding the successor";
    const alreadySent = state === "ordinary wake already sent" || bindSuccessor;
    if (alreadySent) {
      await fake.advance(15_000);
      assert.equal(fake.typed.length, 1);
    }
    fake.switchOrchestrator(bindSuccessor);
    assert.deepEqual(fake.discover().map(owner => owner.ref), [bindSuccessor ? cairnSuccessor : successor]);
    assert.equal(previous.target(), undefined);
    const open = fake.host().openEntries({ ref: successor }, urgent ? "orchestrators" : "lanes");
    assert.equal(open.kind, "open");
    assert.deepEqual(open.entries.map(({ entry }) => entry.id), state === "acknowledged" ? [] : [id]);
    if (state === "acknowledged") assert.deepEqual(fake.host().ack({ ref: successor }, [{ store: "orchestrator", id }]),
      { kind: "acks", results: [{ kind: "acked", target: { store: "orchestrator", id } }] });
    if (urgent) assert.partialDeepStrictEqual(open.entries[0]?.entry, { urgentAttempt: { status: "unconfirmed" } });
    await fake.advance(15_000);
    assert.equal(fake.typed.length, state === "waiting" || alreadySent ? 1 : 0);
  });
}

void test("inherited wake history keeps the successor's own session reminder", { timeout }, async context => {
  const fake = await fixture(context, true);
  fake.orchestrator.realDiscovery = true;
  fake.mail("lanes");
  await fake.advance(15_000);
  fake.mail("lanes", false, undefined, { ref: successor });
  await fake.advance(15_000);
  assert.deepEqual(times(fake.typed), [15_000, 30_000]);
  fake.switchOrchestrator(true);
  await fake.advance(WAKE_INTERVAL_MS - 1);
  assert.deepEqual(times(fake.typed), [15_000, 30_000]);
});

void test("unread urgent mail wakes a busy orchestrator once when it becomes idle", { timeout }, async context => {
  const { advance, mail, status, typed, orchestrator, host, port } = await fixture(context, true);
  status("idle", "idle", "working");
  const entryId = mail("orchestrators", true, fault);
  await advance(0);
  assert.equal(typed.length, 0);
  port.send = validator => {
    const open = host().openEntries({ ref: poster }, "orchestrators");
    assert.equal(open.kind, "open");
    assert.partialDeepStrictEqual(open.entries[0]?.entry, { urgentAttempt: { status: "unconfirmed" } });
    return written(validator);
  };
  status("idle");
  await advance(0);
  assert.equal(typed.length, 1);
  port.send = written;
  assert.match(typed[0]!.text, /your-director name=Other .*answer=needed/u);
  assert.ok(typed[0]!.text.includes(`cairn agent inbox ack ${entryId}`));
  orchestrator.cairnRef = true;
  orchestrator.changed();
  await advance(14_999);
  assert.equal(typed.length, 1);
  const second = mail("orchestrators", false, fault);
  await advance(0);
  assert.equal(typed.length, 2);
  assert.ok(typed[1]!.text.includes(second));
});

void test("read or acknowledged urgent mail cancels the wake before typing", { timeout }, async context => {
  const { advance, mail, status, typed, readBox, host, orchestrator, port, tryUrgent } = await fixture(context, true);
  status("idle", "idle", "working");
  const read = mail("lanes", false, fault);
  const acknowledged = mail("orchestrators", false, fault);
  await advance(0);
  port.question = true;
  status("idle");
  assert.equal(await tryUrgent(read), "pending");
  await advance(0);
  assert.equal(typed.length, 0);
  readBox("lanes");
  assert.equal(host().ack({ ref: poster }, [{ store: "orchestrator", id: acknowledged }]).kind, "acks");
  orchestrator.changed();
  port.question = false;
  status("idle");
  await advance(0);
  assert.equal(typed.length, 0);
  port.onScreenRead = () => { readBox("lanes"); };
  assert.equal(await tryUrgent(mail("lanes", false, fault)), "pending");
  assert.equal(typed.length, 0);
});

void test("urgent attempts report one guarded result and keep ordinary mail on schedule", { timeout }, async context => {
  const { advance, mail, typed, orchestrator, tryUrgent, port, restart, host, readBox, inboxPath } = await fixture(context, true);
  orchestrator.capable = false;
  const entryId = mail("orchestrators", false, fault);
  assert.equal(await tryUrgent(entryId), "pending");
  await advance(0);
  assert.equal(typed.length, 0);
  const entry = (id: string) => host().openEntriesForWake({ ref: poster }).find(item => item.entry.id === id)?.entry;
  assert.partialDeepStrictEqual(entry(entryId), { wakeProblem: "Connector cannot check the idle composer" });
  orchestrator.capable = true;
  await advance(60_000);
  assert.deepEqual(times(typed), [60_000]);
  let confirm: Port[4], refuse: Port[3]["onLateNotTyped"];
  port.send = (validator, late) => { confirm = late; return brokeAfterSending(validator); };
  const uncertain = mail("orchestrators", false, fault);
  assert.equal(await tryUrgent(uncertain), "unconfirmed");
  confirm?.();
  assert.partialDeepStrictEqual(entry(uncertain), { urgentAttempt: { status: "typed" } });
  const late = mail("orchestrators", false, fault);
  port.send = validator => { refuse = validator.onLateNotTyped; return brokeAfterSending(validator); };
  assert.equal(await tryUrgent(late), "unconfirmed");
  refuse?.();
  port.send = brokeAfterSending;
  assert.equal(await tryUrgent(late), "unconfirmed");
  refuse?.();
  assert.partialDeepStrictEqual(entry(late), { urgentAttempt: { status: "unconfirmed" } });
  port.send = written;
  await advance(0);
  assert.deepEqual(times(typed), [60_000]);
  restart();
  await advance(0);
  assert.equal(typed.filter(prompt => prompt.text.includes("cairn agent inbox ack")).length, 1);
  assert.ok(typed[0]!.text.includes(entryId));
  readBox("orchestrators");
  const beforeNormal = typed.length;
  port.send = refusedByConnector;
  const refused = mail("orchestrators", false, fault);
  assert.equal(await tryUrgent(refused), "pending");
  port.send = written;
  mail("lanes");
  await advance(15_000);
  assert.equal(typed.length, beforeNormal + 1);
  assert.match(typed.at(-1)!.text, /Inbox waiting/u);
  await advance(45_000);
  assert.ok(typed.at(-1)!.text.includes(refused));
  const database = new DatabaseSync(inboxPath);
  try {
    database.exec("CREATE TRIGGER block_attempt BEFORE UPDATE OF record ON inbox_entries BEGIN SELECT raise(ABORT, 'cannot save attempt'); END");
    assert.equal(await tryUrgent(mail("orchestrators", false, fault)), "pending");
    assert.ok(typed.at(-1)!.text.includes(refused));
  } finally { database.close(); }
});

void test("one wake look builds the roster once across 50 agents and wakes a new director named between looks", { timeout }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "director-wake-pass-"));
  const source = new ScriptedFeedSource(node);
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: timeout });
  source.open(1);
  source.emit(agentList(Array.from({ length: 50 }, (_, index) => {
    const name = index === 0 ? "director" : index === 1 ? "other" : `orch-${index}`;
    const kind = index < 2 ? "claude" : "codex";
    const session = index === 0 ? "session-director" : index === 1 ? "session-other" : `session-orch-${index}`;
    return rawAgent(name, {
      terminal_id: `term-${index}`, pane_id: `pane-${index}`, agent: kind, agent_status: "idle",
      cairn_agent_id: `cairn-${index}`, cairn_agent_id_status: "bound",
      agent_session: { source: `herdr:${kind}`, agent: kind, kind: "id", value: session },
    });
  })));
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  const successors = harnessSuccessors(asks.openDatabase);
  const firstDirector = { kind: "cairn" as const, node, value: "cairn-0" };
  const secondDirector = { kind: "cairn" as const, node, value: "cairn-1" };
  asks.openDatabase()!.prepare("INSERT INTO director_designation VALUES (1, ?)").run(
    JSON.stringify({ ref: firstDirector, label: "director", updatedAt: new Date(start).toISOString() }),
  );
  const identities = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: asks.readDirectorDesignation });
  for (let index = 2; index < 12; index += 1) identities.setRole({ kind: "cairn", node, value: `cairn-${index}` }, "orchestrator");
  const schedule = fakeClock(start);
  const registry = new LeaseRegistry({ ttlMs: timeout });
  const typedPanes: string[] = [];
  const input = new SessionInputHandler({
    leases: registry, occurrenceLocator: feed, locator: { locate: (nodeId, sessionId) => feed.locateSession(nodeId, sessionId) },
    port: { submitPrompt: (...[, paneId, , validator]: Port) => { assert.equal(validator.admit().kind, "ok"); typedPanes.push(paneId); validator.onWriteSent?.(); return Promise.resolve(); } } as Partial<DaemonInputPort> as DaemonInputPort,
    promptSender: { mintDeliveryId: () => randomUUID().replaceAll("-", ""), recordDelivery: delivery => delivery.sender.kind === "automation" ? "failed" : identities.recordDelivery(delivery), recordImages: () => false, deleteDelivery: deliveryId => identities.deleteDelivery(deliveryId) },
    observer: { readRecent: () => Promise.resolve("") }, readScreen: () => Promise.resolve(""), occupiedLineReason: screen => screen === "" ? undefined : screen,
    deliveryTimeoutMs: timeout, pollIntervalMs: 1, observationLines: 40,
  });
  const inboxPath = join(directory, "inbox.sqlite");
  const inbox = directorInboxDisposition({ path: inboxPath, hosted: true, feed, identities, asks, inboxPredecessors: successors.inboxPredecessors, crewFor: () => undefined, now: () => new Date(schedule.now()), onError: error => { assert.fail(String(error)); } });
  let rosterCalls = 0;
  let orchestratorDirectorReads = 0;
  let savedRoleReads = 0;
  const countedFeed = {
    getRoster: (options?: { completedOnly?: boolean; screenOnly?: boolean }) => { rosterCalls += 1; return feed.getRoster(options); },
    getUnlistedAgents: () => feed.getUnlistedAgents(),
    parentRosterUnread: (nodeId: string, agentId: string, options?: { includeAway?: boolean }) => feed.parentRosterUnread(nodeId, agentId, options),
    absenceProvenFor: (nodeId: string) => feed.absenceProvenFor(nodeId),
    locateOccurrence: (nodeId: string, occurrenceId: string) => feed.locateOccurrence(nodeId, occurrenceId),
    locateSession: (nodeId: string, sessionId: string) => feed.locateSession(nodeId, sessionId),
    rosterGenerationFor: (nodeId: string) => feed.rosterGenerationFor(nodeId),
    subscribe: (listener: Parameters<FeedConsumer["subscribe"]>[0]) => feed.subscribe(listener),
    onRosterComplete: (listener: Parameters<FeedConsumer["onRosterComplete"]>[0]) => feed.onRosterComplete(listener),
  };
  let directorChanged: () => void = () => undefined;
  const wake = directorInboxWake({
    inbox, predecessors: successors.predecessors,
    orchestrators: {
      inbox: inbox.hostInbox,
      recipients: (roster?: ReturnType<FeedConsumer["getRoster"]>) => orchestratorWakeRecipients({
        feed: countedFeed,
        director: () => { orchestratorDirectorReads += 1; return asks.readDirectorDesignation(); },
        machines: () => [node],
        savedRole: ref => { savedRoleReads += 1; return identities.roleForRef(ref); },
        hidden: () => false, inbox, diagnostics: () => undefined, successor: successors.successor,
      }, identities, roster),
      onChange: () => () => undefined, requireIdleComposerFor: () => true,
    },
    feed: countedFeed,
    asks: { readDirectorDesignation: asks.readDirectorDesignation, onDirectorChange: listener => { directorChanged = listener; return () => undefined; } },
    director: (roster?: ReturnType<FeedConsumer["getRoster"]>) => directorNoticeTarget(countedFeed, asks.readDirectorDesignation(), roster),
    authority: { holderOf: () => undefined, onFenceAcknowledged: () => () => undefined, controlReadiness: () => ({ leg: undefined, acknowledgedFence: 1, daemonGeneration: 1 }) },
    isConnected: () => true, holdsOperatorView: () => false, leases: registry,
    input: { handleClientMessage: input.handleClientMessage.bind(input), occupiedLine: (target, guard) => target.sessionId === "session-other" ? input.occupiedLine(target, guard) : Promise.resolve("busy") },
    sendLimitMs: timeout, now: schedule.now, timer: schedule.timer, diagnostics: () => undefined,
  });
  context.after(async () => { wake.close(); inbox.close(); feed.close(); identities.close(); asks.close(); await rm(directory, { recursive: true, force: true }); });
  for (let index = 2; index < 12; index += 1) {
    assert.equal(inbox.hostInbox.send({ ref: { kind: "cairn", node, value: `cairn-${index}` } },
      { id: randomUUID(), senderRef: firstDirector, text: "Check status", written: "test", question: false },
      { box: "orchestrators", priority: "normal", senderName: "director", senderMachine: node }).kind, "committed");
  }
  const replies: unknown[] = [];
  const caller: RouterHandlerContext = {
    ownerId: "orch-2", laneNodeId: node, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
    socketOpen: () => true, nodeIdDefault: node, version: 1, peerCapabilities: [], send: message => { replies.push(message); }, sendWithCompletion: () => Promise.resolve(), terminate: reason => assert.fail(reason),
  };
  await schedule.advance(0);
  rosterCalls = 0;
  orchestratorDirectorReads = 0;
  savedRoleReads = 0;
  schedule.step(WAKE_INTERVAL_MS);
  directorChanged();
  await settle();
  assert.equal(rosterCalls, 1, "one wake look builds the roster once across all recipients");
  assert.equal(orchestratorDirectorReads, 1, "one wake look reads the director designation once during orchestrator discovery");
  assert.equal(savedRoleReads, 89, "one wake look reads saved roles once per agent ref, not once per recipient");
  asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify({ ref: secondDirector, label: "other", updatedAt: new Date(schedule.now()).toISOString() }));
  directorChanged();
  await settle();
  await inbox.handle({ type: "director.inbox.request", requestId: randomUUID(), paneId: "pane-2",
    operation: { action: "post", id: randomUUID(), body: { kind: "decision", ticket: "CAI-8438", need: "Pick", evidence: "#1", options: ["Go"] } } }, caller);
  const posted = parseServerMessage(replies[0]);
  assert.equal(posted.type === "director.inbox.result" && posted.result.kind, "entry");
  await schedule.advance(GATHER_MS);
  assert.ok(typedPanes.includes("pane-1"), "the newly named director receives the wake");
});
