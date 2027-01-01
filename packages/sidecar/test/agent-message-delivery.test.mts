import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  AgentMessageDelivery, agentMessageTargetKey, MESSAGE_ABSENT_MS, MESSAGE_KEPT_MS, MESSAGE_LIFE_MS, openAgentMessages, type MayWrite } from "../src/agent-message-delivery.ts";
import { routeHeldMessage } from "../src/agent-message.ts";
import { hostInboxStorage, openInbox } from "../src/director-inbox.ts";
import { AgentMessageStore, type NewAgentMessage } from "../src/agent-message-store.ts";
import { harnessSuccessors, type HarnessSuccessor } from "../src/harness-successors.ts";
import { openAsks } from "../src/operator-asks.ts";
import { OCCUPIED_LINE_RETRY_MS, SessionInputHandler, type DaemonInputPort } from "../src/input/index.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { occupiedLineReason } from "../src/input/occupied-line.ts";
import { DELIVERY_NOT_PROVEN_TEXT, DELIVERY_SETTING_CHANGED_TEXT } from "../src/input/prompt-attachment-refusal.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { readPromptFixture } from "./feed-question-harness.mts";
import { drainMicrotasks } from "./spawn-stages-harness.mts";

type Agent = { node: string; occurrenceId: string; sessionId: string; cairnAgentId: string | null; name: string; kind: string; state: string; background?: boolean; identity?: string };
type Answer = "typed" | "untyped" | "unknown" | "not-proven" | "setting" | "hangs" | "throws" | Promise<"unknown">;
type Typed = { node: string; sessionId: string; prompt: string; delivery: string | undefined; terminal: string | undefined; answerNeeded: boolean | undefined; checked: boolean };

/** A host with a stepped clock; `restart` keeps the file and the fleet, nothing else. */
function host(context: TestContext, realInput?: (leases: LeaseRegistry) => Pick<SessionInputHandler, "occupiedLine" | "handleClientMessage">, inboxRouting = false,
  readSuccessor?: HarnessSuccessor) {
  const folder = mkdtempSync(join(tmpdir(), "agent-delivery-"));
  const path = join(folder, "messages.sqlite");
  const asks = openAsks(join(folder, "asks.sqlite"));
  const world = {
    role: undefined as "orchestrator" | "lane" | undefined, now: 1_000_000, agents: [] as Agent[], connected: new Set(["m5", "jetragon", "um870"]), holder: undefined as string | undefined, duringRead: () => undefined as void, may: "yes" as MayWrite, waits: new Set<string>(), screen: undefined as string | undefined,
    answers: [] as Answer[], typed: [] as Typed[], events: [] as string[], reads: 0, errors: [] as unknown[], late: () => undefined as void, beforeWrite: () => undefined as void, targets: [] as unknown[],
  };
  const roster = () => world.agents.filter((each) => world.connected.has(each.node)).map((each) => ({ nodeId: each.node, message: {
    occurrenceId: each.occurrenceId, sessionId: each.sessionId, cairnAgentId: each.cairnAgentId, cairnAgentIdStatus: each.identity ?? "bound",
    agentKind: each.kind, state: each.state, background: each.background, name: each.name } }) as never);
  const inboxPath = join(folder, "director-inbox.sqlite");
  let database: ReturnType<typeof openInbox> | undefined;
  const closeInbox = () => { database?.close(); database = undefined; };
  const hostInbox = hostInboxStorage(() => database ??= openInbox(inboxPath), error => { world.errors.push(error); });
  let ticks: (() => void)[] = [];
  let wake = () => undefined as void;
  const agent = (more: Partial<Agent> = {}): Agent => {
    const added = { node: "jetragon", occurrenceId: "o1", sessionId: "s1", cairnAgentId: "c1", name: "orch", kind: "claude", state: "running", ...more };
    world.agents.push(added);
    return added;
  };
  let open: { store: AgentMessageStore; delivery: AgentMessageDelivery } | undefined;
  const stop = () => { open?.delivery.close(); open?.store.close(); open = undefined; ticks = []; };
  const start = () => {
    stop();
    const store = new AgentMessageStore(path, () => world.now);
    const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: () => () => undefined });
    const delivery = new AgentMessageDelivery({
      successor: readSuccessor ?? harnessSuccessors(() => asks).successor,
      store, now: () => world.now, diagnostics: (error) => { world.errors.push(error); },
      timer: (callback) => { ticks.push(callback); return () => { ticks = ticks.filter((each) => each !== callback); }; },
      feed: {
        getRoster: roster,
        rosterTargets: (node) => world.agents.filter((each) => each.node === node).map((each) => ({ occurrenceId: each.occurrenceId, terminalId: `t-${each.occurrenceId}` }) as never),
        absenceProvenFor: (node) => world.connected.has(node),
        onRosterComplete: (listener) => { wake = () => { listener("m5"); }; return () => undefined; },
        subscribe: () => () => undefined,
      },
      ...(inboxRouting ? { routeHeld: saved => routeHeldMessage({
        feed: { getRoster: roster, absenceProvenFor: () => false, parentRosterUnread: () => false },
        director: () => null, hidden: () => false, machines: () => [],
        savedRole: () => { if (world.role === undefined) throw new Error("role unreadable"); return world.role; },
        inbox: { hostInbox, postMessage: () => { throw new Error("no director"); }, findMessage: () => undefined },
        diagnostics: error => { world.errors.push(error); },
      }, saved) } : {}),
      leases,
      holderOf: () => world.holder === undefined ? undefined : ({ ownerId: world.holder, epoch: 1 }) as never,
      mayWrite: (saved) => (world.waits.has(saved.id) ? "wait" : world.may),
      holdsOperatorView: (owner) => owner === "view", machines: () => ["m5", "jetragon", "um870"],
      input: realInput?.(leases) ?? {
        occupiedLine: () => { world.reads += 1; world.duringRead(); return Promise.resolve(world.screen); },
        handleClientMessage: async (message, _owner, late, _delivered, _signal, _origin, _takeover, _issued, notTyped, options) => {
          assert.ok(message.type === "session.prompt");
          const record = () => world.typed.push({ node: message.nodeId, sessionId: message.sessionId, prompt: message.prompt, delivery: message.delivery,
            terminal: options?.expectedTerminalId, answerNeeded: options?.senderLine?.answerNeeded, checked: options?.idleEmpty !== undefined });
          if (!inboxRouting) record();
          world.late = () => { late?.({} as never); };
          world.beforeWrite();
          if (options?.canDispatch?.() === false) return { type: "error", requestId: message.requestId, code: "operator-session-required", message: "not typed" } as never;
          if (inboxRouting) record();
          const answer = await (world.answers.shift() ?? "typed");
          if (answer === "throws") throw new Error("the port broke");
          if (answer === "hangs") return new Promise<never>(() => undefined);
          if (answer === "untyped" || answer === "not-proven" || answer === "setting") notTyped?.(false);
          return (answer === "typed" ? { type: "prompt.delivered", requestId: message.requestId } as never
            : { type: "error", requestId: message.requestId, code: "internal",
              message: answer === "not-proven" ? `Prompt not typed: ${DELIVERY_NOT_PROVEN_TEXT}`
              : answer === "setting" ? `Prompt not typed: ${DELIVERY_SETTING_CHANGED_TEXT}` : "failed" } as never);
        },
      },
    });
    delivery.onReportAttempts({
      queued: (report) => {
        world.events.push(`queued ${report.attemptId} ${report.sender?.occurrenceId ?? "-"} ${report.completionHeadline ?? "-"}`);
        world.targets.push(report.target);
      },
      written: (id) => { world.events.push(`written ${id}`); },
      settled: (id, outcome) => { world.events.push(`settled ${id} ${outcome}`); },
    });
    open = { store, delivery };
    delivery.start();
    return open;
  };
  context.after(() => { stop(); closeInbox(); asks.close(); rmSync(folder, { recursive: true, force: true }); });
  /** One round of the host looking again. */
  const tick = async (after = OCCUPIED_LINE_RETRY_MS, notify = true) => {
    world.now += after;
    for (const callback of ticks.splice(0)) callback();
    if (notify) wake();
    await drainMicrotasks();
  };
  return { world, agent, start, stop, tick, path, inboxPath, hostInbox, closeInbox, asks };
}

