import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { MuseSessions } from "@cairn/connector";

import { fleetParentRefFromWire, fleetParentRefKey, type AgentStateMessage, type FleetParentRefWire } from "@cairn/contract";

import { FeedConsumer } from "../src/feed/index.ts";
import { parentRefForSnapshot } from "../src/feed/mapping.ts";
import { HARNESS_SWITCH_SCHEMA, harnessSuccessors } from "../src/harness-successors.ts";
import { openAsks } from "../src/operator-asks.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
} from "../src/feed/types.ts";

class ScriptedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      this.listener = undefined;
    };
  }

  public open(): void {
    this.lifecycle?.open(1);
  }

  public emit(event: RawFeedEvent): void {
    if (this.listener === undefined) {
      throw new Error("no feed listener");
    }
    this.listener(event);
  }
}

const CHILD_NODE = "jetliner";

function snapshot(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "term_lane",
    agent_status: "working",
    agent: "codex",
    pane_id: "w1:p2",
    workspace_id: "w1",
    name: "cairn-web-lane",
    agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session-lane" },
    ...overrides,
  };
}

function contextWith(namesByTerminalId: Readonly<Record<string, string>>) {
  return {
    nodeId: CHILD_NODE,
    nameForTerminalId: (terminalId: string) => namesByTerminalId[terminalId],
  };
}

const emptyContext = contextWith({});

const switchRef = (value: string) => ({ kind: "cairn" as const, node: "parent-node", value });
const firstParent = switchRef("first-parent");
const secondParent = switchRef("second-parent");
const lastParent = switchRef("last-parent");
const chosenParent = switchRef("chosen-parent");
const firstSession = { kind: "session", node: firstParent.node, value: JSON.stringify(["codex", `session-${firstParent.value}`]) } as const;
const nameRef = { kind: "name", node: firstParent.node, value: firstParent.value } as const;
const childRef = { kind: "session", node: CHILD_NODE, value: JSON.stringify(["codex", "session-lane"]) } as const;
const asParent = (ref: NonNullable<RawAgentSnapshot["parent_link"]>["ref"]) => ({ parent_link: { ref, label: ref.value } });
const namedParent = { parent_node: nameRef.node, parent_name: nameRef.value };

for (const condition of ["an abandoned attempt", "a middle session reference", "a rolled-back handover", "an unreadable table"] as const) {
  void test(`successor lookup handles ${condition}`, async context => {
    const folder = await mkdtemp(join(tmpdir(), "successor-reader-"));
    const db = openAsks(join(folder, "asks.sqlite"));
    context.after(async () => { db.close(); await rm(folder, { recursive: true, force: true }); });
    const reports: Error[] = [];
    let openBad = false;
    const reader = harnessSuccessors(() => {
      if (openBad) throw new Error("Asks database unavailable");
      return db;
    }, error => reports.push(error));
    const { successor } = reader;
    const identity = (ref: typeof firstParent) => ({ ref, sessionRef: { kind: "session" as const, node: ref.node,
      value: JSON.stringify(["codex", ref.value]) } });
    const middle = identity(secondParent);
    const insert = (id: string, from: ReturnType<typeof identity> | { ref: typeof middle.sessionRef; sessionRef: typeof middle.sessionRef }, to: typeof firstParent | null) =>
      db.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run(id, from.ref.value,
        JSON.stringify({ predecessor: from, children: [] }), to === null ? null : JSON.stringify(identity(to)));
    insert("first", identity(firstParent), secondParent);
    if (condition === "an abandoned attempt") insert("abandoned", middle, null);
    if (condition === "a rolled-back handover") db.exec("BEGIN IMMEDIATE");
    insert("second", condition === "a middle session reference" ? { ...middle, ref: middle.sessionRef } : middle, lastParent);
    assert.deepEqual(successor(firstParent)?.ref, lastParent);
    if (condition === "a rolled-back handover") {
      db.exec("ROLLBACK");
      assert.deepEqual(successor(firstParent)?.ref, secondParent);
    }
    if (condition !== "an unreadable table") return;
    for (let episode = 1; episode <= 2; episode++) {
      db.exec("ALTER TABLE harness_switches RENAME TO hidden_switches");
      assert.equal(successor(firstParent), undefined);
      assert.equal(successor(secondParent), undefined);
      assert.equal(reports.length, episode);
      db.exec("ALTER TABLE hidden_switches RENAME TO harness_switches");
      assert.deepEqual(successor(firstParent)?.ref, lastParent);
    }
    openBad = true;
    assert.deepEqual(reader.predecessors(lastParent), []);
    assert.deepEqual(reader.inboxPredecessors([fleetParentRefKey(fleetParentRefFromWire(lastParent))]), []);
    assert.equal(reader.pending(firstParent), false);
    assert.equal(reports.length, 3);
    openBad = false;
    assert.deepEqual(successor(firstParent)?.ref, lastParent);
    openBad = true;
    assert.equal(successor(firstParent), undefined);
    assert.equal(reports.length, 4);
  });
}

