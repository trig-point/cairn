import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";

import type { AgentIdentityRecord } from "../src/agent-identities.ts";
import { stamp, stampFeedEvent, type AgentIdentityStamp } from "../src/agent-identity-binder.ts";

type Kind = "claude" | "codex";

type LiveAgent = {
  terminal: string;
  pane: string;
  kind: Kind;
  /** The conversation herdr lists for this agent; null until a session is reported. */
  conversation: string | null;
  /** A web-spawned Codex's recorded thread, listed only after its first turn. */
  pendingThread: string | null;
  name: string | null;
};

type Capture = Readonly<{
  list: readonly RawAgentSnapshot[];
  /** Ground truth at capture: which Cairn agent ID minted each listed conversation. */
  owners: ReadonlyMap<string, string>;
}>;

type Command =
  | Readonly<{ op: "spawn"; kind: Kind; outcome: "ok" | "lost-reply" | "pre-write-refusal" }>
  | Readonly<{ op: "turn" | "clear" | "close" | "duplicate-resume" | "event"; pick: number }>
  | Readonly<{ op: "hand-start"; kind: Kind; withSession: boolean }>
  | Readonly<{ op: "rename"; pick: number; name: string | null }>
  | Readonly<{ op: "replace"; pick: number; withSession: boolean }>
  | Readonly<{ op: "restart" }>
  | Readonly<{ op: "capture" }>
  | Readonly<{ op: "hand-over"; pick: number }>;

type Binder = (agents: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[]) => readonly AgentIdentityStamp[];

const commandArbitrary: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ op: fc.constant("spawn" as const), kind: fc.constantFrom<Kind>("claude", "codex"), outcome: fc.constantFrom("ok" as const, "lost-reply" as const, "pre-write-refusal" as const) }),
  fc.record({ op: fc.constantFrom("turn" as const, "clear" as const, "close" as const, "duplicate-resume" as const, "event" as const), pick: fc.nat() }),
  fc.record({ op: fc.constant("hand-start" as const), kind: fc.constantFrom<Kind>("claude", "codex"), withSession: fc.boolean() }),
  fc.record({ op: fc.constant("rename" as const), pick: fc.nat(), name: fc.option(fc.constantFrom("lane-a", "lane-b", "orch"), { nil: null }) }),
  fc.record({ op: fc.constant("replace" as const), pick: fc.nat(), withSession: fc.boolean() }),
  fc.constant({ op: "restart" as const }),
  fc.constant({ op: "capture" as const }),
  fc.constant({ op: "capture" as const }),
  fc.record({ op: fc.constant("hand-over" as const), pick: fc.nat() }),
);

function cairnId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function snapshotOf(agent: LiveAgent): RawAgentSnapshot {
  return {
    terminal_id: agent.terminal,
    pane_id: agent.pane,
    workspace_id: agent.pane.split(":")[0] ?? "w",
    agent_status: "idle",
    agent: agent.kind,
    name: agent.name,
    ...(agent.conversation === null
      ? {}
      : { agent_session: { agent: agent.kind, source: `herdr:${agent.kind}`, kind: "id", value: agent.conversation } }),
  };
}

/** Written apart from the binder: a listed tuple binds only when listed once and held by one record. */
function referenceStamps(list: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[]): readonly AgentIdentityStamp[] {
  const tupleOf = (agent: RawAgentSnapshot): string | undefined => {
    const session = agent.agent_session;
    return session === undefined || session === null || session.agent !== agent.agent
      ? undefined
      : `${session.agent}|${session.source}|${session.kind}|${session.value}`;
  };
  return list.map((agent) => {
    const tuple = tupleOf(agent);
    if (tuple === undefined) {
      return { cairnAgentId: null, status: "none" };
    }
    const holders = records.filter((record) =>
      `${record.tuple.agent}|${record.tuple.source}|${record.tuple.kind}|${record.tuple.value}` === tuple);
    const listedTimes = list.filter((other) => tupleOf(other) === tuple).length;
    if (holders.length === 0) {
      return { cairnAgentId: null, status: "none" };
    }
    return holders.length === 1 && listedTimes === 1
      ? { cairnAgentId: holders[0]?.cairnAgentId ?? null, status: "bound" }
      : { cairnAgentId: null, status: "unproven" };
  });
}

/** The herdr world a run drives; each method is one generated operation. */
class WorldModel {
  public readonly agents: LiveAgent[] = [];
  public records: AgentIdentityRecord[] = [];
  public readonly owners = new Map<string, string>();
  public readonly captures: Capture[] = [];
  private counter = 0;
  private readonly binder: Binder;
  private readonly throughFeed: boolean;