const message = (id: string, more: Partial<NewAgentMessage> = {}, target: Record<string, unknown> = {}): NewAgentMessage => ({
  id, senderKey: "m5:p1", written: "orch@jetragon", question: false, text: `text ${id}`, targetKey: "c1",
  sender: { node: "m5", agentKind: "claude", sessionId: "lane-session", cairnAgentId: "lane", name: "lane-1", role: "lane" },
  target: { node: "jetragon", agentKind: "claude", sessionId: "s1", cairnAgentId: "c1", name: "orch", ...target }, ...more,
});
const DONE_TEXT = `DONE ${"a".repeat(40)} none\nrest`;
const lane = { node: "m5", occurrenceId: "lane-o", sessionId: "lane-session", cairnAgentId: "lane", name: "lane-1" };

void test("one unreadable destination during an in-flight send keeps other messages and the retry timer running", async context => {
  let damaged = false;
  const { world, agent, start, tick } = host(context, undefined, false, ref => {
    if (!damaged || ref.value !== "c1") return undefined;
    const stable = { kind: "cairn", node: ref.node, value: "damaged" } as const;
    return { ref: stable, agentId: "damaged", name: "damaged", sessionRef: { kind: "session", node: ref.node, value: "invalid" } };
  });
  agent();
  const other = agent({ occurrenceId: "other-occurrence", sessionId: "other-session", cairnAgentId: "other-id" });
  const { delivery } = start();
  const first = Promise.withResolvers<"unknown">();
  world.answers.push(first.promise);
  const inFlight = delivery.submit(message("in-flight"));
  await drainMicrotasks();
  assert.deepEqual(world.typed.map(row => row.sessionId), ["s1"]);
  damaged = true;
  world.screen = "draft";
  const pending = message("unrelated", { targetKey: "other-id" }, { sessionId: other.sessionId, cairnAgentId: other.cairnAgentId });
  assert.deepEqual(await delivery.submit(pending), { state: "pending" });
  world.screen = undefined;
  await tick(OCCUPIED_LINE_RETRY_MS, false);
  assert.deepEqual(world.typed.map(row => row.sessionId), ["s1", other.sessionId]);
  first.resolve("unknown");
  await inFlight;
});