for (const condition of ["cycle", "link into a cycle", "damaged row", "same name on one chain", "unrelated database write"] as const) {
  void test(`the successor reader isolates ${condition} from other links`, async context => {
    const folder = await mkdtemp(join(tmpdir(), "switch-rows-"));
    const path = join(folder, "asks.sqlite");
    const database = openAsks(path);
    context.after(async () => { database.close(); await rm(folder, { recursive: true, force: true }); });
    const other = switchRef("other-agent"), next = switchRef("other-successor");
    const identity = (ref: typeof firstParent) => ({ ref, name: ref.value === other.value ? ref.value : nameRef.value, agentId: ref.value,
      sessionRef: { kind: "session", node: ref.node, value: JSON.stringify(["codex", ref.value]) } });
    const save = (from: typeof firstParent, to: unknown) => database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)")
      .run(from.value, from.value, JSON.stringify({ predecessor: identity(from), children: [childRef] }), JSON.stringify(to));
    save(other, identity(next));
    if (condition === "cycle" || condition === "link into a cycle") {
      save(firstParent, identity(secondParent)); save(secondParent, identity(firstParent));
      if (condition === "link into a cycle") save(lastParent, identity(firstParent));
    }
    else if (condition === "same name on one chain") { save(firstParent, identity(secondParent)); save(secondParent, identity(lastParent)); }
    else save(firstParent, { ...identity(secondParent), sessionRef: { kind: "session", node: secondParent.node, value: "broken" } });
    const skipped: string[] = [];
    const { successor } = harnessSuccessors(() => database, error => skipped.push(error.message));
    assert.deepEqual(successor(other)?.ref, next);
    assert.deepEqual(successor(nameRef, childRef)?.ref, condition === "same name on one chain" ? lastParent : undefined);
    if (condition === "link into a cycle") assert.equal(successor(lastParent), undefined);
    assert.equal(skipped.length, condition === "link into a cycle" ? 3 : condition === "cycle" ? 2 : condition === "same name on one chain" ? 0 : 1);
    if (condition !== "unrelated database write") return;
    database.prepare("INSERT INTO rail_group_imports VALUES (?)").run("import");
    assert.deepEqual(successor(other)?.ref, next);
    assert.equal(skipped.length, 1);
    const writer = openAsks(path);
    try { writer.prepare("UPDATE harness_switches SET successor_link = ? WHERE id = ?").run(JSON.stringify(identity(lastParent)), other.value); }
    finally { writer.close(); }
    assert.deepEqual(successor(other)?.ref, lastParent);
  });
}
const cases: readonly { name: string; raw: Partial<RawAgentSnapshot>; before: FleetParentRefWire; after: FleetParentRefWire;
  childProven?: boolean; childBound?: boolean; offline?: boolean; reassign?: boolean; chain?: boolean }[] = [
  { name: "the operator previously set the parent", raw: asParent(firstSession), before: firstSession, after: secondParent },
  { name: "the lane holds the Cairn ID", raw: asParent(firstParent), before: firstParent, after: secondParent },
  { name: "the lane holds only the proven name", raw: namedParent, before: nameRef, after: secondParent, childProven: true },
  { name: "the lane binds an ID after its session was saved", raw: namedParent, before: nameRef, after: secondParent, childProven: true, childBound: true },
  { name: "the lane holds an unproven matching name", raw: namedParent, before: nameRef, after: nameRef },
  { name: "the lane machine is offline during the switch", raw: asParent(firstParent), before: firstParent, after: secondParent, offline: true },
  { name: "the operator gives the lane to another parent", raw: asParent(firstParent), before: firstParent, after: chosenParent, reassign: true },
  { name: "a successor has its own successor", raw: asParent(firstParent), before: firstParent, after: lastParent, chain: true },
];