  public constructor(binder: Binder, throughFeed: boolean) {
    this.binder = binder;
    this.throughFeed = throughFeed;
  }

  public apply(command: Command): void {
    switch (command.op) {
      case "spawn":
        this.spawn(command.kind, command.outcome);
        return;
      case "turn":
        this.withAgent(command.pick, (agent) => {
          if (agent.pendingThread !== null) {
            agent.conversation = agent.pendingThread;
            agent.pendingThread = null;
          }
        });
        return;
      case "clear":
        this.withAgent(command.pick, (agent) => this.newConversation(agent, true, "cleared-session"));
        return;
      case "replace":
        // herdr saw the exit, so the same-kind replacement carries only its own session, if any.
        this.withAgent(command.pick, (agent) => this.newConversation(agent, command.withSession, "replacement-session"));
        return;
      case "close":
        this.withAgent(command.pick, (agent) => this.agents.splice(this.agents.indexOf(agent), 1));
        return;
      case "hand-start":
        this.agents.push(this.agent(command.kind, command.withSession ? this.fresh("hand-session") : null, this.fresh("w2:p")));
        return;
      case "rename":
        this.withAgent(command.pick, (agent) => {
          agent.name = command.name;
        });
        return;
      case "restart":
        this.restart();
        return;
      case "duplicate-resume":
        this.withAgent(command.pick, (agent) => {
          if (agent.conversation !== null) {
            this.agents.push({ ...agent, terminal: this.fresh("term"), pane: this.fresh("w3:p"), pendingThread: null });
          }
        });
        return;
      case "event":
        this.withAgent(command.pick, (agent) => this.checkEventPassesThrough(agent));
        return;
      case "capture":
        this.captures.push({ list: this.agents.map(snapshotOf), owners: new Map(this.owners) });
        return;
      case "hand-over":
        this.handOverOne(command.pick);
        return;
    }
  }

  public finish(): void {
    for (const capture of this.captures.splice(0)) {
      this.handOver(capture);
    }
    this.handOver({ list: this.agents.map(snapshotOf), owners: this.owners });
  }

