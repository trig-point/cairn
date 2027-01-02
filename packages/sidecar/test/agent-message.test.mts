import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AGENT_MESSAGE_ID_CONFLICT, FLEET_AGENTS_MAX_BYTES, parseWireMessage, roleForAgentName, type AgentMessageRequestMessage, type AgentMessageResultMessage, type FleetAgentsResultMessage } from "@cairn/contract";

import { agentMessageDisposition, fleetAgentsDisposition, hiddenPanes, mayStillType } from "../src/agent-message.ts";
import type { HarnessSuccessor } from "../src/harness-successors.ts";
import { AgentMessageStore, type NewAgentMessage, type SavedAgentMessage } from "../src/agent-message-store.ts";
import { hostInboxStorage, openInbox, type DirectorInboxMessage } from "../src/director-inbox.ts";
import { TerminalRecord } from "../src/terminal-record.ts";

type Agent = { name: string; node: string; parent?: string | undefined; session?: string | null; role?: "lane" | "orchestrator" | "director"; unreadable?: boolean;
  ticket?: string; model?: string; changedAt?: string; sidecarNow?: string; state?: "waiting" | "running" | "unknown" | "starting";
  reviewPullRequest?: number; reviewQueueWaiting?: true; activeRun?: true;
  /** The parent link names the parent's conversation, not its Cairn ID. */
  sessionLink?: boolean; unsettled?: boolean; identityAbsent?: boolean; handStarted?: boolean; lost?: boolean; unnamed?: boolean };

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
  const database = openInbox(join(folder, "director-inbox.sqlite"));
  context.after(() => { database.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  const world = { unlisted: new Set<string>(), incomplete: new Set<string>(), staleStatuses: false, sessionRole: undefined as "orchestrator" | undefined, agents: fleetAgents(), away: new Set<string>(), sent: [] as NewAgentMessage[], posted: [] as DirectorInboxMessage[], directorUrgent: new Map<string, NonNullable<AgentMessageResultMessage["urgentPrompt"]>>(), hidden: new Set<string>(), recordUnreadable: false, hiddenUnread: new Set<string>(), roleUnread: new Set<string>(), director: true, inbox: new Set<string>(), inboxUnreadable: false, rosterUnread: new Set<string>(), unproven: new Set<string>(), fail: undefined as "before" | "after" | undefined };
  const audit: string[] = [];
  const prompt: { send?: (ref: { value: string }, id: string) => NonNullable<AgentMessageResultMessage["urgentPrompt"]> } = {};
  const listed = (name: string) => world.agents.find((agent) => agent.name === name)!;
  const roster = () => world.agents.filter((agent) => !world.away.has(agent.node)).map((agent) => ({ nodeId: agent.node, message: {
    agentId: agent.name, name: agent.name, ...(agent.lost ? { restoredName: agent.name } : agent.unnamed ? {} : { agentName: agent.name }), paneId: `pane-${agent.name}`, occurrenceId: `o-${agent.name}`,
    agentKind: "claude", sessionId: agent.session === undefined ? `s-${agent.name}` : agent.session, state: agent.state ?? "waiting",
    ...(agent.ticket === undefined ? {} : { ticket: { status: "known", key: agent.ticket } }), ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.changedAt === undefined ? {} : { changedAt: agent.changedAt }), ...(agent.sidecarNow === undefined ? {} : { sidecarNow: agent.sidecarNow }),
    reviewPullRequest: agent.reviewPullRequest, reviewQueueWaiting: agent.reviewQueueWaiting, activeRun: agent.activeRun,
    ...(agent.identityAbsent ? {} : agent.handStarted
      ? { cairnAgentIdStatus: "none" }
      : { cairnAgentId: `c-${agent.name}`, cairnAgentIdStatus: agent.unsettled ? "unproven" : "bound" }), ...(agent.lost || agent.unnamed ? {} : { role: agent.role ?? roleForAgentName(agent.name) }),
    ...(agent.unreadable ? { parentLinksUnavailable: true } : {}),
    ...(agent.parent === undefined ? {} : { parentRef: agent.sessionLink
      ? { kind: "session", node: listed(agent.parent).node, value: JSON.stringify(["claude", `s-${agent.parent}`]) }
      : { kind: "cairn", node: world.agents.find((other) => other.name === agent.parent)?.node ?? "m5", value: `c-${agent.parent}` } }),
  } }) as never);
  const fleet = { feed: { getRoster: roster, absenceProvenFor: (node: string) => !world.away.has(node) && !world.unproven.has(node),
    parentRosterUnread: (_node: string, agent: string) => world.rosterUnread.has(agent) },
    director: () => (world.director ? { ref: { kind: "cairn" as const, node: "m5", value: "c-boss" }, label: "boss" } : null),
    machines: () => MACHINES,
    savedCairnRefs: () => world.agents.filter(agent => agent.role !== undefined)
      .map(agent => ({ kind: "cairn" as const, node: agent.node, value: `c-${agent.name}` })),
    savedRole: (ref: { value: string }) => {
      if (world.roleUnread.has(ref.value)) throw new Error("role unavailable");
      return (ref.value === '["claude","s-a-orch"]' || ref.value === '["claude","s-first-orch"]') ? world.sessionRole : world.agents.find((agent) => `c-${agent.name}` === ref.value)?.role;
    },
    hidden: (_node: string, pane: string) => (world.recordUnreadable || world.hiddenUnread.has(pane) ? undefined : world.hidden.has(pane)) };
  const hostInbox = hostInboxStorage(() => {
    if (world.inboxUnreadable) throw new Error("the inbox file can't be read");
    return database;
  }, () => undefined);
  const handler = (storeAvailable: boolean) => agentMessageDisposition({ ...fleet, diagnostics: (error) => { if (typeof error === "string") { audit.push(error); return; } if (world.fail === undefined && !world.inboxUnreadable && world.roleUnread.size === 0) throw error; },
    tryUrgent: (...args) => Promise.resolve(prompt.send?.(...args) ?? "pending"),
    messages: !storeAvailable ? undefined : { store, delivery: { submit: (message) => {
      if (world.fail === "before") return Promise.reject(new Error("disk full"));
      const accepted = store.accept(message);
      if (accepted.kind === "differs") return Promise.resolve({ state: "differs" });
      world.sent.push(message);
      store.toldPending(message.id);
      if (world.fail === "after") return Promise.reject(new Error("broke after saving"));
      return Promise.resolve({ state: "pending" });
    } } },
    inbox: { hostInbox, postMessage: (message) => {
      if (world.posted.some((saved) => saved.id === message.id && (saved.text !== message.text || JSON.stringify(saved.urgent) !== JSON.stringify(message.urgent)))) {
        return { kind: "error", code: "conflict", detail: "Entry ID already used" };
      }
      if (!world.posted.some((saved) => saved.id === message.id)) {
        world.posted.push(message);
        if (message.urgent !== undefined) world.directorUrgent.set(message.id, "pending");
      }
      return { kind: "entry", entry: { id: message.id, postedAt: "2026-12-17T14:00:00.000Z" } } as never;
    },
      directorUrgentStatus: (id) => world.directorUrgent.get(id),
      findMessage: (id, sender, text, question, identity, urgent) => {
        if (world.inboxUnreadable) throw new Error("the inbox file can't be read");
        if (world.inbox.has(id)) return "same";
        const saved = world.posted.find(entry => entry.id === id);
        if (saved === undefined) return undefined;
        return saved.sender.value === sender?.value && saved.text === text && saved.question === question
          && JSON.stringify(saved.urgent) === JSON.stringify(urgent)
          && saved.identity?.senderKey === identity?.senderKey && saved.identity?.written === identity?.written ? "same" : "differs";
      } },
  });
  let ids = 0;
  const send = async (from: string, more: Partial<AgentMessageRequestMessage>, storeAvailable = true): Promise<AgentMessageResultMessage> => {
    const replies: AgentMessageResultMessage[] = [];
    const disposition = handler(storeAvailable);
    if (disposition.kind !== "handler") throw new Error("not a handler");
    await disposition.handle({ type: "agent.message.request", requestId: `id-${String(ids += 1)}`, question: false, text: "hello",
      senderRef: { kind: "pane", value: `pane-${from}` }, ...more }, {
      laneNodeId: listed(from).node, laneAskOwner: "credential", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
      send: (reply: unknown) => { replies.push(reply as AgentMessageResultMessage); },
    } as never);
    return replies[0]!;
  };
  /** Rule 4 as delivery asks it right before typing the last saved message. */
  const recheck = (successor?: HarnessSuccessor) => {
    const message = world.sent.at(-1)!;
    const target = world.agents.find((agent) => `c-${agent.name}` === (message.target as { cairnAgentId: string }).cairnAgentId);
    return mayStillType({ ...fleet, ...(successor === undefined ? {} : { successor }) }, message as unknown as SavedAgentMessage,
      target === undefined ? undefined : { nodeId: target.node, occurrenceId: `o-${target.name}` });
  };
  return { world, listed, send, recheck, store, hostInbox, audit, prompt, fleet, roster, database };
}