for (const state of ["waiting", "unconfirmed"] as const) {
  void test(`a saved message to a replaced agent is routed safely when ${state}`, async context => {
    const { world, agent, start, tick, asks } = host(context);
    const old = agent();
    const replacement = agent({ occurrenceId: "new-occurrence", sessionId: "new-session", cairnAgentId: "new-cairn" });
    const identity = ({ node, cairnAgentId, kind, sessionId, name }: Agent) => ({
      ref: { kind: "cairn", node, value: cairnAgentId }, sessionRef: { kind: "session", node, value: JSON.stringify([kind, sessionId]) }, name,
    });
    const { delivery } = start();
    const request = message("switch-message");
    if (state === "waiting") world.screen = "draft";
    else world.answers.push("unknown");
    assert.equal((await delivery.submit(request)).state, state === "waiting" ? "pending" : "unconfirmed");
    const predecessor = identity(old);
    asks.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", old.cairnAgentId,
      JSON.stringify({ predecessor, children: [] }), JSON.stringify(identity(replacement)));
    world.screen = undefined;
    const restarted = start();
    await tick();
    assert.deepEqual(world.typed.map(({ sessionId }) => sessionId), [state === "waiting" ? replacement.sessionId : old.sessionId]);
    assert.equal((await restarted.delivery.submit(request)).state, state === "waiting" ? "delivered" : "unconfirmed");
  });
}

void test("a message is typed once, queued, into the terminal of its agent, wherever that is now", async (context) => {
  const { world, agent, start, tick } = host(context);
  const target = agent();
  agent(lane);
  const { delivery } = start();
  world.screen = "draft";
  assert.deepEqual(await delivery.submit(message("a", { question: true, text: DONE_TEXT })), { state: "pending" });
  assert.deepEqual(world.typed, [], "a draft keeps it waiting");
  assert.deepEqual(["lane-session", "other"].map((session) => delivery.waitingFrom("m5", session)), [true, false]);
  // Renamed and moved to another machine while it waited.
  Object.assign(target, { name: "other", node: "m5", occurrenceId: "o2" });
  world.screen = undefined;
  await tick();
  await tick();
  assert.deepEqual(world.typed, [{ node: "m5", sessionId: "s1", prompt: DONE_TEXT, delivery: "queue", terminal: "t-o2", answerNeeded: true, checked: false }]);
  assert.equal(delivery.waitingFrom("m5", "lane-session"), false);
  // Where the try found the parent, which lane closing compares with the lane's present parent.
  assert.deepEqual(world.targets, [{ nodeId: "m5", sessionId: "s1", occurrenceId: "o2" }]);
  assert.deepEqual(world.events, ["queued a lane-o rest", "written a", "settled a written"]);
});

void test("a try that typed nothing is repeated and is no end; one without proof is never repeated", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  agent(lane);
  const { delivery, store } = start();
  world.answers = ["untyped", "unknown"];
  assert.deepEqual(await delivery.submit(message("a")), { state: "pending" });
  assert.deepEqual(world.events, ["queued a lane-o -"]);
  await tick();
  await tick();
  assert.deepEqual(world.typed.map((typed) => typed.prompt), ["text a", "text a", "Message a to orch was not confirmed: it may or may not have been typed."]);
  assert.equal(store.answered(message("a"))?.kind, "saved");
  assert.deepEqual(world.events.slice(1), ["settled a possibly-written"]);
});

void test("two messages for one agent keep their order, and a slow agent holds up only its own", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  agent({ occurrenceId: "o2", sessionId: "s2", cairnAgentId: "c2" });
  const { delivery } = start();
  world.answers = ["hangs"];
  void delivery.submit(message("a"));
  await drainMicrotasks();
  assert.deepEqual(await delivery.submit(message("b")), { state: "pending" });
  assert.deepEqual(await delivery.submit(message("c", { targetKey: "c2" }, { sessionId: "s2", cairnAgentId: "c2" })), { state: "delivered" });
  await tick();
  assert.deepEqual(world.typed.map((typed) => typed.prompt), ["text a", "text c"]);
});

void test("a reconnect can finish an in-flight send without a successor", async context => {
  let occurrenceId = "o1";
  const writes: string[] = [];
  const screen = readPromptFixture("claude-windows-idle.txt");
  const submitPrompt: DaemonInputPort["submitPrompt"] = (_node, _pane, text, validator) => {
    if (validator.admit().kind !== "ok") return Promise.reject(Object.assign(new Error("Dispatch refused"), { nothingTyped: true }));
    writes.push(text);
    return Promise.resolve();
  };
  const { agent, start } = host(context, leases => {
    const handler = new SessionInputHandler({
      leases, deliveryTimeoutMs: 1_000, pollIntervalMs: 1, observationLines: 10,
      locator: { locate: () => ({ paneId: "pane", occurrenceId }) },
      occurrenceLocator: {
        locateOccurrence: (_node: string, requested: string) => requested === occurrenceId
          ? { paneId: "pane", agentId: "t-o1", sessionId: "s1", agentKind: "claude", agentStatus: "idle" } : undefined,
        occurrenceAfterReconnect: () => occurrenceId,
      },
      readScreen: () => Promise.resolve(screen), occupiedLineReason,
      promptSender: { mintDeliveryId: () => "0123456789ab", recordDelivery: () => "recorded", deleteDelivery: () => true },
      port: { submitPrompt },
      observer: { readRecent: () => Promise.resolve("") },
    } as never);
    return {
      occupiedLine: () => Promise.resolve(undefined),
      handleClientMessage: (...args) => {
        target.occurrenceId = occurrenceId = "reconnected";
        return handler.handleClientMessage(...args);
      },
    };
  });
  const target = agent();
  const { delivery } = start();
  assert.equal((await delivery.submit(message("reconnect"))).state, "delivered");
  assert.match(writes[0] ?? "", /text reconnect$/u);
  assert.equal(writes.length, 1);
});

