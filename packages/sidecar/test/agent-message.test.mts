import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { AgentMessageRequestMessage, AgentMessageResultMessage } from "@cairn/contract";

import { agentMessageDisposition, hiddenPanes, mayStillWrite } from "../src/agent-message.ts";
import { AgentMessageStore, type NewAgentMessage, type SavedAgentMessage } from "../src/agent-message-store.ts";
import type { DirectorInboxMessage } from "../src/director-inbox.ts";
import { TerminalRecord } from "../src/terminal-record.ts";

type Agent = { name: string; node: string; parent?: string | undefined; session?: string | null; role?: "lane" | "orchestrator"; unreadable?: boolean;
  /** The parent link names the parent's conversation, not its Cairn ID. */
  sessionLink?: boolean; unsettled?: boolean };

const MACHINES = ["m5", "jetragon", "m1", "um870"];

/** A director over one orchestrator with a lane; a second orchestrator with a lane; one that only has an agent under it. */
const fleetAgents = (): Agent[] => [
  { name: "boss", node: "m5" },
  { name: "a-orch", node: "jetragon", parent: "boss" },
  { name: "lane-a", node: "m1", parent: "a-orch" },
  { name: "b-orch", node: "um870" },
  { name: "lane-b", node: "um870", parent: "b-orch" },
  { name: "lead", node: "m1" },
  { name: "helper", node: "m1", parent: "lead" },
];

/** The host's handler over a real store; delivery saves and answers "pending". */
function host(context: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "agent-message-"));
  const store = new AgentMessageStore(join(folder, "messages.sqlite"));
  context.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  const world = { agents: fleetAgents(), away: new Set<string>(), sent: [] as NewAgentMessage[], posted: [] as DirectorInboxMessage[], hidden: new Set<string>(), recordUnreadable: false, unplaced: false, director: true, unproven: new Set<string>(), fail: undefined as "before" | "after" | undefined };
  const listed = (name: string) => world.agents.find((agent) => agent.name === name)!;
  const roster = () => world.agents.filter((agent) => !world.away.has(agent.node)).map((agent) => ({ nodeId: agent.node, message: {
    agentId: agent.name, name: agent.name, agentName: agent.name, paneId: `pane-${agent.name}`, occurrenceId: `o-${agent.name}`,
    agentKind: "claude", sessionId: agent.session === undefined ? `s-${agent.name}` : agent.session, state: "idle",
    cairnAgentId: `c-${agent.name}`, cairnAgentIdStatus: agent.unsettled ? "unproven" : "bound", ...(agent.role === undefined ? {} : { role: agent.role }),
    ...(agent.unreadable ? { parentLinksUnavailable: true } : {}),
    ...(agent.parent === undefined ? {} : { parentRef: agent.sessionLink
      ? { kind: "session", node: "jetragon", value: JSON.stringify(["claude", `s-${agent.parent}`]) }
      : { kind: "cairn", node: world.agents.find((other) => other.name === agent.parent)?.node ?? "m5", value: `c-${agent.parent}` } }),
  } }) as never);
  const fleet = { feed: { getRoster: roster, absenceProvenFor: (node: string) => !world.away.has(node) && !world.unproven.has(node) },
    director: () => (world.director ? { ref: { kind: "cairn" as const, node: "m5", value: "c-boss" }, label: "boss" } : null),
    machines: () => MACHINES,
    hidden: (_node: string, pane: string) => (world.recordUnreadable ? undefined : world.hidden.has(pane)) };
  const handler = agentMessageDisposition({ ...fleet, diagnostics: (error) => { if (world.fail === undefined) throw error; },
    messages: { store, delivery: { submit: (message) => {
      if (world.fail === "before") return Promise.reject(new Error("disk full"));
      const accepted = store.accept(message);
      if (accepted.kind === "differs") return Promise.resolve({ state: "differs" });
      world.sent.push(message);
      store.toldPending(message.id);
      if (world.fail === "after") return Promise.reject(new Error("broke after saving"));
      return Promise.resolve({ state: "pending" });
    } } },
    inbox: { postMessage: (message) => { world.posted.push(message); return { kind: "entry" } as never; } },
  });
  let ids = 0;
  const send = async (from: string, more: Partial<AgentMessageRequestMessage>): Promise<AgentMessageResultMessage> => {
    const replies: AgentMessageResultMessage[] = [];
    if (handler.kind !== "handler") throw new Error("not a handler");
    await handler.handle({ type: "agent.message.request", requestId: `id-${String(ids += 1)}`, question: false, text: "hello",
      senderRef: { kind: "pane", value: `pane-${from}` }, ...more }, {
      laneNodeId: listed(from).node, laneAskOwner: "credential", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
      send: (reply: unknown) => { replies.push(reply as AgentMessageResultMessage); },
    } as never);
    return replies[0]!;
  };
  /** Rule 4 as delivery asks it right before typing the last saved message. */
  const recheck = () => {
    const message = world.sent.at(-1)!;
    const target = world.agents.find((agent) => `c-${agent.name}` === (message.target as { cairnAgentId: string }).cairnAgentId);
    return mayStillWrite(fleet, message as unknown as SavedAgentMessage,
      target === undefined || world.unplaced ? undefined : { nodeId: target.node, occurrenceId: `o-${target.name}` });
  };
  return { world, listed, send, recheck };
}