const LANE = "a lane writes only up its chain";
const UNTOLD = "the host can't tell now who is under whom; try again";
const ORCHESTRATOR = "an orchestrator writes only down its chain and to other orchestrators";

void test("a queued parent message waits for its successor to appear in the completed roster", async context => {
  const { world, listed, send, recheck } = host(context);
  const lane = listed("lane-a"), parent = listed("a-orch");
  world.away.add(parent.node);
  assert.equal((await send(lane.name, { parent: true })).outcome, "pending");
  lane.parent = "next-orch";
  const ref = { kind: "cairn", node: listed("boss").node, value: "c-next-orch" } as const;
  const successor = (reference: Parameters<HarnessSuccessor>[0]) => reference.value !== "c-a-orch" ? undefined : {
    ref, name: "next-orch", agentId: "next-orch", sessionRef: { kind: "session" as const, node: ref.node, value: '["claude","s-next-orch"]' },
  };
  assert.equal(recheck(successor), "yes");
  lane.sessionLink = true;
  world.agents.push({ name: "next-orch", node: ref.node });
  assert.equal(recheck(successor), "yes", "the session and Cairn refs resolve to the same successor");
  lane.parent = "different-orch";
  world.agents.push({ name: lane.parent, node: parent.node });
  assert.deepEqual(recheck(successor), { refused: "your parent changed. Send it again" });
});

function fleetListFixture(context: TestContext) {
  const { world, fleet, hostInbox, database } = host(context);
  world.agents = [
    { name: "director", node: "node-a" }, { name: "first-orch", node: "node-a", parent: "director", role: "orchestrator" },
    { name: "first-lane", node: "node-b", parent: "first-orch", role: "lane", changedAt: "2026-12-01T00:00:00.000Z", sidecarNow: "2026-12-01T00:01:00.000Z" },
    { name: "child-lane", node: "node-b", parent: "first-lane", role: "lane" },
    { name: "second-orch", node: "node-c", parent: "director", role: "orchestrator" },
    { name: "secret-lane", node: "node-c", parent: "second-orch", role: "lane", ticket: "TEST-123", model: "secret-model" },
  ];
  const ref = (name: string) => ({ kind: "cairn" as const, node: world.agents.find(agent => agent.name === name)!.node, value: `c-${name}` });
  const received = hostInbox.send({ ref: ref("first-lane") }, { id: "message", senderRef: ref("first-orch"), written: "message", text: "hello", question: false },
    { box: "lanes", priority: "normal", senderName: "first-orch", senderMachine: "node-a" });
  assert.equal(received.kind, "committed");
  const aliasesBefore = database.prepare("SELECT count(*) AS count FROM aliases").get()?.count;
  assert.deepEqual(hostInbox.unreadCount({ ref: ref("first-lane"), provenAlias: { kind: "session", node: "node-b", value: "unlinked" } }),
    { kind: "count", count: 1 });
  assert.equal(database.prepare("SELECT count(*) AS count FROM aliases").get()?.count, aliasesBefore);
  const errors: unknown[] = [];
  const designation = ref("director");
  const statuses = () => ["node-a", "node-b", "node-c"].map(nodeId => ({ nodeId, message: {
    status: world.away.has(nodeId) ? "feed-unavailable" : "feed-available", rosterComplete: !world.incomplete.has(nodeId),
  } })) as never;
  const options = { ...fleet, machines: () => ["node-a", "node-b", "node-c"], director: () => ({ ref: designation, label: "director" }),
    feed: { ...fleet.feed, getFeedStatuses: () => world.staleStatuses ? [] as never : statuses(), readFeedStatuses: statuses,
      listedAgents: (node: string) => world.incomplete.has(node) || world.unproven.has(node) ? undefined : [],
      unlistedAgentState: () => undefined,
      getUnlistedAgents: () => [...world.unlisted].map(nodeId => ({ nodeId, paneId: "pane-unlisted", agentId: "unlisted" })) as never },
    identities: { resolvePaneIdentity: (node: string, pane: string) => {
      const agent = world.agents.find(item => item.node === node && `pane-${item.name}` === pane && !world.away.has(node));
      return agent === undefined ? undefined : { ref: ref(agent.name), matches: (candidate: { value: string }) => candidate.value === `c-${agent.name}` };
    }, alternateRef: () => undefined }, inbox: hostInbox, diagnostics: (error: unknown) => { errors.push(error); } };
  const list = (name: string, pane = `pane-${name}`, requestId = "request") => {
    const handler = fleetAgentsDisposition(options);
    if (handler.kind !== "handler") throw new Error("missing handler");
    let result: FleetAgentsResultMessage["result"] | undefined;
    void handler.handle({ type: "fleet-agents-request", requestId, paneId: pane }, {
      laneNodeId: world.agents.find(agent => agent.name === name)!.node, laneAskOwner: "credential",
      revoked: new AbortController().signal, laneCredentialCurrent: () => true,
      send: (reply: FleetAgentsResultMessage) => { result = reply.result; },
    } as never);
    if (result === undefined) throw new Error("no result");
    return result;
  };
  return { world, list, hostInbox, ref, received, errors };
}