for (const scenario of cases) {
  void test(`a saved harness successor is applied when ${scenario.name}`, async context => {
    const folder = await mkdtemp(join(tmpdir(), "harness-parent-"));
    context.after(() => rm(folder, { recursive: true, force: true }));
    const path = join(folder, "asks.sqlite");
    const identity = (ref: typeof firstParent) => ({ ref, name: ref.value, agentId: `term-${ref.value}`,
      sessionRef: { kind: "session", node: ref.node, value: JSON.stringify(["codex", `session-${ref.value}`]) } });
    const save = (from: typeof firstParent, to?: typeof secondParent) => {
      const database = openAsks(path);
      try {
        const predecessor = { ...identity(from), folder, role: "orchestrator", roleSetter: "operator", parent: null, ticket: null, operatorOnly: false };
        database.prepare(`INSERT INTO harness_switches VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET successor_link = excluded.successor_link`)
          .run(from.value, fleetParentRefKey(fleetParentRefFromWire(from)), JSON.stringify({ predecessor, children: scenario.childProven ? [childRef] : [] }),
            to === undefined ? null : JSON.stringify(identity(to)));
      } finally { database.close(); }
    };
    const inspect = (raw: Partial<RawAgentSnapshot>, expected: FleetParentRefWire, change?: () => void) => {
      const database = openAsks(path);
      const source = new ScriptedSource(CHILD_NODE);
      const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200, successor: harnessSuccessors(() => database).successor });
      const published: AgentStateMessage[] = [];
      consumer.subscribe(({ message }) => { if (message.type === "agent.state") published.push(message); });
      try {
        if (scenario.offline && change !== undefined) {
          change();
          consumer.restateSuccessorParents();
          assert.deepEqual(consumer.getRoster(), []);
        }
        source.open();
        source.emit({ event: "agent.list", agents: [snapshot(raw)] });
        if (!scenario.offline && change !== undefined) {
          change();
          consumer.restateSuccessorParents();
        }
        assert.deepEqual(published.at(-1)?.parentRef, expected);
        assert.deepEqual(consumer.getRoster()[0]?.message.parentRef, expected);
        assert.deepEqual(consumer.agentsOn(CHILD_NODE).get(snapshot(raw).terminal_id)?.parentRef, expected);
      } finally { consumer.close(); database.close(); }
    };
    const raw = { ...(scenario.reassign ? { ...namedParent, ...asParent(chosenParent) } : scenario.raw),
      ...(scenario.childBound ? { cairn_agent_id: "bound-child", cairn_agent_id_status: "bound" as const } : {}) };
    inspect(scenario.raw, scenario.before);
    save(firstParent);
    inspect(scenario.raw, scenario.before);
    inspect(raw, scenario.chain ? secondParent : scenario.after, () => save(firstParent, secondParent));
    if (scenario.chain) inspect(raw, lastParent, () => save(secondParent, lastParent));
    inspect(raw, scenario.after);
  });
}

void test("conflicting Cairn and session switch records cannot choose an inbox heir", context => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  database.exec(HARNESS_SWITCH_SCHEMA);
  const sessionIdentity = { ref: firstSession, sessionRef: firstSession };
  const parentIdentity = { ...sessionIdentity, ref: firstParent };
  const insert = database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)");
  const write = (id: string, predecessor: typeof sessionIdentity | typeof parentIdentity, ref: typeof secondParent) => {
    insert.run(id, predecessor.ref.value, JSON.stringify({ predecessor, children: [] }),
      JSON.stringify({ ref, sessionRef: { ...firstSession, value: JSON.stringify(["codex", ref.value]) } }));
  };
  write("cairn-switch", parentIdentity, secondParent);
  write("session-switch", sessionIdentity, lastParent);
  const reader = harnessSuccessors(() => database);
  const inherited = reader.inboxPredecessors([fleetParentRefKey(fleetParentRefFromWire(secondParent))]);
  assert.deepEqual(inherited, []);
});