void test("a switched session and its Cairn ID share the terminal queue", async context => {
  const { world, agent, start, tick } = host(context, undefined, false, ref => {
    if (ref.value !== "c1") return undefined;
    const sessionRef = { kind: "session", node: ref.node, value: '["claude","replacement"]' } as const;
    return { ref: sessionRef, sessionRef, name: "replacement", agentId: "replacement" };
  });
  agent({ sessionId: "replacement", cairnAgentId: "replacement-id" });
  const { delivery } = start();
  world.waits.add("older");
  assert.equal((await delivery.submit(message("older"))).state, "pending");
  assert.equal((await delivery.submit(message("newer", { targetKey: "replacement-id" },
    { sessionId: "replacement", cairnAgentId: "replacement-id" }))).state, "pending");
  world.waits.clear();
  await tick();
  assert.deepEqual(world.typed.map(row => row.prompt), ["text older", "text newer"]);
});

void test("after a restart a try that was cut off is not typed again, and its sender hears once", async (context) => {
  for (const cut of ["before typing", "after typing", "after the end without proof"] as const) {
    await context.test(cut, async (inner) => {
      const { world, agent, start, stop, tick, path } = host(inner);
      agent();
      agent(lane);
      stop();
      const seed = new AgentMessageStore(path, () => world.now);
      seed.accept(message("a"));
      seed.move("a", "attempt");
      if (cut === "after the end without proof") seed.move("a", "unproven");
      seed.close();
      start();
      await tick();
      start();
      await tick();
      assert.deepEqual(world.typed.map((typed) => typed.prompt), ["Message a to orch was not confirmed: it may or may not have been typed."]);
    });
  }
});

void test("a message is given up after a clear, a long absence or a day, and follows --parent over a clear", async (context) => {
  for (const [name, change, target, wait, typed] of [
    ["cleared", (_world, to) => { to.sessionId = "s9"; }, {}, 0, /was not delivered: its conversation was cleared/u],
    ["cleared, --parent", (_world, to) => { to.sessionId = "s9"; }, { byParent: true }, 0, /^text a$/u],
    ["gone", (world) => { world.agents.shift(); }, {}, MESSAGE_ABSENT_MS, /was not delivered: the agent is gone/u],
    ["a day", (world) => { world.screen = "draft"; }, {}, MESSAGE_LIFE_MS, /was not delivered: it was not delivered within 24 hours/u],
  ] as [string, (world: ReturnType<typeof host>["world"], to: Agent) => void, Record<string, unknown>, number, RegExp][]) {
    await context.test(name, async (inner) => {
      const { world, agent, start, tick } = host(inner);
      const to = agent();
      agent(lane);
      const { delivery } = start();
      world.screen = "draft";
      await delivery.submit(message("a", {}, target));
      change(world, to);
      if (name !== "a day") world.screen = undefined;
      await tick();
      await tick(wait);
      world.screen = undefined;
      await tick();
      await tick();
      assert.equal(world.typed.length, 1);
      assert.match(world.typed[0]!.prompt, typed);
    });
  }
});

void test("a disconnected machine is a gap and not an absence, and an old message says when it was sent", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  const { delivery } = start();
  world.connected.delete("jetragon");
  await delivery.submit(message("a"));
  await tick(MESSAGE_ABSENT_MS);
  await tick(MESSAGE_ABSENT_MS);
  world.connected.add("jetragon");
  await tick();
  assert.deepEqual(world.typed.map((typed) => typed.prompt), [`Sent ${new Date(1_000_000).toISOString()}.\ntext a`]);
});

void test("an agent without queued delivery gets it only while idle, a Claude one checked and proven", async (context) => {
  const { world, agent, start, tick } = host(context);
  const claude = agent();
  const { delivery } = start();
  world.answers = ["not-proven"];
  await delivery.submit(message("a"));
  await tick();
  assert.equal(world.typed.length, 1, "it waits for the turn to end");
  claude.state = "idle";
  await tick();
  assert.deepEqual(world.typed[1] && [world.typed[1].delivery, world.typed[1].checked], [undefined, true]);
  const muse = agent({ occurrenceId: "o3", sessionId: "s3", cairnAgentId: "c3", kind: "muse" });
  await delivery.submit(message("m", { targetKey: "c3" }, { sessionId: "s3", cairnAgentId: "c3", agentKind: "muse" }));
  assert.equal(world.typed.length, 2);
  muse.state = "idle";
  await tick();
  assert.equal(world.typed[2]?.delivery, undefined);
});

void test("ended messages go after 30 days, and a shutdown waits for no try", async (context) => {
  const { world, agent, start, stop, tick } = host(context);
  agent();
  const first = start();
  await first.delivery.submit(message("old"));
  world.now += MESSAGE_KEPT_MS + 1;
  world.answers = ["hangs"];
  void first.delivery.submit(message("cut"));
  await drainMicrotasks();
  stop();
  const second = start();
  await tick();
  assert.equal(second.store.answered(message("old")), undefined);
  assert.equal(second.store.answered(message("cut"))?.kind, "saved");
});

void test("a message file this program cannot read turns messages off and lets the host start", (context) => {
  const { path } = host(context);
  const written = new AgentMessageStore(path);
  written.close();
  const failures: unknown[] = [];
  assert.equal(openAgentMessages(join(path, "below-a-file"), { diagnostics: (error: unknown) => failures.push(error) } as never), undefined);
  assert.equal(failures.length, 1);
});