void test("fleet agent visibility follows the caller and reports unknown facts", context => {
  const { world, list, hostInbox, ref, received, errors } = fleetListFixture(context);
  for (const [name, expected] of [["director", ["director", "first-orch", "first-lane", "child-lane", "second-orch", "secret-lane"]],
    ["first-orch", ["director", "first-orch", "first-lane", "child-lane", "second-orch"]], ["first-lane", ["first-lane"]]] as const) {
    const answer = list(name);
    assert.equal(answer.kind, "fleet");
    assert.deepEqual(answer.agents.map((agent: { name: string }) => agent.name), expected);
    if (name === "director") assert.deepEqual(answer.agents[0]!.parent, { kind: "none" });
    if (name === "first-orch") {
      assert.doesNotMatch(JSON.stringify(answer), /secret-lane|TEST-123|secret-model/u);
      assert.deepEqual(answer.agents.find((agent: { name: string }) => agent.name === "second-orch"),
        { detail: "summary", machine: "node-c", name: "second-orch", state: "idle", laneCount: 1, laneMachines: ["node-c"] });
      assert.deepEqual(answer.agents.find(agent => agent.name === "first-lane")?.parent, { kind: "named", name: "first-orch" });
      assert.equal(answer.agents.find((agent: { name: string }) => agent.name === "first-lane").unread, 1);
      assert.equal(answer.agents.find((agent: { name: string }) => agent.name === "first-lane").stateSeconds, 60);
    }
    if (name === "first-lane") {
      assert.deepEqual(answer.agents[0]!.parent, { kind: "named", name: "first-orch" });
      assert.equal(answer.unplaced, null);
      assert.equal(answer.agents[0]!.provider, null);
    }
  }
  const lane = world.agents.find(agent => agent.name === "first-lane")!;
  for (const [wire, word] of [["running", "working"], ["waiting", "idle"], ["unknown", "input unknown"], ["starting", "starting"]] as const) {
    lane.state = wire;
    const reading = list("first-lane");
    assert.equal(reading.kind, "fleet");
    assert.equal(reading.agents[0]!.state, word);
  }
  lane.state = "waiting";
  assert.equal(hostInbox.ack({ ref: ref("first-lane") }, [{ store: "orchestrator", id: received.receipt.entryId }]).kind, "acks");
  const acknowledged = list("first-lane");
  assert.equal(acknowledged.kind, "fleet");
  assert.equal(acknowledged.agents[0]!.unread, 0);
  assert.equal(list("first-lane", "unknown-pane").kind, "error");
  world.roleUnread.add("c-first-lane");
  assert.equal(list("first-lane").kind, "error");
  assert.ok(errors.length > 0);
  world.roleUnread.clear();
  world.roleUnread.add("c-secret-lane");
  const unreadRole = list("director");
  assert.equal(unreadRole.kind, "fleet");
  assert.equal(unreadRole.agents.find((agent: { name: string }) => agent.name === "secret-lane")?.role, "unknown");
  const hiddenRole = list("first-orch");
  assert.equal(hiddenRole.kind, "fleet");
  assert.equal(hiddenRole.unplaced, 1);
  assert.doesNotMatch(JSON.stringify(hiddenRole), /secret-lane|TEST-123|secret-model/u);
  world.roleUnread.clear();
  world.agents.push({ name: "other-director", node: "node-a", role: "director" });
  assert.equal(list("other-director").kind, "error");
  world.agents.pop();
  world.inboxUnreadable = true;
  const withoutInbox = list("first-lane");
  assert.equal(withoutInbox.kind, "fleet");
  assert.equal(withoutInbox.agents[0]!.unread, null);
  world.inboxUnreadable = false;
  world.agents.push({ name: "unplaced", node: "node-a", parent: "missing", role: "lane" });
  const uncertain = list("first-orch");
  assert.equal(uncertain.kind, "fleet");
  assert.equal(uncertain.unplaced, 1);
  assert.doesNotMatch(JSON.stringify(uncertain), /"name":"unplaced"/u);
  assert.equal(uncertain.agents.find((agent: { name: string }) => agent.name === "second-orch")?.laneCount, null);
  const directorView = list("director");
  assert.equal(directorView.kind, "fleet");
  assert.equal(directorView.agents.find((agent: { name: string }) => agent.name === "unplaced")?.role, "lane");
  assert.deepEqual(directorView.agents.find((agent: { name: string }) => agent.name === "unplaced")?.parent, { kind: "unknown" });
  world.away.add("node-c");
  const disconnected = list("director");
  assert.equal(disconnected.kind, "fleet");
  assert.deepEqual(disconnected.disconnected, ["node-c"]);
  assert.equal(disconnected.unplaced, null);
  assert.equal(disconnected.agents.some((agent: { name: string }) => agent.name === "secret-lane"), false);
  world.away.clear();
  world.agents.push({ name: "x".repeat(FLEET_AGENTS_MAX_BYTES), node: "node-a", parent: "director", role: "lane" });
  const oversized = list("director");
  assert.equal(oversized.kind, "error");
  assert.match(oversized.detail, /too large/u);
});