void test("cyclic and unsupported switch records affect only references they contain", context => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  database.exec(HARNESS_SWITCH_SCHEMA);
  const unsupported = { ...firstSession, value: '["future-harness","saved-session"]' };
  const identity = (ref: typeof firstParent, sessionRef = firstSession) => ({ ref, sessionRef });
  const first = identity(firstParent), second = identity(secondParent, { ...firstSession, value: '["codex","second-session"]' });
  const save = (id: string, predecessor: typeof first, successor: typeof first) => database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)")
    .run(id, predecessor.ref.value, JSON.stringify({ predecessor, children: [] }), JSON.stringify(successor));
  save("first", first, second);
  save("second", second, first);
  save("unknown-kind", identity(chosenParent, unsupported), identity(lastParent));
  const reader = harnessSuccessors(() => database, () => undefined);
  const status = reader.replacementStatus.snapshot();
  assert.deepEqual([status([firstParent]), status([second.sessionRef]), status([unsupported]), status([chosenParent])],
    ["unreadable", "unreadable", "unreadable", "unreadable"]);
  const healthy = switchRef("healthy");
  assert.equal(status([healthy]), "current");
  assert.deepEqual(reader.readSuccessor(firstParent), { value: undefined, failed: true });
  assert.deepEqual(reader.readSuccessor(healthy), { value: undefined, failed: false });
  assert.deepEqual(reader.directPredecessor([healthy]), { kind: "none" });
});

void test("a qualified snapshot keeps the machine the connector recorded", () => {
  assert.deepEqual(
    parentRefForSnapshot(
      snapshot({
        parent_agent_id: "name:fable-cairn-orch",
        parent_node: "mac",
        parent_name: "fable-cairn-orch",
      }),
      emptyContext,
    ),
    { kind: "name", node: "mac", name: "fable-cairn-orch" },
  );
});


/**
 * The stamp is only valid if the live consumer passes its node and its own names in.
 * Red: drop the context argument at either consumer call site and this goes undefined.
 */
void test("the consumer publishes a qualified reference for a parent it can see", () => {
  const source = new ScriptedSource(CHILD_NODE);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const published: AgentStateMessage[] = [];
  consumer.subscribe((feedMessage) => {
    if (feedMessage.message.type === "agent.state") {
      published.push(feedMessage.message);
    }
  });
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [
        // The child comes first on purpose: a parent later in the same list still qualifies it.
        snapshot({ parent_agent_id: "term_orch" }),
        snapshot({
          terminal_id: "term_orch",
          agent: "codex",
          name: "fable-cairn-orch",
          pane_id: "w1:p1",
          agent_session: { source: "herdr", agent: "claude", kind: "id", value: "session-orch" },
        }),
      ],
    });

    const child = published.find((message) => message.agentId === "term_lane");
    assert.deepEqual(child?.parentRef, {
      kind: "name",
      node: CHILD_NODE,
      value: "fable-cairn-orch",
    });
  } finally {
    consumer.close();
  }
});

void test("another Muse's swap leaves a Muse agent its occurrence on the host", async (context) => {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-consumer-"));
  context.after(() => rm(dataHome, { recursive: true, force: true }));
  const folder = join(dataHome, "muse", "runtime", "muse", "sessions");
  await mkdir(folder, { recursive: true });
  const muse = new MuseSessions(() => true, dataHome);
  muse.front("w1:p2", "term_lane", 1, 1);
  muse.report("w1:p2", "01a2b7ab-ba3f-7e12-a717-10302d75fe46");
  const source = new ScriptedSource(CHILD_NODE);
  const consumer = new FeedConsumer([muse.tapFeed(source)], { heartbeatSilenceMs: 200 });
  const occurrences = new Set<string>();
  const kinds: string[] = [];
  consumer.subscribe(({ message }) => {
    kinds.push(message.type);
    if (message.type === "agent.state") occurrences.add(message.occurrenceId);
  });
  const row = snapshot({ agent: "muse" });
  delete (row as { agent_session?: unknown }).agent_session;
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [row] });
    await writeFile(join(folder, "01a2b7ac-9104-7b20-8901-1bdac5ecd239.json"), "{}");
    source.emit({ event: "agent.list", agents: [{ ...row, agent_status: "idle" }] });
    assert.equal(kinds.includes("agent.gone"), false);
    assert.equal(occurrences.size, 1);
  } finally {
    consumer.close();
  }
});