const LANE = "a lane writes only up its chain";
const ORCHESTRATOR = "an orchestrator writes only down its chain and to other orchestrators";

void test("who may write to whom follows the place in the fleet", async (context) => {
  const table: [from: string, to: string, refusal: string | undefined][] = [
    ["lane-a", "a-orch", undefined],
    ["lane-a", "b-orch", LANE],
    ["lane-a", "lane-b", LANE],
    ["lane-a", "lane-a", "you can't send to yourself"],
    ["a-orch", "lane-a", undefined],
    ["a-orch", "b-orch", undefined],
    ["a-orch", "lead", undefined],
    ["a-orch", "lane-b", ORCHESTRATOR],
    ["a-orch", "helper", ORCHESTRATOR],
    ["lead", "helper", undefined],
    ["helper", "lead", undefined],
    ["helper", "a-orch", LANE],
    ["boss", "lane-b", undefined],
    ["boss", "helper", undefined],
    ["helper", "helper", "you can't send to yourself"],
    ["lane-a", "boss", "boss is the named director; use cairn director post"],
    ["b-orch", "boss", "boss is the named director; use cairn director post"],
  ];
  for (const [from, to, refusal] of table) {
    await context.test(`${from} to ${to}`, async (cut) => {
      const { world, send } = host(cut);
      const answer = await send(from, { agent: to });
      assert.equal(answer.outcome, refusal === undefined ? "pending" : "refused");
      assert.equal(answer.reason, refusal);
      assert.equal(world.sent.length, refusal === undefined ? 1 : 0);
    });
  }
});

void test("a saved lane role counts before the agents under it", async (context) => {
  const { listed, send } = host(context);
  listed("lead").role = "lane";
  assert.equal((await send("lead", { agent: "helper" })).reason, LANE);
});

void test("an answer names the target's machine and the machines that were not searched", async (context) => {
  const { world, send } = host(context);
  world.away.add("um870");
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-a" }), { target: { name: "lane-a", machine: "m1" }, unsearched: ["um870"] });
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-b" }), { reason: "lane-b was not found; not searched: um870", unsearched: ["um870"] });
  assert.equal((await send("a-orch", { agent: "lane-b", machine: "um870" })).reason, "lane-b was not found; not searched: um870");
  assert.equal((await send("a-orch", { agent: "nobody", machine: "m1" })).reason, "no agent named nobody on m1");
  assert.deepEqual(world.sent.length, 1);
});

void test("a name on two machines is refused with the list until a machine is given", async (context) => {
  const { world, send } = host(context);
  world.agents.push({ name: "lane-a", node: "um870", parent: "a-orch" });
  assert.equal((await send("a-orch", { agent: "lane-a" })).reason, "more than one agent is named lane-a: lane-a on m1, lane-a on um870");
  assert.equal((await send("a-orch", { agent: "lane-a", machine: "um870" })).target?.machine, "um870");
});

void test("an agent without a conversation is still starting", async (context) => {
  const { listed, send, world } = host(context);
  listed("lane-a").session = null;
  assert.equal((await send("a-orch", { agent: "lane-a" })).reason, "lane-a is still starting");
  assert.equal((await send("lane-a", { parent: true })).reason, "you are still starting");
  assert.equal(world.sent.length, 0);
});

void test("a message to the parent is saved for a parent on a machine that is away", async (context) => {
  const { world, send } = host(context);
  world.away.add("jetragon");
  assert.equal((await send("lane-a", { parent: true })).outcome, "pending");
  assert.partialDeepStrictEqual(world.sent[0]!.target, { node: "jetragon", cairnAgentId: "c-a-orch", byParent: true });
});