void test("a sender hears an end once, also told pending while a try ran or cut off before any answer", async (context) => {
  for (const cut of ["during a try", "before the answer"] as const) {
    await context.test(cut, async (inner) => {
      const { world, agent, start, stop, tick, path } = host(inner);
      agent();
      agent(lane);
      if (cut === "during a try") {
        const { delivery, store } = start();
        let answer: (value: "unknown") => void = () => undefined;
        world.answers = [new Promise<"unknown">((resolve) => { answer = resolve; })];
        const submitted = delivery.submit(message("a"));
        await drainMicrotasks();
        store.toldPending("a");
        answer("unknown");
        await submitted;
      } else {
        stop();
        const seed = new AgentMessageStore(path, () => world.now);
        seed.accept(message("a"));
        seed.close();
        world.screen = "draft";
        start();
        await tick(MESSAGE_LIFE_MS);
        world.screen = undefined;
      }
      await tick();
      await tick();
      assert.equal(world.typed.filter((typed) => typed.prompt.startsWith("Message a to orch was not")).length, 1);
    });
  }
});

void test("a try that breaks off on an error ends as not confirmed, and the next message goes", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  const { delivery, store } = start();
  world.answers = ["throws"];
  assert.equal((await delivery.submit(message("a"))).state, "unconfirmed");
  await delivery.submit(message("b"));
  await tick();
  await tick();
  assert.equal(store.answered(message("a"))?.kind === "saved" && store.open().length, 0);
  assert.deepEqual(world.typed.map((typed) => typed.prompt).filter((prompt) => prompt === "text b"), ["text b"]);
  assert.equal(world.errors.length, 1);
});

void test("a waiting message's screen is read once in each wait, however often the fleet wakes the host", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  const { delivery } = start();
  world.screen = "draft";
  await delivery.submit(message("a"));
  for (let wake = 0; wake < 5; wake += 1) await tick(0);
  assert.equal(world.reads, 1);
  await tick();
  assert.equal(world.reads, 2);
});

void test("a message whose try ended unproven is answered so, though the next one's try has begun", async (context) => {
  const { world, agent, start } = host(context);
  agent();
  const { delivery } = start();
  let answer: (value: "unknown") => void = () => undefined;
  world.answers = [new Promise<"unknown">((resolve) => { answer = resolve; }), "hangs"];
  const first = delivery.submit(message("a"));
  await drainMicrotasks();
  assert.deepEqual(await delivery.submit(message("b")), { state: "pending" });
  answer("unknown");
  assert.equal((await first).state, "unconfirmed");
  assert.equal(world.typed.length, 2);
});

void test("a repeat during the try is pending, and the sender counts as told", async (context) => {
  const { world, agent, start } = host(context);
  agent();
  const { delivery, store } = start();
  world.answers = ["hangs"];
  void delivery.submit(message("a"));
  await drainMicrotasks();
  assert.deepEqual(await delivery.submit(message("a")), { state: "pending" });
  assert.deepEqual(store.open().map((each) => [each.state, each.toldPending]), [["trying", true]]);
});

void test("what changes while the screen is read stops the try", async (context) => {
  for (const [name, kind, change] of [
    ["a report takes the browser's view", "claude", (world) => { world.holder = "report"; }],
    ["the agent starts to work", "muse", (world) => { world.agents[0]!.state = "running"; }],
  ] as [string, string, (world: ReturnType<typeof host>["world"]) => void][]) {
    await context.test(name, async (inner) => {
      const { world, agent, start } = host(inner);
      agent({ kind, state: "idle" });
      const { delivery } = start();
      world.holder = kind === "claude" ? "view" : undefined;
      world.duringRead = () => { change(world); };
      assert.deepEqual(await delivery.submit(message("a", {}, { agentKind: kind })), { state: "pending" });
      assert.deepEqual(world.typed, []);
    });
  }
});

void test("an agent is absent only when every machine was read and no row may be it", async (context) => {
  for (const [name, change] of [
    ["moved to a machine that is not connected", (world) => { world.agents[0]!.node = "um870"; world.connected.delete("um870"); }],
    // As the feed lists it after a /clear whose ID it could not settle.
    ["listed after a clear with an unproven ID", (world) => { Object.assign(world.agents[0]!, { identity: "unproven", cairnAgentId: null, sessionId: "s9" }); }],
  ] as [string, (world: ReturnType<typeof host>["world"]) => void][]) {
    await context.test(name, async (inner) => {
      const { world, agent, start, tick } = host(inner);
      agent();
      const { delivery, store } = start();
      world.screen = "draft";
      await delivery.submit(message("a", {}, { byParent: true }));
      change(world);
      await tick();
      await tick(MESSAGE_ABSENT_MS);
      await tick();
      assert.deepEqual(store.open().map((each) => each.id), ["a"]);
    });
  }
});

void test("a Gemini whose queue setting refuses gets the message once it rests", async (context) => {
  const { world, agent, start, tick } = host(context);
  const gemini = agent({ kind: "gemini" });
  const { delivery } = start();
  world.answers = ["setting"];
  await delivery.submit(message("a", {}, { agentKind: "gemini" }));
  await tick();
  assert.equal(world.typed.length, 1);
  gemini.state = "idle";
  await tick();
  assert.deepEqual(world.typed.map((typed) => typed.delivery), ["queue", undefined]);
});