void test("a 50-agent pass reads harness switches once and sees a second connection's change on the next pass", async context => {
  const folder = await mkdtemp(join(tmpdir(), "harness-batch-"));
  const path = join(folder, "asks.sqlite");
  const database = openAsks(path);
  context.after(async () => {
    database.close();
    await rm(folder, { recursive: true, force: true });
  });
  const identity = (ref: typeof firstParent) => ({
    ref,
    name: ref.value,
    agentId: `term-${ref.value}`,
    sessionRef: { kind: "session" as const, node: ref.node, value: JSON.stringify(["codex", `session-${ref.value}`]) },
  });
  const writeSwitch = (conn: ReturnType<typeof openAsks>, to: typeof secondParent) => {
    const predecessor = { ...identity(firstParent), folder, role: "orchestrator", roleSetter: "operator", parent: null, ticket: null, operatorOnly: false };
    conn.prepare(`INSERT INTO harness_switches VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET successor_link = excluded.successor_link`)
      .run(firstParent.value, fleetParentRefKey(fleetParentRefFromWire(firstParent)), JSON.stringify({ predecessor, children: [] }), JSON.stringify(identity(to)));
  };
  writeSwitch(database, secondParent);

  let versionReads = 0;
  const originalPrepare = database.prepare.bind(database);
  database.prepare = (sql: string) => {
    const statement = originalPrepare(sql);
    if (sql.includes("pragma_data_version")) {
      const originalGet = statement.get.bind(statement);
      statement.get = (...args: Parameters<typeof originalGet>) => {
        versionReads += 1;
        return originalGet(...args);
      };
    }
    return statement;
  };

  const agents = Array.from({ length: 50 }, (_, index) => snapshot({
    terminal_id: `term-lane-${index}`,
    pane_id: `w1:p${index + 1}`,
    name: `lane-${index}`,
    agent_session: { source: "herdr", agent: "codex", kind: "id", value: `session-lane-${index}` },
    ...asParent(firstParent),
  }));

  const source = new ScriptedSource(CHILD_NODE);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200, successor: harnessSuccessors(() => database).successor });
  context.after(() => { consumer.close(); });
  source.open();

  versionReads = 0;
  source.emit({ event: "agent.list", agents });
  assert.equal(versionReads, 1, "agent.list over 50 agents checks harness switches once");

  versionReads = 0;
  const firstRoster = consumer.getRoster();
  assert.equal(firstRoster.length, 50);
  assert.equal(versionReads, 1, "getRoster over 50 agents checks harness switches once");
  assert.ok(firstRoster.every(entry => fleetParentRefKey(fleetParentRefFromWire(entry.message.parentRef!)) === fleetParentRefKey(fleetParentRefFromWire(secondParent))));

  versionReads = 0;
  consumer.restateSuccessorParents();
  assert.equal(versionReads, 1, "restateSuccessorParents over 50 agents checks harness switches once");

  versionReads = 0;
  const mapped = consumer.agentsOn(CHILD_NODE);
  assert.equal(mapped.size, 50);
  assert.equal(versionReads, 1, "agentsOn over 50 agents checks harness switches once");

  const secondConnection = openAsks(path);
  try {
    writeSwitch(secondConnection, lastParent);
  } finally {
    secondConnection.close();
  }

  versionReads = 0;
  const secondRoster = consumer.getRoster();
  assert.equal(versionReads, 1, "second pass still checks harness switches once");
  assert.ok(secondRoster.every(entry => fleetParentRefKey(fleetParentRefFromWire(entry.message.parentRef!)) === fleetParentRefKey(fleetParentRefFromWire(lastParent))));
});