void test("a report to the director's parent place goes into the inbox and is delivered", async (context) => {
  const { world, send, listed } = host(context);
  listed("lane-a").parent = "boss";
  const answer = await send("lane-a", { parent: true, question: true, requestId: "report" });
  assert.partialDeepStrictEqual(answer, { outcome: "delivered", target: { name: "boss", machine: "m5" } });
  assert.partialDeepStrictEqual(world.posted[0], { id: "report", name: "lane-a", machine: "m1", text: "Answer needed.\nhello",
    report: { target: { nodeId: "m5", sessionId: "s-boss" } } });
  assert.equal(world.sent.length, 0);
  world.agents.length = 0;
  world.agents.push({ name: "lane-a", node: "m1" });
  assert.equal((await send("lane-a", { parent: true, question: true, requestId: "report" })).outcome, "delivered");
  assert.equal(world.posted.length, 1);
});

void test("a repeated ID answers from the saved state and refuses another target or text", async (context) => {
  const { world, send } = host(context);
  await send("a-orch", { agent: "lane-a", requestId: "once" });
  world.agents = world.agents.filter((agent) => agent.name !== "lane-a");
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-a", requestId: "once" }),
    { outcome: "pending", target: { name: "lane-a", machine: "m1" } });
  for (const other of [{ agent: "b-orch" }, { agent: "lane-a", text: "other" }]) {
    assert.equal((await send("a-orch", { ...other, requestId: "once" })).reason, "this ID was used for something else");
  }
  assert.equal(world.sent.length, 1);
});

void test("the right to write is asked again before typing", async (context) => {
  await context.test("a lane moved away from under its sender", async (cut) => {
    const { listed, send, recheck } = host(cut);
    await send("a-orch", { agent: "lane-a" });
    assert.equal(recheck(), "yes");
    listed("lane-a").parent = "b-orch";
    assert.deepEqual(recheck(), { refused: ORCHESTRATOR });
  });
  await context.test("a new parent is named to the sender", async (cut) => {
    const { listed, send, recheck } = host(cut);
    await send("lane-a", { parent: true });
    assert.equal(recheck(), "yes");
    listed("lane-a").parent = "b-orch";
    assert.deepEqual(recheck(), { refused: "your parent is now b-orch on um870. Send it again" });
  });
  await context.test("unreadable parent links wait", async (cut) => {
    const { listed, send, recheck } = host(cut);
    await send("lane-a", { parent: true });
    listed("lane-a").unreadable = true;
    assert.equal(recheck(), "wait");
  });
  await context.test("a sender that left is judged by what was saved", async (cut) => {
    const { world, send, recheck } = host(cut);
    await send("lane-a", { agent: "a-orch" });
    world.agents = world.agents.filter((agent) => agent.name !== "lane-a");
    assert.equal(recheck(), "yes");
  });
});

void test("an agent in a pane the terminal protection hides is not reached", async (context) => {
  const { world, send, recheck } = host(context);
  await send("a-orch", { agent: "lane-a" });
  world.hidden.add("pane-lane-a");
  assert.deepEqual(recheck(), { refused: "that agent can't be reached" });
  assert.equal((await send("a-orch", { agent: "lane-a" })).reason, "no agent named lane-a");
  world.hidden.add("pane-a-orch");
  assert.equal((await send("lane-b", { agent: "a-orch" })).reason, "no agent named a-orch");
  world.hidden.delete("pane-lane-a");
  assert.equal((await send("lane-a", { parent: true })).reason, "your parent can't be reached");
  assert.equal(world.sent.length, 1);
});

void test("a sender that was cleared is still itself before typing", async (context) => {
  const cases: [label: string, from: string, more: Partial<AgentMessageRequestMessage>][] = [
    ["an orchestrator", "a-orch", { agent: "lane-a" }],
    ["the director", "boss", { agent: "lane-b" }],
  ];
  for (const [label, from, more] of cases) {
    await context.test(label, async (cut) => {
      const { listed, send, recheck } = host(cut);
      await send(from, more);
      listed(from).session = "after-clear";
      assert.equal(recheck(), "yes");
    });
  }
  await context.test("a lane given a new parent", async (cut) => {
    const { listed, send, recheck } = host(cut);
    await send("lane-a", { parent: true });
    Object.assign(listed("lane-a"), { session: "after-clear", parent: "b-orch" });
    assert.deepEqual(recheck(), { refused: "your parent is now b-orch on um870. Send it again" });
  });
});