  private fresh(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${String(this.counter)}`;
  }

  private agent(kind: Kind, conversation: string | null, pane: string): LiveAgent {
    return { terminal: this.fresh("term"), pane, kind, conversation, pendingThread: null, name: null };
  }

  private withAgent(index: number, change: (agent: LiveAgent) => void): void {
    const agent = this.agents.length === 0 ? undefined : this.agents[index % this.agents.length];
    if (agent !== undefined) {
      change(agent);
    }
  }

  private newConversation(agent: LiveAgent, withSession: boolean, prefix: string): void {
    agent.conversation = withSession ? this.fresh(prefix) : null;
    agent.pendingThread = null;
  }

  private spawn(kind: Kind, outcome: "ok" | "lost-reply" | "pre-write-refusal"): void {
    const id = cairnId(this.counter + 1);
    const conversation = this.fresh(kind === "claude" ? "claude-session" : "codex-thread");
    const pane = this.fresh("w1:p");
    this.owners.set(conversation, id);
    if (outcome === "pre-write-refusal") {
      return;
    }
    this.records.push({
      cairnAgentId: id,
      herdrSession: "default",
      agentKind: kind,
      tuple: { agent: kind, source: `herdr:${kind}`, kind: "id", value: conversation },
      launchPaneId: pane,
    });
    const launched = this.agent(kind, kind === "claude" ? conversation : null, pane);
    launched.pendingThread = kind === "codex" ? conversation : null;
    launched.name = "lane-a";
    this.agents.push(launched);
  }

  /** No process survives; each conversation herdr resumes comes back in a new terminal. */
  private restart(): void {
    const resumed = this.agents.filter((agent) => agent.conversation !== null);
    this.agents.length = 0;
    for (const agent of resumed) {
      this.agents.push({ ...agent, terminal: this.fresh("term"), name: null });
    }
  }

  private checkEventPassesThrough(agent: LiveAgent): void {
    if (!this.throughFeed) {
      return;
    }
    const event: RawFeedEvent = { event: "pane.agent_detected", data: { pane_id: agent.pane, workspace_id: "w1", agent: agent.kind } };
    assert.equal(stampFeedEvent(event, { kind: "ok", records: this.records }, "default").event, event, "an event never carries or changes identity");
  }

  private handOverOne(index: number): void {
    if (this.captures.length === 0) {
      return;
    }
    const [capture] = this.captures.splice(index % this.captures.length, 1);
    if (capture !== undefined) {
      this.handOver(capture);
    }
  }

  private handOver(capture: Capture): void {
    const stamps = this.throughFeed ? feedStamps(capture.list, this.records) : this.binder(capture.list, this.records);
    assert.deepEqual(stamps, referenceStamps(capture.list, this.records), "stamps are a function of the list and the records alone");
    checkBoundIds(capture, stamps);
    // The hint writer's effect: display hints follow the list, and must never change a stamp.
    this.records = this.records.map((record) => {
      const listed = capture.list[stamps.findIndex((entry) => entry.cairnAgentId === record.cairnAgentId)];
      return listed === undefined ? record : { ...record, lastBoundTerminalId: listed.terminal_id, lastBoundPaneId: listed.pane_id };
    });
  }
}

function checkBoundIds(capture: Capture, stamps: readonly AgentIdentityStamp[]): void {
  const boundIds = new Set<string>();
  stamps.forEach((entry, index) => {
    if (entry.status !== "bound" || entry.cairnAgentId === null) {
      return;
    }
    const conversation = capture.list[index]?.agent_session?.value;
    assert.equal(
      conversation === undefined ? undefined : capture.owners.get(conversation),
      entry.cairnAgentId,
      "a bound ID is the one minted for the conversation this agent carried at capture",
    );
    assert.equal(boundIds.has(entry.cairnAgentId), false, "no two agents share a bound ID");
    boundIds.add(entry.cairnAgentId);
  });
}

/** Runs one world and checks every list it hands over; `throughFeed` exercises stampFeedEvent too. */
function runWorld(commands: readonly Command[], binder: Binder, throughFeed: boolean): void {
  const world = new WorldModel(binder, throughFeed);
  for (const command of commands) {
    world.apply(command);
  }
  world.finish();
}

function feedStamps(list: readonly RawAgentSnapshot[], records: readonly AgentIdentityRecord[]): readonly AgentIdentityStamp[] {
  const stamped = stampFeedEvent({ event: "agent.list", agents: list }, { kind: "ok", records }, "default").event;
  if (stamped.event !== "agent.list") {
    throw new Error("a list came back as another event");
  }
  const labels = stamped.agents.map((agent) => ({
    cairnAgentId: agent.cairn_agent_id ?? null,
    status: agent.cairn_agent_id_status ?? "none",
  }));
  // The label may only move none to unproven; it never adds or removes a binding.
  return labels.map((entry, index) => entry.status === "unproven" && stamp(list, records)[index]?.status === "none"
    ? { cairnAgentId: null, status: "none" as const }
    : entry);
}

const worlds = fc.array(commandArbitrary, { minLength: 1, maxLength: 60 });

void test("model comparison: every bound stamp names the conversation's minted ID, and no two agents share one", () => {
  fc.assert(fc.property(worlds, (commands) => {
    runWorld(commands, stamp, true);
  }), { numRuns: 400 });
});

void test("hint invariance: changing any record's pane, terminal or name hint never changes a stamp", () => {
  const hints = fc.record({
    launchPaneId: fc.option(fc.constantFrom("w1:p1", "w1:p2", "w9:p9"), { nil: undefined }),
    lastBoundTerminalId: fc.option(fc.constantFrom("term-1", "term-2", "term-9"), { nil: undefined }),
    lastBoundPaneId: fc.option(fc.constantFrom("w1:p1", "w9:p9"), { nil: undefined }),
    lastName: fc.option(fc.constantFrom("lane-a", "orch"), { nil: undefined }),
  });
  fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom<Kind>("claude", "codex"), fc.constantFrom("s1", "s2", "s3"), fc.option(fc.constantFrom("s1", "s2", "s3", "s4"), { nil: null }), fc.constantFrom("term-1", "term-2", "term-3")), { maxLength: 6 }), fc.array(hints, { minLength: 6, maxLength: 6 }), fc.array(hints, { minLength: 6, maxLength: 6 }), (rows, firstHints, secondHints) => {
    const records = rows.map(([kind, value], index) => ({
      cairnAgentId: cairnId(index + 1),
      herdrSession: "default",
      agentKind: kind,
      tuple: { agent: kind, source: `herdr:${kind}`, kind: "id", value },
    }));
    const list = rows.map(([kind, , listed, terminal], index) => snapshotOf({
      terminal, pane: `w1:p${String(index + 1)}`, kind, conversation: listed, pendingThread: null, name: null,
    }));
    const withHints = (all: typeof firstHints): AgentIdentityRecord[] => records.map((record, index) => {
      const hint = all[index] ?? {};
      return Object.fromEntries(Object.entries({ ...record, ...hint }).filter(([, value]) => value !== undefined)) as unknown as AgentIdentityRecord;
    });
    assert.deepEqual(stamp(list, withHints(firstHints)), stamp(list, withHints(secondHints)));
  }), { numRuns: 400 });
});