void test("fleet list handles review scenarios", async context => {
  const cases: [string, (fixture: ReturnType<typeof fleetListFixture>) => void][] = [
    ["shows a lane waiting for a merge batch", ({ world, list }) => {
      const lane = world.agents.find(agent => agent.name === "first-lane")!;
      lane.reviewPullRequest = 34;
      lane.reviewQueueWaiting = true;
      const answer = list("first-lane");
      assert.equal(answer.kind, "fleet");
      assert.equal(answer.agents[0]!.state, "waiting for batch");
      assert.equal(answer.agents[0]!.stateSeconds, null);
      assert.doesNotThrow(() => parseWireMessage({ type: "fleet-agents-result", requestId: "request", result: answer }));
      lane.activeRun = true;
      const active = list("first-lane");
      assert.equal(active.kind, "fleet");
      assert.equal(active.agents[0]!.state, "waiting on run");
      delete lane.activeRun;
      delete lane.reviewPullRequest;
      const withoutPullRequest = list("first-lane");
      assert.equal(withoutPullRequest.kind, "fleet");
      assert.equal(withoutPullRequest.agents[0]!.state, "idle");
      const orchestrator = world.agents.find(agent => agent.name === "first-orch")!;
      orchestrator.reviewPullRequest = 35;
      orchestrator.reviewQueueWaiting = true;
      const group = list("first-orch");
      assert.equal(group.kind, "fleet");
      assert.equal(group.agents.find(agent => agent.name === "first-orch")!.state, "idle");
    }],
    ["keeps proven crews when the director is gone", ({ world, list }) => {
      world.agents = world.agents.filter(agent => agent.name !== "director");
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.ok(answer.agents.some(agent => agent.name === "first-lane" && agent.detail === "full"));
      assert.ok(answer.agents.some(agent => agent.name === "second-orch" && agent.detail === "summary" && agent.laneCount === 1));
      assert.equal(answer.unplaced, 0);
    }],
    ...(["unlisted"] as const).map(kind => [`marks counts unknown for ${kind} snapshots`, ({ world, list }: ReturnType<typeof fleetListFixture>) => {
      world[kind].add("node-c");
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      const peer = answer.agents.find(agent => agent.name === "second-orch");
      assert.equal(peer?.detail, "summary");
      assert.equal(peer.laneCount, null);
      assert.equal(peer.laneMachines, null);
      assert.equal(answer.unplaced, null);
      assert.deepEqual(answer.unknownMachines, ["node-c"]);
    }] as [string, (fixture: ReturnType<typeof fleetListFixture>) => void]),
    ["excludes hidden unlisted agents and marks unreadable ones unknown", ({ world, list }) => {
      world.unlisted.add("node-c");
      world.hidden.add("pane-unlisted");
      const hidden = list("first-orch");
      assert.equal(hidden.kind, "fleet");
      assert.deepEqual(hidden.unknownMachines, []);
      assert.equal(hidden.agents.find(agent => agent.name === "second-orch")?.laneCount, 1);
      world.hidden.delete("pane-unlisted");
      world.hiddenUnread.add("pane-unlisted");
      const unknown = list("first-orch");
      assert.equal(unknown.kind, "fleet");
      assert.deepEqual(unknown.unknownMachines, ["node-c"]);
      assert.equal(unknown.agents.find(agent => agent.name === "second-orch")?.laneCount, null);
    }],
    ["does not inherit a role from a shared conversation", ({ world, list }) => {
      const lane = world.agents.find(agent => agent.name === "first-lane")!;
      lane.node = "node-a";
      lane.session = "s-first-orch";
      delete lane.role;
      world.sessionRole = "orchestrator";
      const answer = list("first-lane");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.agents.map(agent => agent.name), ["first-lane"]);
      assert.equal(answer.agents[0]!.role, "lane");
    }],
    ["does not inherit a conversation role when a roster is unproven", ({ world, list }) => {
      const lane = world.agents.find(agent => agent.name === "first-lane")!;
      lane.node = "node-a";
      lane.session = "s-a-orch";
      delete lane.role;
      world.sessionRole = "orchestrator";
      world.unproven.add("node-a");
      const answer = list("first-lane");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.agents.map(agent => agent.name), ["first-lane"]);
    }],
    ["hides another crew lane as a director parent", ({ world, list }) => {
      world.agents.find(agent => agent.name === "second-orch")!.parent = "first-orch";
      world.agents.push({ name: "other-director", node: "node-c", parent: "secret-lane", role: "director" });
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.agents.find(agent => agent.name === "other-director")?.parent, { kind: "unknown" });
      assert.doesNotMatch(JSON.stringify(answer), /secret-lane/u);
    }],
    ["hides another crew lane as the caller's parent", ({ world, list }) => {
      world.agents.find(agent => agent.name === "first-orch")!.parent = "secret-lane";
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.agents.find(agent => agent.name === "first-orch")?.parent, { kind: "unknown" });
      assert.doesNotMatch(JSON.stringify(answer), /secret-lane/u);
    }],
    ["does not show lanes in a parent circle", ({ world, list }) => {
      world.agents.find(agent => agent.name === "first-orch")!.parent = "first-lane";
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.equal(answer.agents.some(agent => agent.name === "first-lane"), false);
      assert.equal(answer.agents.some(agent => agent.name === "child-lane"), false);
      assert.equal(answer.unplaced, 2);
      assert.equal(answer.agents.find(agent => agent.name === "second-orch")?.laneCount, null);
    }],
    ["counts lanes below an unknown role as unplaced", ({ world, list }) => {
      const intermediate = world.agents.find(agent => agent.name === "first-lane")!;
      intermediate.unnamed = true;
      delete intermediate.role;
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.equal(answer.unplaced, 2);
      assert.doesNotMatch(JSON.stringify(answer), /child-lane/u);
    }],
    ["keeps a lane with a child in its own view", ({ world, list }) => {
      delete world.agents.find(agent => agent.name === "first-lane")!.role;
      const answer = list("first-lane");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.agents.map(agent => agent.name), ["first-lane"]);
      assert.equal(answer.agents[0]!.role, "lane");
    }],
    ["refuses a caller whose role and name are unknown", ({ world, list }) => {
      const caller = world.agents.find(agent => agent.name === "first-lane")!;
      delete caller.role;
      caller.unnamed = true;
      assert.equal(list("first-lane").kind, "error");
      const directorView = list("director");
      assert.equal(directorView.kind, "fleet");
      assert.equal(directorView.agents.find(agent => agent.name === "first-lane")?.role, "unknown");
      const orchestratorView = list("first-orch");
      assert.equal(orchestratorView.kind, "fleet");
      assert.equal(orchestratorView.agents.some(agent => agent.name === "first-lane"), false);
    }],
    ["summarizes an orchestrator below another orchestrator", ({ world, list }) => {
      world.agents.push({ name: "nested-orch", node: "node-b", parent: "first-orch", role: "orchestrator" },
        { name: "nested-lane", node: "node-b", parent: "nested-orch", role: "lane", ticket: "TEST-456", model: "nested-model" });
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.equal(answer.agents.find(agent => agent.name === "nested-orch")?.detail, "summary");
      assert.equal(answer.agents.find(agent => agent.name === "child-lane")?.detail, "full");
      assert.doesNotMatch(JSON.stringify(answer), /nested-lane|TEST-456|nested-model/u);
    }],
    ["shows other saved directors without giving them director access", ({ world, list }) => {
      world.agents.push({ name: "other-director", node: "node-a", role: "director" });
      for (const caller of ["director", "first-orch"]) {
        const answer = list(caller);
        assert.equal(answer.kind, "fleet");
        const other = answer.agents.find(agent => agent.name === "other-director");
        assert.equal(other?.detail, "full");
        assert.equal(other.role, "director");
      }
      assert.equal(list("other-director").kind, "error");
    }],
    ["excludes known hidden terminals from unplaced counts", ({ world, list }) => {
      world.hidden.add("pane-secret-lane");
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.equal(answer.unplaced, 0);
      const peer = answer.agents.find(agent => agent.name === "second-orch");
      assert.equal(peer?.detail, "summary");
      assert.equal(peer.laneCount, 0);
      world.hidden.delete("pane-secret-lane");
      world.hiddenUnread.add("pane-secret-lane");
      const unknown = list("first-orch");
      assert.equal(unknown.kind, "fleet");
      assert.equal(unknown.unplaced, 1);
      assert.equal(unknown.agents.find(agent => agent.name === "second-orch")?.laneCount, null);
    }],
    ["uses reader feed statuses", ({ world, list }) => {
      world.staleStatuses = true;
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.unknownMachines, []);
    }],
    ["names the caller's parent and reports incomplete machines", ({ world, list }) => {
      world.agents.find(agent => agent.name === "first-orch")!.parent = "second-orch";
      world.incomplete.add("node-c");
      const answer = list("first-orch");
      assert.equal(answer.kind, "fleet");
      assert.deepEqual(answer.unknownMachines, ["node-c"]);
      assert.deepEqual(answer.agents.find(agent => agent.name === "first-orch")?.parent, { kind: "named", name: "second-orch" });
    }],
    ["counts the full reply envelope against the size limit", ({ world, list }) => {
      const agent = { name: "z", node: "node-a", parent: "director", role: "lane" as const };
      world.agents.push(agent);
      const small = list("director");
      assert.equal(small.kind, "fleet");
      const remaining = FLEET_AGENTS_MAX_BYTES - Buffer.byteLength(JSON.stringify(small));
      agent.name = "z".repeat(remaining + 1);
      assert.equal(list("director").kind, "error");
    }],
  ];
  for (const [name, check] of cases) {
    await context.test(name, caseContext => { check(fleetListFixture(caseContext)); });
  }
});