void test("idle-only Gemini delivery waits through the foreground turn and draft, then writes during the background task", async (context) => {
  const { world, agent, start, tick } = host(context);
  const gemini = agent({ kind: "gemini" });
  const { delivery } = start();
  world.answers = ["setting"];
  await delivery.submit(message("a", {}, { agentKind: "gemini" }));
  const reads = world.reads;
  await tick();
  assert.equal(world.reads, reads, "the foreground turn keeps the idle-only retry from reading");
  gemini.background = true;
  const active = readPromptFixture("agy-background-command-derived-plain.txt");
  const draft = readPromptFixture("agy-background-draft-derived-plain.txt");
  world.screen = occupiedLineReason(draft, "gemini", false, true);
  await tick();
  assert.equal(world.reads, reads + 1, "background work lets it check the composer");
  assert.deepEqual(world.typed.map(({ delivery }) => delivery), ["queue"]);
  world.screen = occupiedLineReason(active, "gemini", false, true);
  await tick();
  assert.deepEqual(world.typed.map(({ delivery }) => delivery), ["queue", undefined]);
});

void test("idle-only Gemini delivery checks for a new foreground turn at the write", async (context) => {
  const active = readPromptFixture("agy-background-command-derived-plain.txt");
  const foreground = `▸ queued note\n${active}`;
  let screen = active;
  let finalScreen = foreground;
  let rawStatus = "done";
  let finalStatus = "done";
  const writes: string[] = [];
  const { agent, start, tick } = host(context, leases => {
    const handler = new SessionInputHandler({
      leases, deliveryTimeoutMs: 1_000, pollIntervalMs: 1, observationLines: 10,
      locator: { locate: () => ({ paneId: "p", occurrenceId: "o1" }) },
      occurrenceLocator: { locateOccurrence: () => ({ paneId: "p", agentId: "t-o1", sessionId: "s1", agentKind: "gemini", agentStatus: rawStatus }) },
      readScreen: () => Promise.resolve(screen), occupiedLineReason,
      promptSender: { mintDeliveryId: () => "0123456789ab", recordDelivery: () => "recorded", deleteDelivery: () => true },
      port: { submitPrompt: (_node: string, _pane: string, text: string) => { writes.push(text); return Promise.resolve(); } },
      observer: { readRecent: () => Promise.resolve("") },
    } as never);
    return {
      occupiedLine: (target, options) => handler.occupiedLine(target, options),
      handleClientMessage: (...args) => {
        const [prompt, , , , , , , , notTyped] = args;
        if (prompt.type === "session.prompt" && prompt.delivery === "queue") {
          notTyped?.(false);
          return Promise.resolve({ type: "error", requestId: prompt.requestId, code: "internal",
            message: `Prompt not typed: ${DELIVERY_SETTING_CHANGED_TEXT}` });
        }
        screen = finalScreen;
        rawStatus = finalStatus;
        return handler.handleClientMessage(...args);
      },
    };
  });
  agent({ kind: "gemini", background: true });
  const { delivery, store } = start();
  await delivery.submit(message("a", {}, { agentKind: "gemini" }));
  await tick();
  assert.deepEqual(writes, [], "the final screen already shows a foreground turn");
  assert.deepEqual(store.open().map(({ state }) => state), ["held"]);
  screen = active;
  finalScreen = active;
  finalStatus = "working";
  await tick();
  assert.deepEqual(writes, [], "Herdr can report working before the screen repaints");
  rawStatus = "done";
  finalStatus = "done";
  await tick();
  assert.equal(writes.length, 1);
});

void test("a turn that begins between the claim and the write keeps a resting-only message waiting", async (context) => {
  const { world, agent, start, tick } = host(context);
  const muse = agent({ kind: "muse", state: "idle" });
  const { delivery, store } = start();
  world.beforeWrite = () => { muse.state = "running"; };
  assert.deepEqual(await delivery.submit(message("a", {}, { agentKind: "muse" })), { state: "pending" });
  assert.deepEqual(store.open().map((each) => each.state), ["held"]);
  world.beforeWrite = () => undefined;
  muse.state = "idle";
  await tick();
  assert.equal(store.open().length, 0);
});

void test("a proof that arrives after \"not confirmed\" still tells the listeners it was written", async (context) => {
  const { world, agent, start } = host(context);
  agent();
  agent(lane);
  const { delivery } = start();
  world.answers = ["unknown"];
  await delivery.submit(message("a", { text: DONE_TEXT }));
  world.late();
  assert.deepEqual(world.events, ["queued a lane-o rest", "settled a possibly-written", "queued a lane-o rest", "written a", "settled a written"]);
});

void test("notices to one agent share its row", () => {
  const agent = { node: "m5", agentKind: "claude", sessionId: "s" };
  assert.deepEqual([agentMessageTargetKey({ ...agent, cairnAgentId: "c" }), agentMessageTargetKey(agent)], ["c", "m5:s"]);
});