void test("a director that left has the director's right only while it is still named", async (context) => {
  const { world, listed, send, recheck } = host(context);
  await send("boss", { agent: "lane-b" });
  // With nobody under it, only the saved role says what it was.
  listed("a-orch").parent = undefined;
  world.agents = world.agents.filter((agent) => agent.name !== "boss");
  assert.equal(recheck(), "yes");
  world.director = false;
  assert.deepEqual(recheck(), { refused: ORCHESTRATOR });
});

void test("a parent that is away is compared like with like, else the message waits", async (context) => {
  const { world, listed, send, recheck } = host(context);
  await send("lane-a", { parent: true });
  listed("lane-a").sessionLink = true;
  world.agents = world.agents.filter((agent) => agent.name !== "a-orch");
  assert.equal(recheck(), "wait");
  listed("lane-a").parent = "gone";
  assert.deepEqual(recheck(), { refused: "your parent changed. Send it again" });
});

void test("a no before typing waits while any machine is unread", async (context) => {
  const { world, listed, send, recheck } = host(context);
  await send("a-orch", { agent: "lane-a" });
  listed("lane-a").parent = "b-orch";
  world.away.add("jetragon");
  assert.equal(recheck(), "wait");
});

void test("a refusal names the machines that were not read", async (context) => {
  const { world, send, listed } = host(context);
  world.away.add("um870");
  assert.partialDeepStrictEqual(await send("lane-a", { agent: "lead" }), { reason: `${LANE}; not searched: um870`, unsearched: ["um870"] });
  listed("lane-a").parent = undefined;
  assert.deepEqual((await send("lane-a", { parent: true })).unsearched, ["um870"]);
});

void test("a circle of parent links is a no", async (context) => {
  const { listed, send } = host(context);
  listed("lead").parent = "helper";
  assert.equal((await send("helper", { parent: true })).reason, "the parent links form a circle");
  assert.equal((await send("helper", { agent: "lead" })).reason, "the parent links form a circle");
  listed("lane-a").parent = "lane-a";
  assert.equal((await send("lane-a", { parent: true })).reason, "the parent links form a circle");
});

void test("a name shows every listed agent, also on an unread machine and beside the director", async (context) => {
  const { world, send } = host(context);
  world.agents.push({ name: "boss", node: "um870", parent: "a-orch" });
  assert.equal((await send("a-orch", { agent: "boss" })).reason, "more than one agent is named boss: boss on m5, boss on um870");
  assert.equal((await send("a-orch", { agent: "boss", machine: "m5" })).reason, "boss is the named director; use cairn director post");
  // Its rows are listed, but the machine's list is not proven whole.
  world.unproven.add("m1");
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-a" }), { outcome: "pending", unsearched: ["m1"] });
});

void test("only a message that was never saved is refused when saving fails", async (context) => {
  const { world, send } = host(context);
  world.fail = "before";
  assert.equal((await send("a-orch", { agent: "lane-a" })).outcome, "refused");
  world.fail = "after";
  assert.equal((await send("a-orch", { agent: "lane-a" })).outcome, "not-confirmed");
});

void test("a parent is the sender's own, also while it is away", async (context) => {
  const { world, send } = host(context);
  world.away.add("jetragon");
  await send("lane-a", { parent: true });
  assert.partialDeepStrictEqual(world.sent[0]!.sender, { relation: "your" });
});

type Fixture = ReturnType<typeof host>;