void test("who may write to whom follows the place in the fleet", async (context) => {
  const table: [from: string, to: string, refusal: string | undefined][] = [
    ["lane-a", "a-orch", undefined],
    ["lane-a", "b-orch", LANE],
    ["lane-a", "lane-b", LANE],
    ["lane-a", "lane-sibling", LANE],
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
    ["lane-a", "boss", undefined],
    ["b-orch", "boss", undefined],
  ];
  for (const [from, to, refusal] of table) {
    await context.test(`${from} to ${to}`, async (cut) => {
      const { world, listed, send } = host(cut);
      if (to === "lane-sibling") world.agents.push({ name: "lane-sibling", node: listed("lane-a").node, parent: "a-orch" });
      const answer = await send(from, { agent: to });
      const typed = refusal === undefined && !["a-orch", "b-orch", "lead", "boss"].includes(to);
      assert.equal(answer.outcome, refusal !== undefined ? "refused" : typed ? "pending" : "delivered");
      assert.equal(answer.reason, refusal);
      assert.equal(world.sent.length, typed ? 1 : 0);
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

void test("a repeated ID answers from the saved state and treats every ID conflict as not confirmed", async (context) => {
  const { world, send } = host(context);
  await send("a-orch", { agent: "lane-a", requestId: "once" });
  world.agents = world.agents.filter((agent) => agent.name !== "lane-a");
  assert.partialDeepStrictEqual(await send("a-orch", { agent: "lane-a", requestId: "once" }),
    { outcome: "pending", target: { name: "lane-a", machine: "m1" } });
  for (const other of [{ agent: "b-orch" }, { agent: "lane-a", text: "other" }, { agent: "lane-a", question: true }]) {
    assert.deepEqual(await send("a-orch", { ...other, requestId: "once" }), {
      type: "agent.message.result", requestId: "once", outcome: "not-confirmed", reason: AGENT_MESSAGE_ID_CONFLICT,
    });
  }
  assert.deepEqual(await send("b-orch", { agent: "lane-a", requestId: "once" }), {
    type: "agent.message.result", requestId: "once", outcome: "not-confirmed", reason: AGENT_MESSAGE_ID_CONFLICT,
  });
  assert.equal(world.sent.length, 1);
});

void test("an agent in a pane the terminal protection hides is not reached", async (context) => {
  const { world, send } = host(context);
  await send("a-orch", { agent: "lane-a" });
  world.hidden.add("pane-lane-a");
  assert.equal((await send("a-orch", { agent: "lane-a" })).reason, "no agent named lane-a");
  world.hidden.add("pane-a-orch");
  assert.equal((await send("lane-b", { agent: "a-orch" })).reason, "no agent named a-orch");
  world.hidden.delete("pane-lane-a");
  assert.equal((await send("lane-a", { parent: true })).reason, "your parent can't be reached");
  assert.equal(world.sent.length, 1);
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
  assert.equal((await send("a-orch", { agent: "boss", machine: "m5" })).outcome, "delivered");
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

void test("right before typing only a hidden pane and a changed parent stop a message", async (context) => {
  const changed = { refused: "your parent changed. Send it again" };
  const another = ({ listed }: Fixture) => { listed("lane-a").parent = "b-orch"; };
  const table: [change: string, parent: boolean, expected: unknown, mutate: (fixture: Fixture) => void][] = [
    ["nothing changed", true, "yes", () => undefined],
    ["another parent", true, changed, another],
    ["another parent, sent by name", false, "yes", another],
    ["sender cleared, another parent", true, changed, (fixture) => { another(fixture); fixture.listed("lane-a").session = "after-clear"; }],
    ["sender left", true, "yes", ({ world }) => { world.agents = world.agents.filter((agent) => agent.name !== "lane-a"); }],
    ["sender unsettled, another parent", true, "yes", (fixture) => { another(fixture); fixture.listed("lane-a").unsettled = true; }],
    ["links unreadable", true, "yes", (fixture) => { another(fixture); fixture.listed("lane-a").unreadable = true; }],
    ["no parent now", true, "yes", ({ listed }) => { listed("lane-a").parent = undefined; }],
    ["a link of another kind", true, "yes", (fixture) => { another(fixture); fixture.listed("lane-a").sessionLink = true; }],
    ["target pane hidden", false, { refused: "that agent can't be reached" }, ({ world }) => { world.hidden.add("pane-a-orch"); }],
    ["terminal record unreadable", false, "wait", ({ world }) => { world.recordUnreadable = true; }],
  ];
  for (const [change, parent, expected, mutate] of table) {
    await context.test(change, async (cut) => {
      const fixture = host(cut);
      fixture.listed("a-orch").role = "lane";
      await fixture.send("lane-a", parent ? { parent: true } : { agent: "a-orch" });
      mutate(fixture);
      assert.deepEqual(fixture.recheck(), expected);
    });
  }
});

void test("a role that only the agents under it show is not decided while a link is unreadable", async (context) => {
  const { listed, send } = host(context);
  listed("helper").unreadable = true;
  assert.equal((await send("lead", { agent: "b-orch" })).reason, UNTOLD);
});

void test("a chain that stops at an unsettled Cairn ID is not called a wrong direction", async (context) => {
  const { listed, send } = host(context);
  listed("a-orch").unsettled = true;
  listed("a-orch").role = "lane";
  assert.equal((await send("lane-a", { agent: "a-orch" })).reason, UNTOLD);
});

void test("an ID the inbox already took counts as delivered", async (context) => {
  const { world, send } = host(context);
  world.inbox.add("taken");
  assert.equal((await send("lane-a", { parent: true, requestId: "taken" })).outcome, "delivered");
  assert.equal(world.sent.length, 0);
});

void test("the director is its own director to an agent with none above it", async (context) => {
  const { world, send } = host(context);
  await send("boss", { agent: "lane-b" });
  assert.partialDeepStrictEqual(world.sent[0]!.sender, { role: "director", relation: "your" });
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

void test("an answer is a no only when the walk up the parents ended, by name and to the parent", async (context) => {
  const circle = "the parent links form a circle";
  // lane-deep, under lane-a, under a-orch, under boss: the link of each in turn ends the walk.
  const table: [link: string, ending: "top" | "circle" | "unreadable", byName: string | undefined, byParent: string | undefined][] = [
    ["lane-deep", "top", LANE, undefined],
    ["lane-deep", "circle", circle, circle],
    ["lane-a", "circle", circle, circle],
    ["a-orch", "circle", circle, circle],
    ["lane-deep", "unreadable", UNTOLD, UNTOLD],
    ["lane-a", "unreadable", UNTOLD, undefined],
    ["a-orch", "unreadable", UNTOLD, undefined],
  ];
  for (const [link, ending, byName, byParent] of table) {
    for (const [way, more, reason] of [["by name", { agent: "b-orch" }, byName], ["to the parent", { parent: true }, byParent]] as const) {
      await context.test(`${link}'s link ${ending}, ${way}`, async (cut) => {
        const { world, listed, send } = host(cut);
        world.agents.push({ name: "lane-deep", node: "m1", parent: "lane-a", role: "lane" });
        listed("lane-a").role = "orchestrator";
        if (ending === "circle") listed(link).parent = "lane-deep";
        if (ending === "unreadable") listed(link).unreadable = true;
        assert.equal((await send("lane-deep", more)).reason, reason);
      });
    }
  }
});

void test("a yes from the part of a chain that was read stays a yes", async (context) => {
  const { listed, send } = host(context);
  listed("a-orch").unreadable = true;
  assert.equal((await send("lane-a", { agent: "a-orch" })).outcome, "delivered");
});

void test("an unread dispatch roster is not answered with no parent", async (context) => {
  const { world, listed, send } = host(context);
  listed("lane-a").parent = undefined;
  world.rosterUnread.add("lane-a");
  assert.equal((await send("lane-a", { parent: true })).reason, UNTOLD);
});

void test("an inbox that can't be read holds back no message between agents", async (context) => {
  const { world, send } = host(context);
  world.inboxUnreadable = true;
  assert.equal((await send("a-orch", { agent: "lane-a" })).outcome, "pending");
  assert.equal(world.sent.length, 1);
});

void test("the name's role the connector sends is not a saved one, so agents under it count", async (context) => {
  const { send } = host(context);
  assert.equal((await send("lead", { agent: "b-orch" })).outcome, "delivered");
});

void test("a row that may be the unsettled director is never typed to or from", async (context) => {
  const { listed, send, world } = host(context);
  listed("boss").unsettled = true;
  assert.equal((await send("b-orch", { agent: "boss" })).reason, UNTOLD);
  assert.equal((await send("boss", { agent: "b-orch" })).reason, UNTOLD);
  listed("a-orch").parent = "boss";
  assert.equal((await send("a-orch", { parent: true })).reason, UNTOLD);
  assert.equal(world.sent.length, 0);
});

void test("an agent that lost its name is not told it has no parent", async (context) => {
  const { listed, send } = host(context);
  listed("lane-a").parent = undefined;
  listed("lane-a").lost = true;
  assert.equal((await send("lane-a", { parent: true })).reason, UNTOLD);
});

void test("a parent link that still leads to the saved parent stops nothing", async (context) => {
  const { listed, send, recheck } = host(context);
  listed("a-orch").role = "lane";
  await send("lane-a", { parent: true });
  listed("a-orch").node = "um870";
  assert.equal(recheck(), "yes");
});

void test("an unreadable agent elsewhere leaves a lane's no a no", async (context) => {
  const { listed, send } = host(context);
  listed("lane-a").lost = true;
  listed("helper").unreadable = true;
  const machine = listed("helper").node;
  assert.partialDeepStrictEqual(await send("lane-a", { agent: "lane-b" }),
    { reason: `${LANE}; not searched: ${machine}`, unsearched: [machine] });
});

const nameless = (name: string, node: string) => `the agent in pane pane-${name} on ${node} has no name in Herdr`;

void test("a sender that never had a name is told to get one, not to try again", async (context) => {
  const { listed, send } = host(context);
  listed("lane-a").parent = undefined;
  listed("lane-a").unnamed = true;
  listed("lane-a").handStarted = true;
  assert.equal((await send("lane-a", { parent: true })).reason, `Harborwall can't name your parent: ${nameless("lane-a", "m1")}`);
  assert.equal((await send("lane-a", { agent: "a-orch" })).reason, `Harborwall can't tell whether a-orch on jetragon is above you: ${nameless("lane-a", "m1")}`);
});

void test("a chain that stops at an agent without a name says so", async (context) => {
  const { listed, send, world } = host(context);
  world.agents.push({ name: "lane-deep", node: "m1", parent: "lane-a" });
  listed("lane-a").parent = undefined;
  listed("lane-a").unnamed = true;
  assert.equal((await send("lane-deep", { agent: "b-orch" })).reason, `Harborwall can't tell whether b-orch on um870 is above you: ${nameless("lane-a", "m1")}`);
});

void test("an agent without a name that may be under the sender is named in the no", async (context) => {
  const { world, send } = host(context);
  world.agents.push({ name: "stray", node: "m1", unnamed: true });
  assert.equal((await send("lead", { agent: "b-orch" })).outcome, "delivered");
  world.agents.splice(world.agents.findIndex((agent) => agent.name === "helper"), 1);
  const role = "b-orch on um870 isn't above you, and Harborwall can't tell whether you are an orchestrator: ";
  assert.equal((await send("lead", { agent: "b-orch" })).reason, role + nameless("stray", "m1"));
  world.agents.push({ name: "stray-two", node: "m1", unnamed: true });
  assert.equal((await send("lead", { agent: "b-orch" })).reason, `${role}${nameless("stray", "m1")}, and 1 more has none`);
});

void test("an agent without a name that decides nothing changes no answer", async (context) => {
  const { world, listed, send } = host(context);
  world.agents.push({ name: "stray", node: "m1", unnamed: true });
  // Only while the target's role is unsaved could the stray, under it, change the answer.
  assert.equal((await send("a-orch", { agent: "lane-b" })).reason,
    `lane-b on um870 isn't in your chain, and Harborwall can't tell whether it is an orchestrator: ${nameless("stray", "m1")}`);
  listed("lane-b").role = "lane";
  assert.equal((await send("a-orch", { agent: "lane-b" })).reason, ORCHESTRATOR);
  assert.equal((await send("lane-a", { agent: "lane-b" })).reason, LANE);
});

void test("a hidden unnamed agent neither appears in a refusal nor makes it uncertain", async (context) => {
  const { world, send, listed } = host(context);
  world.agents.push({ name: "private-pane", node: listed("lane-a").node, unnamed: true });
  world.hidden.add("pane-private-pane");
  assert.equal((await send("a-orch", { agent: "lane-b" })).reason, ORCHESTRATOR);
  assert.equal((await send("private-pane", { parent: true })).reason, "you have no parent");
});

void test("an unnamed agent of unknown visibility makes the host wait without naming it", async (context) => {
  const { world, send, listed } = host(context);
  world.agents.push({ name: "unclear", node: listed("lane-a").node, unnamed: true });
  world.hiddenUnread.add("pane-unclear");
  assert.equal((await send("a-orch", { agent: "lane-b" })).reason, UNTOLD);
  listed("lane-a").parent = undefined;
  listed("lane-a").unnamed = true;
  world.hiddenUnread.add("pane-lane-a");
  assert.equal((await send("lane-a", { parent: true })).reason, UNTOLD);
});

void test("a list of unnamed agents counts only visible ones", async (context) => {
  const { world, send, listed } = host(context);
  world.agents.push({ name: "private-pane", node: listed("lane-a").node, unnamed: true }, { name: "stray", node: listed("lane-a").node, unnamed: true });
  world.hidden.add("pane-private-pane");
  assert.equal((await send("a-orch", { agent: "lane-b" })).reason,
    `lane-b on ${listed("lane-b").node} isn't in your chain, and Harborwall can't tell whether it is an orchestrator: ${nameless("stray", listed("lane-a").node)}`);
});

void test("an unnamed sender with no identity status gets a wait", async (context) => {
  const { listed, send } = host(context);
  Object.assign(listed("lane-a"), { parent: undefined, unnamed: true, identityAbsent: true });
  assert.equal((await send("lane-a", { parent: true })).reason, UNTOLD);
});

void test("an unreadable role takes precedence over an unnamed agent at the end of a walk", async (context) => {
  const { world, listed, send } = host(context);
  world.agents.push({ name: "lane-deep", node: listed("lane-a").node, parent: "lane-a" });
  Object.assign(listed("lane-a"), { parent: undefined, unnamed: true });
  world.roleUnread.add("c-lane-deep");
  assert.equal((await send("lane-deep", { agent: "b-orch" })).reason, UNTOLD);
});

void test("a repeated ID cannot rule out delivery while the store is unavailable", async (context) => {
  const { world, send } = host(context);
  const request = { agent: "lane-a", requestId: "once" };
  assert.equal((await send("a-orch", request)).outcome, "pending");
  assert.partialDeepStrictEqual(await send("a-orch", request, false),
    { outcome: "not-confirmed", reason: "the host can't keep messages" });
  assert.equal(world.sent.length, 1);
});

void test("an unread sender role cannot authorize a send inferred from the name or children", async (context) => {
  const { world, send } = host(context);
  for (const sender of ["a-orch", "lead"]) {
    world.roleUnread.add(`c-${sender}`);
    assert.equal((await send(sender, { agent: "b-orch" })).reason, UNTOLD);
  }
  assert.equal(world.sent.length, 0);
});

void test("an unread target role cannot authorize a send inferred from the name or children", async (context) => {
  const { world, send } = host(context);
  for (const target of ["b-orch", "lead"]) {
    world.roleUnread.add(`c-${target}`);
    assert.equal((await send("a-orch", { agent: target })).reason, UNTOLD);
  }
  assert.equal(world.sent.length, 0);
});

void test("a hidden unsettled row cannot delay a message to the director inbox", async (context) => {
  const { world, listed, send } = host(context);
  listed("boss").unsettled = true;
  world.hidden.add("pane-boss");
  assert.equal((await send("a-orch", { parent: true })).outcome, "delivered");
  assert.equal(world.posted.length, 1);
});

void test("a machine filter limits name search but not the machines reported for a chain refusal", async (context) => {
  const { world, listed, send } = host(context);
  world.away.add(listed("a-orch").node);
  const machine = listed("lane-b").node;
  assert.partialDeepStrictEqual(await send("lane-a", { agent: "lane-b", machine }), {
    outcome: "refused", reason: UNTOLD, unsearched: [listed("a-orch").node],
  });
  assert.partialDeepStrictEqual(await send("lane-a", { agent: "missing", machine }), {
    outcome: "refused", reason: `no agent named missing on ${machine}`, unsearched: [],
  });
});

void test("an inbox ID conflict is unconfirmed after its message record failed to save", async (context) => {
  const { world, send, store } = host(context);
  world.fail = "before";
  context.mock.method(store, "posted", () => { throw new Error("could not save message record"); });
  const request = { parent: true, requestId: "inbox-id" };
  assert.equal((await send("a-orch", request)).outcome, "delivered");
  assert.partialDeepStrictEqual(await send("a-orch", { ...request, text: "new text" }), {
    outcome: "not-confirmed",
    reason: AGENT_MESSAGE_ID_CONFLICT,
  });
  assert.equal(world.posted.length, 1);
});

void test("an inbox-only ID checks the original target and options before routing a retry", async (context) => {
  const { world, send, store } = host(context);
  world.fail = "before";
  context.mock.method(store, "posted", () => { throw new Error("could not save message record"); });
  const request = { parent: true, requestId: "inbox-only" };
  assert.equal((await send("a-orch", request)).outcome, "delivered");
  assert.equal((await send("a-orch", request)).outcome, "delivered");
  for (const retry of [{ agent: "lane-a" }, { agent: "lane-a", text: "different" },
    { parent: true, question: true }, { parent: true, text: "different" }]) {
    assert.equal((await send("a-orch", { ...retry, requestId: request.requestId })).outcome, "not-confirmed");
  }
  assert.equal(world.posted.length, 1);
  assert.equal(world.sent.length, 0);
});

void test("an unsettled identity with no session role cannot authorize an orchestrator", async (context) => {
  const { listed, send, world } = host(context);
  listed("a-orch").unsettled = true;
  listed("a-orch").role = "lane";
  assert.equal((await send("a-orch", { agent: "b-orch" })).reason, UNTOLD);
  assert.equal(world.sent.length, 0);
});

void test("an unread sender role can write upward only to an orchestrator", async (context) => {
  const { listed, send, world } = host(context);
  listed("a-orch").role = "lane";
  world.roleUnread.add("c-lane-a");
  assert.equal((await send("lane-a", { agent: "a-orch" })).reason, UNTOLD);
  listed("a-orch").role = "orchestrator";
  assert.equal((await send("lane-a", { agent: "a-orch" })).outcome, "delivered");
  assert.equal(world.sent.length, 0);
});

void test("agent messages use the proven recipient and sender roles for inbox routing", async (context) => {
  const { world, listed, send, hostInbox } = host(context);
  listed("boss").role = "lane";
  const text = "From director. To orchestrators box.";
  const routes = [["lane-a", "a-orch", "lanes"], ["a-orch", "b-orch", "orchestrators"],
    ["boss", "b-orch", "orchestrators"], ["helper", "lead", "lanes"]] as const;
  for (const [from, to, box] of routes) {
    assert.equal((await send(from, { agent: to, text, question: true })).outcome, "delivered");
    const page = hostInbox.openEntries({ ref: { kind: "cairn", node: listed(to).node, value: `c-${to}` } }, box);
    assert.equal(page.kind, "open");
    assert.partialDeepStrictEqual(page.entries.find(item => item.entry.kind === "message" && item.entry.senderName === from)?.entry,
      { text, box, senderName: from, question: true });
  }
  for (const address of [{ agent: "boss" }, { parent: true }]) assert.equal((await send("a-orch", { ...address, text })).outcome, "delivered");
  assert.equal(world.posted.length, 2);
  assert.equal((await send("a-orch", { agent: "lane-a", text })).outcome, "pending");
  assert.deepEqual(world.sent.map(row => row.text), [text]);
});

void test("an offline parent needs a saved orchestrator role and a bound reference", async (context) => {
  const { world, listed, send, hostInbox } = host(context);
  const sendParent = async () => (await send("lane-a", { parent: true })).outcome;
  world.away.add("jetragon");
  assert.equal(await sendParent(), "pending");
  listed("a-orch").role = "orchestrator";
  listed("lane-a").sessionLink = true;
  assert.equal(await sendParent(), "pending");
  const bind = (node: string, name: string) => hostInbox.bindAlias({ ref: { kind: "cairn", node, value: `c-${name}` },
    provenAlias: { kind: "session", node, value: JSON.stringify(["claude", `s-${name}`]) } });
  assert.equal(bind("jetragon", "a-orch").kind, "bound");
  assert.equal(await sendParent(), "delivered");
  listed("lane-a").sessionLink = false;
  assert.equal(await sendParent(), "delivered");
  listed("lane-a").sessionLink = true;
  listed("a-orch").role = "lane";
  world.sessionRole = "orchestrator";
  assert.equal(await sendParent(), "pending");
  assert.equal(world.sent.length, 3);
  Object.assign(listed("lane-a"), { parent: "boss", sessionLink: true });
  listed("boss").role = "lane";
  world.away.add("m5");
  assert.equal(bind("m5", "boss").kind, "bound");
  assert.equal(await sendParent(), "delivered");
  assert.equal(world.posted.length, 1);
});

void test("direct inbox retries check the whole request and unreadable inboxes refuse", async (context) => {
  const { world, listed, send, store, hostInbox } = host(context);
  const message = { requestId: "inbox-retry", agent: "b-orch" };
  world.fail = "after";
  context.mock.method(store, "posted", () => { throw new Error("legacy receipt write failed"); });
  for (const attempt of ["initial", "retry"]) assert.equal((await send("a-orch", message)).outcome, "delivered", attempt);
  for (const [from, retry] of [["boss", message], ["a-orch", { ...message, text: "changed" }],
    ["a-orch", { ...message, question: true }], ["a-orch", { ...message, agent: "lane-a" }],
    ["a-orch", { requestId: message.requestId, parent: true }]] as const) {
    assert.equal((await send(from, retry)).reason, AGENT_MESSAGE_ID_CONFLICT);
  }
  world.away.add(listed("a-orch").node);
  assert.partialDeepStrictEqual(await send("a-orch", message), { outcome: "not-confirmed", reason: "Inbox receipt unavailable. Retry with the same ID" });
  const page = hostInbox.openEntries({ ref: { kind: "cairn", node: listed("b-orch").node, value: "c-b-orch" } }, "orchestrators");
  assert.equal(page.kind, "open");
  assert.equal(page.entries.length, 1);
  world.away.clear();
  world.inboxUnreadable = true;
  assert.match((await send("a-orch", { agent: "b-orch" })).reason ?? "", /inbox/i);
  assert.equal(world.sent.length, 0);
});

void test("urgent messages commit only for authorized orchestrator or director targets", async (context) => {
  const { world, listed, send, hostInbox, store, audit, prompt: bypass } = host(context);
  const urgent = { kind: "live-fault", reason: "Service stopped" } as const;
  const text = "Private incident details";
  for (const [from, to, prompt] of [["lane-a", "a-orch", "typed"], ["a-orch", "b-orch", "pending"],
    ["boss", "b-orch", "unconfirmed"]] as const) {
    const requestId = `fault-${from}`;
    const request = { requestId, agent: to, text, urgent };
    bypass.send = (recipient, entryId) => {
      const page = hostInbox.openEntries({ ref: { kind: "cairn", node: listed(to).node, value: `c-${to}` } },
        from === "lane-a" ? "lanes" : "orchestrators");
      assert.equal(page.kind, "open");
      const entry = page.entries.find(item => "senderName" in item.entry && item.entry.senderName === from && item.entry.text === text);
      assert.ok(entry);
      assert.partialDeepStrictEqual(entry.entry, { urgent });
      assert.equal(recipient.value, `c-${to}`);
      assert.equal(entryId, entry.entry.id);
      if (prompt !== "pending") hostInbox.urgentAttempt(entryId, "attempt", entryId);
      if (prompt === "typed") hostInbox.urgentAttempt(entryId, "typed", entryId);
      return prompt;
    };
    assert.partialDeepStrictEqual(await send(from, request), { outcome: "delivered", urgentPrompt: prompt });
    bypass.send = () => { assert.fail("A retry must not type again"); };
    assert.partialDeepStrictEqual(await send(from, request, false), { outcome: "delivered", urgentPrompt: prompt });
    for (const retry of [{ requestId, agent: to, text }, { ...request, urgent: { ...urgent, reason: "Changed" } }]) {
      assert.equal((await send(from, retry)).reason, AGENT_MESSAGE_ID_CONFLICT);
    }
    assert.match(audit.at(-1) ?? "", new RegExp(`${from}.*${urgent.reason}`));
    assert.match(audit.at(-1) ?? "", /\d{4}-\d\d-\d\dT/);
    assert.ok(!audit.at(-1)?.includes(text));
  }
  for (const [address, prompt, label] of [[{ agent: "boss" }, "typed", "name"], [{ parent: true }, "pending", "parent"]] as const) {
    const requestId = `fault-boss-${label}`;
    const request = { requestId, ...address, text, urgent };
    bypass.send = (recipient, entryId) => {
      assert.equal(recipient.value, "c-boss");
      assert.equal(entryId, requestId);
      assert.partialDeepStrictEqual(world.posted.find(entry => entry.id === requestId), { urgent, text });
      world.directorUrgent.set(entryId, prompt);
      return prompt;
    };
    assert.partialDeepStrictEqual(await send("a-orch", request), { outcome: "delivered", urgentPrompt: prompt });
    bypass.send = () => { assert.fail("A director urgent retry must not type again"); };
    assert.partialDeepStrictEqual(await send("a-orch", request, false), { outcome: "delivered", urgentPrompt: prompt });
    for (const retry of [{ requestId, ...address, text }, { ...request, urgent: { ...urgent, reason: "Changed" } }]) {
      assert.equal((await send("a-orch", retry)).reason, AGENT_MESSAGE_ID_CONFLICT);
    }
  }
  world.away.add("m5");
  const unlisted = { requestId: "fault-boss-unlisted", agent: "boss", text, urgent };
  bypass.send = (recipient, entryId) => {
    assert.equal(recipient.value, "c-boss");
    world.directorUrgent.set(entryId, "typed");
    return "typed";
  };
  assert.match((await send("a-orch", { agent: "boss", text })).reason ?? "", /use cairn director post/u);
  assert.partialDeepStrictEqual(await send("a-orch", unlisted), { outcome: "delivered", urgentPrompt: "typed" });
  world.away.delete("m5");
  for (const [from, address, fault] of [["a-orch", { agent: "lane-a" }, urgent], ["lane-a", { agent: "b-orch" }, urgent],
    ["lane-a", { parent: true }, { ...urgent, reason: "Bad\nreason" }]] as const) {
    const requestId = `refused-${String(address.agent ?? "parent")}-${from}`;
    assert.equal((await send(from, { ...address, requestId, urgent: fault })).outcome, "refused");
    assert.deepEqual(store.targetOf(requestId), {});
    const sender = { kind: "cairn" as const, node: listed(from).node, value: `c-${from}` };
    assert.equal(hostInbox.receipt({ id: requestId, senderRef: sender, written: "", text, question: false, urgent: fault }).kind, "missing");
  }
  assert.equal(world.posted.length, 3);
  assert.equal(world.sent.length, 0);
  assert.equal(audit.length, 6);
});

void test("urgent retries do not prompt again after a replayed send receipt", async context => {
  const { send, prompt, hostInbox, audit } = host(context);
  const request = { requestId: "fault-replay", agent: "a-orch", urgent: { kind: "live-fault", reason: "Service stopped" } } as const;
  let attempts = 0;
  prompt.send = (_ref, entryId) => {
    attempts += 1;
    hostInbox.urgentAttempt(entryId, "attempt", entryId);
    hostInbox.urgentAttempt(entryId, "typed", entryId);
    return "typed";
  };
  assert.equal((await send("lane-a", request)).urgentPrompt, "typed");
  context.mock.method(hostInbox, "receipt", () => ({ kind: "missing" }));
  assert.partialDeepStrictEqual(await send("lane-a", request), { outcome: "delivered", urgentPrompt: "typed" });
  assert.equal(attempts, 1);
  assert.equal(audit.length, 1);
});

void test("a stored urgent send stays unconfirmed if its sender pane disappears", async context => {
  const { world, listed, prompt, send } = host(context);
  const request = { requestId: "fault-retry", agent: "a-orch", urgent: { kind: "live-fault", reason: "Service stopped" } } as const;
  world.fail = "after";
  prompt.send = () => { throw new Error("Cannot find recipient"); };
  assert.partialDeepStrictEqual(await send("lane-a", request), { outcome: "delivered", urgentPrompt: "pending" });
  for (const obscure of [() => { world.inboxUnreadable = true; }, () => { world.away.add(listed("lane-a").node); }]) {
    obscure();
    assert.partialDeepStrictEqual(await send("lane-a", request), { outcome: "not-confirmed", reason: "Inbox receipt unavailable. Retry with the same ID" });
    world.inboxUnreadable = false;
  }
});