/** The real input handler, so the sender line and the screen reads are its own. */
function input(recorded: boolean, screen: string, status: string, port?: RemoteInputPort) {
  const leases = new LeaseRegistry({ ttlMs: 10_000, schedule: () => () => undefined });
  const lease = leases.claim({ nodeId: "n", sessionId: "s" }, "owner", "claim");
  assert.equal(lease.type, "lease.granted");
  const prompts: string[] = [];
  const handler = new SessionInputHandler({
    leases, deliveryTimeoutMs: 1_000, pollIntervalMs: 1, observationLines: 10,
    locator: { locate: () => ({ paneId: "p", occurrenceId: "o" }) },
    occurrenceLocator: { locateOccurrence: () => ({ paneId: "p", agentId: "a", sessionId: "s", agentKind: "claude", agentStatus: status }) },
    readScreen: () => Promise.resolve(screen), occupiedLineReason,
    promptSender: { mintDeliveryId: () => "0123456789ab", recordDelivery: () => recorded ? "recorded" : "failed", deleteDelivery: () => true },
    port: port ?? { submitPrompt: (_node: string, _pane: string, text: string) => { prompts.push(text); return Promise.resolve(); } },
    observer: { readRecent: () => Promise.resolve("") },
  } as never);
  const send = () => handler.handleClientMessage(
    { type: "session.prompt", requestId: "r", nodeId: "n", sessionId: "s", occurrenceId: "o", epoch: 1, prompt: "/clear", delivery: "queue" } as never,
    "owner", undefined, undefined, undefined, "automation", undefined, undefined, undefined,
    { receiptOnly: true, senderLine: { answerNeeded: true }, sender: { kind: "lane", relation: "your", name: "lane-1", machine: "m5" } });
  return { handler, prompts, send };
}

void test("another agent's text gets its sender line first, also before a slash, or is not typed", async () => {
  const recorded = input(true, "", "idle");
  // The screen is the machine's to check for a queued send; this one stands for a resting agent's.
  recorded.handler.occupiedLine = () => Promise.resolve(undefined);
  assert.equal((await recorded.send()).type, "prompt.delivered");
  assert.deepEqual(recorded.prompts, ["[cairn-sender: your-lane name=lane-1 machine=m5 answer=needed id=0123456789ab]\n/clear"]);
  const failed = input(false, "", "idle");
  failed.handler.occupiedLine = () => Promise.resolve(undefined);
  assert.equal((await failed.send()).type, "error");
  assert.deepEqual(failed.prompts, []);
});

void test("a working agent's line is read when asked, and only an empty one passes", async () => {
  const rule = "─".repeat(40);
  for (const [box, passes] of [["❯ ", true], ["❯ half a thought", false]] as const) {
    const { handler } = input(true, `⏺ work\n\n${rule}\n${box}\n${rule}\n  ? for shortcuts`, "working");
    const at = { nodeId: "n", sessionId: "s", occurrenceId: "o" };
    assert.equal(await handler.occupiedLine(at), undefined);
    assert.equal(await handler.occupiedLine(at, { whileWorking: true }) === undefined, passes, box);
  }
});

void test("a resting agent on a machine without queued delivery is asked to prove the submission", async () => {
  const payloads: Record<string, unknown>[] = [];
  const remote = new RemoteInputPort({
    authority: { dispatch: (_node, _caller, action, payload) => {
      payloads.push(payload);
      return { kind: "dispatched", settled: Promise.resolve({ provenance: "not-applicable",
        settlement: { requestId: "u", action, outcome: "ok", cause: "reply", result: { accepted: true, submission: "confirmed" } } }) } as never;
    } },
    capabilitiesFor: () => ["agent.prompt"], callDeadlineMs: 2_000, clock: () => 1_000,
  });
  const admission = { inputAdmission: { nodeId: "n", sessionId: "s", ownerId: "o", epoch: 1, paneId: "p", origin: "automation" },
    admit: () => ({ kind: "ok" }) } as never;
  await remote.submitPrompt("n", "p", "text", admission, undefined, undefined, { requireSubmissionProof: true });
  assert.equal(payloads[0]?.verifySubmission, true);
});

void test("a write refused at the last moment reaches the host as nothing typed", async () => {
  const payloads: unknown[] = [];
  const remote = new RemoteInputPort({
    authority: { dispatch: (_node, _caller, _action, payload) => { payloads.push(payload); throw new Error("typed"); } },
    capabilitiesFor: () => ["agent.prompt"], callDeadlineMs: 2_000, clock: () => 1_000,
  });
  const { handler } = input(true, "", "idle", remote);
  handler.occupiedLine = () => Promise.resolve(undefined);
  const answer = await handler.handleClientMessage(
    { type: "session.prompt", requestId: "r", nodeId: "n", sessionId: "s", occurrenceId: "o", epoch: 1, prompt: "text" } as never,
    "owner", undefined, undefined, undefined, "automation", undefined, undefined, undefined,
    { receiptOnly: true, canDispatch: () => false, senderLine: { answerNeeded: false }, sender: { kind: "lane" } });
  assert.deepEqual([answer.type === "error" && answer.code, payloads], ["operator-session-required", []]);
});

void test("a Gemini turn that shows an empty line is occupied only for what waits for rest", () => {
  const working = readPromptFixture("agy-queued-turn-plain.txt");
  assert.equal(occupiedLineReason(working, "gemini"), undefined);
  assert.equal(typeof occupiedLineReason(working, "gemini", false, true), "string");
});

void test("a message its sender may no longer write is given up with the reason, also while its target is away", async (context) => {
  for (const away of [false, true]) {
    await context.test(away ? "target away" : "target listed", async (cut) => {
      const { world, agent, start, tick } = host(cut);
      const target = agent();
      agent(lane);
      const { delivery, store } = start();
      world.screen = "draft";
      assert.deepEqual(await delivery.submit(message("a")), { state: "pending" });
      if (away) world.agents.splice(world.agents.indexOf(target), 1);
      world.may = "wait";
      world.screen = undefined;
      await tick();
      assert.equal(world.typed.length, 0, "an unreadable fleet keeps it waiting");
      world.may = { refused: "your parent is now other. Send it again" };
      await tick();
      assert.deepEqual(store.hear(message("a")), { kind: "saved", state: "given-up", reason: "your parent is now other. Send it again" });
      assert.match(world.typed.at(-1)!.prompt, /not delivered.*your parent is now other/su);
    });
  }
});