void test("before typing, a fact that is not known waits and only known facts are compared", async (context) => {
  const circle = "the parent links form a circle";
  const hidden = "that agent can't be reached";
  const moved = "your parent is now b-orch on um870. Send it again";
  const leave = ({ world }: Fixture, name: string) => { world.agents = world.agents.filter((agent) => agent.name !== name); };
  const changes = {
    nothing: () => undefined,
    "sender cleared": ({ listed }: Fixture) => { listed("lane-a").session = "after-clear"; },
    "sender unsettled": ({ listed }: Fixture) => { listed("lane-a").unsettled = true; },
    "sender's machine unread": ({ world }: Fixture) => { world.away.add("m1"); },
    "sender listed, its machine unproven": ({ world }: Fixture) => { world.unproven.add("m1"); },
    "sender left": (fixture: Fixture) => { leave(fixture, "lane-a"); },
    "sender left, its machine unproven": (fixture: Fixture) => { leave(fixture, "lane-a"); fixture.world.unproven.add("m1"); },
    "sender left, another machine unread": (fixture: Fixture) => { leave(fixture, "lane-a"); fixture.world.away.add("um870"); },
    "target away": ({ world }: Fixture) => { world.away.add("jetragon"); },
    "target listed, no terminal yet": ({ world }: Fixture) => { world.unplaced = true; },
    "target hidden": ({ world }: Fixture) => { world.hidden.add("pane-a-orch"); },
    "record unreadable": ({ world }: Fixture) => { world.recordUnreadable = true; },
    "links unreadable": ({ listed }: Fixture) => { listed("lane-a").unreadable = true; },
    "links in a circle": ({ listed }: Fixture) => { listed("a-orch").parent = "lane-a"; },
    "another machine unread": ({ world }: Fixture) => { world.away.add("um870"); },
    "another parent": ({ listed }: Fixture) => { listed("lane-a").parent = "b-orch"; },
    "another parent, another machine unread": ({ world, listed }: Fixture) => { listed("lane-a").parent = "b-orch"; world.away.add("m5"); },
    "another parent, saved one away": ({ world, listed }: Fixture) => { listed("lane-a").parent = "b-orch"; leave({ world } as Fixture, "a-orch"); },
  };
  // By name, then with --parent: lane-a to a-orch.
  const table: [change: keyof typeof changes, byName: unknown, byParent: unknown][] = [
    ["nothing", "yes", "yes"],
    ["sender cleared", "yes", "yes"],
    ["sender unsettled", "wait", "wait"],
    ["sender's machine unread", "wait", "wait"],
    ["sender listed, its machine unproven", "yes", "yes"],
    ["sender left", "yes", "yes"],
    ["sender left, its machine unproven", "wait", "wait"],
    ["sender left, another machine unread", "yes", "yes"],
    ["target away", "wait", "wait"],
    ["target listed, no terminal yet", "wait", "wait"],
    ["target hidden", { refused: hidden }, { refused: hidden }],
    ["record unreadable", "wait", "wait"],
    ["links unreadable", "wait", "wait"],
    ["links in a circle", { refused: circle }, { refused: circle }],
    ["another machine unread", "yes", "yes"],
    ["another parent", { refused: LANE }, { refused: moved }],
    ["another parent, another machine unread", "wait", "wait"],
    ["another parent, saved one away", "wait", { refused: moved }],
  ];
  for (const [change, byName, byParent] of table) {
    for (const [way, more, expected] of [["by name", { agent: "a-orch" }, byName], ["to the parent", { parent: true }, byParent]] as const) {
      await context.test(`${change}, ${way}`, async (cut) => {
        const fixture = host(cut);
        await fixture.send("lane-a", more);
        changes[change](fixture);
        assert.deepEqual(fixture.recheck(), expected);
      });
    }
  }
});

void test("a role that only the agents under it show waits while a link is unreadable", async (context) => {
  const { listed, send, recheck } = host(context);
  await send("lead", { agent: "b-orch" });
  listed("helper").unreadable = true;
  assert.equal(recheck(), "wait");
});

void test("a circle at either end is a no", async (context) => {
  const { listed, send, world } = host(context);
  listed("a-orch").parent = "lane-a";
  assert.equal((await send("lane-a", { agent: "b-orch" })).reason, "the parent links form a circle");
  assert.equal((await send("b-orch", { agent: "a-orch" })).reason, "the parent links form a circle");
  assert.equal(world.sent.length, 0);
});

void test("an unreadable terminal record refuses at send with its reason", async (context) => {
  const { world, send } = host(context);
  world.recordUnreadable = true;
  for (const more of [{ agent: "a-orch" }, { parent: true }]) assert.equal((await send("lane-a", more)).reason, "the host can't check that pane now");
});

void test("a machine that does not exist is not listed as unsearched", async (context) => {
  const { send } = host(context);
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-a", machine: "nowhere" }), { reason: "no machine named nowhere", unsearched: [] });
});

void test("an unreadable terminal record is told apart from a hidden pane", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "agent-message-record-"));
  writeFileSync(join(folder, "terminals.sqlite"), "not a database");
  const record = new TerminalRecord({ path: join(folder, "terminals.sqlite"), diagnostics: () => undefined });
  context.after(() => { record.close(); rmSync(folder, { recursive: true, force: true }); });
  assert.equal(hiddenPanes(record, { hidesPane: () => true })("m5", "p1", "t1"), undefined);
});