void test("the right to write is asked at the write itself", async (context) => {
  const { world, agent, start } = host(context);
  agent();
  agent(lane);
  const { delivery } = start();
  world.beforeWrite = () => { world.may = { refused: "your parent changed" }; };
  // The next pass may already have given it up, so only what was typed counts.
  assert.notEqual((await delivery.submit(message("a"))).state, "delivered");
  assert.deepEqual(world.events.filter((event) => event.startsWith("written")), []);
});

void test("the right is asked while the target is busy, not only when it can be typed to", async (context) => {
  const { world, agent, start, tick } = host(context);
  agent();
  agent(lane);
  const { delivery, store } = start();
  world.answers = ["hangs"];
  void delivery.submit(message("a"));
  assert.deepEqual(await delivery.submit(message("b")), { state: "pending" });
  world.may = { refused: "your parent is now other. Send it again" };
  await tick();
  assert.partialDeepStrictEqual(store.hear(message("b")), { state: "given-up" });
});

void test("a message that waits keeps its target's later ones behind it, unread", async (context) => {
  const { world, agent, start } = host(context);
  agent();
  agent(lane);
  const { delivery } = start();
  world.waits.add("a");
  assert.deepEqual(await delivery.submit(message("a")), { state: "pending" });
  assert.deepEqual(await delivery.submit(message("b", { senderKey: "m5:p2" })), { state: "pending" });
  assert.equal(world.reads, 0, "no screen is read for one that waits");
  assert.deepEqual(world.typed, []);
});

void test("held inbox migration survives an unreadable store and a restart after commit", async (context) => {
  const { world, agent, start, tick, inboxPath, hostInbox, closeInbox } = host(context, undefined, true);
  const { store, delivery } = start();
  const mail = message("migrate", { written: "--parent" }, { byParent: true });
  assert.equal((await delivery.submit(mail)).state, "pending");
  agent();
  await tick();
  assert.equal(store.open()[0]?.state, "held");
  assert.equal(world.reads, 0);
  world.role = "orchestrator";
  writeFileSync(inboxPath, "not a database");
  await tick();
  assert.equal(store.open()[0]?.state, "held");
  assert.match(String(world.errors.at(-1)), /database/i);
  rmSync(inboxPath);
  let retries = 0;
  const move = store.move.bind(store);
  context.mock.method(store, "move", (...args: Parameters<AgentMessageStore["move"]>) => {
    if (args[1] === "posted") { retries += 1; throw new Error("host stopped after inbox commit"); }
    return move(...args);
  });
  await tick();
  const entries = () => {
    const result = hostInbox.openEntries({ ref: { kind: "cairn", node: "jetragon", value: "c1" } }, "lanes");
    assert.equal(result.kind, "open");
    return result.entries.map(item => item.entry);
  };
  const stored = entries();
  assert.partialDeepStrictEqual(stored, [{ text: mail.text }]);
  const before = retries;
  await tick(1, false);
  assert.ok(retries > before);
  closeInbox();
  Object.assign(world, { role: "lane", may: { refused: "parent changed after commit" } });
  const restarted = start();
  await tick();
  assert.partialDeepStrictEqual(restarted.store.answered(mail), { state: "delivered" });
  assert.deepEqual(entries(), stored);
  assert.deepEqual(world.typed, []);
});

void test("a pinned inbox failure expires and later offline mail settles its report", async context => {
  const { world, agent, start, tick, inboxPath, hostInbox } = host(context, undefined, true);
  agent(lane);
  world.connected.delete("jetragon");
  world.role = "orchestrator";
  writeFileSync(inboxPath, "not a database");
  const { delivery, store } = start();
  const mail = message("expires", { written: "--parent" }, { byParent: true });
  assert.equal((await delivery.submit(mail)).state, "pending");
  await tick(MESSAGE_LIFE_MS + 1);
  assert.partialDeepStrictEqual(store.answered(mail), { state: "held" });
  rmSync(inboxPath);
  await tick();
  assert.partialDeepStrictEqual(store.answered(mail), { state: "given-up" });
  const notices = hostInbox.openEntries({ ref: { kind: "cairn", node: lane.node, value: lane.cairnAgentId } }, "lanes");
  assert.partialDeepStrictEqual(notices, { kind: "open", entries: [{ entry: { kind: "notice", text: "Message expires to orch was not delivered: it was not delivered within 24 hours." } }] });
  assert.deepEqual(world.typed, []);
  const next = message("next", { text: DONE_TEXT }, { byParent: true });
  assert.equal((await delivery.submit(next)).state, "delivered");
  assert.deepEqual(world.events.slice(-2), ["queued next lane-o rest", "settled next written"]);
});

void test("a held message takes the normal typing path once the target is proven a lane", async context => {
  const { world, agent, start, tick } = host(context, undefined, true);
  const { delivery, store } = start();
  const mail = message("lane", { written: "--parent" }, { byParent: true });
  assert.equal((await delivery.submit(mail)).state, "pending");
  agent();
  await tick();
  assert.equal(store.open()[0]?.state, "held");
  world.role = "lane";
  world.beforeWrite = () => { world.role = "orchestrator"; };
  await tick();
  assert.equal(store.open()[0]?.state, "held");
  Object.assign(world, { beforeWrite: () => undefined, role: "lane" });
  await tick();
  assert.equal(world.typed.at(-1)?.prompt, mail.text);
});
