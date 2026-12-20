import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { resolveAgentIdentitiesPath, stampFeedEvent, type AgentIdentityStoreRead } from "@cairn/connector";
import type { AgentStateMessage } from "@cairn/contract";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  RawAgentSnapshot,
  RawCairnAgentIdStatus,
  RawFeedEvent,
} from "@cairn/contract/fleet";
import { LocalMetadataFeedSource } from "../src/compose.ts";
import { FeedConsumer } from "../src/feed/index.ts";

const HOST_NODE_ID = "host-node";
const HOST_SESSION = "default";
const KINDS = ["claude", "codex"] as const;
const SESSION_VALUES = ["conversation-a", "conversation-b", "conversation-c"] as const;
const RECORD_IDS = [
  "0b8c0eff-e5eb-469c-b79e-c548e775ac3f",
  "1c9d1f00-f6fc-4a7d-8c8f-d659f886bd40",
  "2dae2011-07fd-4b8e-9da0-e76a0997ce51",
  "3ebf3122-180e-4c9f-aeb1-f87b1aa8df62",
] as const;

type Kind = typeof KINDS[number];

type ListedAgent = Readonly<{
  kind: Kind;
  session: Readonly<{ agent: Kind; value: string }> | undefined;
}>;

type StoredIdentity = Readonly<{
  cairnAgentId: string;
  herdrSession: string;
  agentKind: Kind;
  tuple: Readonly<{ agent: Kind; source: string; kind: "id"; value: string }>;
  launchPaneIndex: number | undefined;
  lastBoundTerminalIndex: number | undefined;
}>;

type StoreState =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "unreadable" }>
  | Readonly<{ kind: "records"; records: readonly StoredIdentity[] }>;

type Stamp = Readonly<{ cairnAgentId: string | null; status: RawCairnAgentIdStatus }>;

const kindArbitrary = fc.constantFrom(...KINDS);

const listedAgentArbitrary: fc.Arbitrary<ListedAgent> = fc.record({
  kind: kindArbitrary,
  session: fc.option(
    fc.record({ agent: kindArbitrary, value: fc.constantFrom(...SESSION_VALUES) }),
    { nil: undefined },
  ),
});

const storedIdentityArbitrary = (cairnAgentId: string): fc.Arbitrary<StoredIdentity> => fc.record({
  cairnAgentId: fc.constant(cairnAgentId),
  herdrSession: fc.constantFrom(HOST_SESSION, HOST_SESSION, "other-session"),
  agentKind: kindArbitrary,
  tuple: fc.record({
    agent: kindArbitrary,
    source: fc.constantFrom("herdr:claude", "herdr:codex"),
    kind: fc.constant("id" as const),
    value: fc.constantFrom(...SESSION_VALUES),
  }),
  launchPaneIndex: fc.option(fc.nat({ max: 4 }), { nil: undefined }),
  lastBoundTerminalIndex: fc.option(fc.nat({ max: 4 }), { nil: undefined }),
});

const storeArbitrary: fc.Arbitrary<StoreState> = fc.oneof(
  { weight: 1, arbitrary: fc.constant({ kind: "missing" } as const) },
  { weight: 1, arbitrary: fc.constant({ kind: "unreadable" } as const) },
  {
    weight: 6,
    arbitrary: fc.subarray([...RECORD_IDS])
      .chain((ids) => fc.tuple(...ids.map(storedIdentityArbitrary)))
      .map((records) => ({ kind: "records", records }) as const),
  },
);

const stepsArbitrary = fc.array(
  fc.record({ agents: fc.array(listedAgentArbitrary, { minLength: 1, maxLength: 5 }), store: storeArbitrary }),
  { minLength: 1, maxLength: 4 },
);

function paneId(index: number): string {
  return `w1:p${String(index)}`;
}

function terminalId(index: number): string {
  return `term-${String(index)}`;
}

function snapshotsOf(agents: readonly ListedAgent[]): RawAgentSnapshot[] {
  return agents.map((agent, index) => ({
    terminal_id: terminalId(index),
    pane_id: paneId(index),
    workspace_id: "w1",
    agent_status: "working",
    agent: agent.kind,
    name: `host-agent-${String(index)}`,
    ...(agent.session === undefined
      ? {}
      : {
          agent_session: {
            agent: agent.session.agent,
            source: `herdr:${agent.session.agent}`,
            kind: "id",
            value: agent.session.value,
          },
        }),
  }));
}


function storedContents(records: readonly StoredIdentity[]): string {
  return JSON.stringify({
    version: 1,
    records: Object.fromEntries(records.map((record) => [record.cairnAgentId, {
      herdrSession: record.herdrSession,
      agentKind: record.agentKind,
      tuple: record.tuple,
      ...(record.launchPaneIndex === undefined ? {} : { launchPaneId: paneId(record.launchPaneIndex) }),
      ...(record.lastBoundTerminalIndex === undefined
        ? {}
        : { lastBoundTerminalId: terminalId(record.lastBoundTerminalIndex) }),
    }])),
  });
}

let writeCount = 0;

/** Written the way the connector writes the store: a whole new file renamed over the old one. */
async function writeStore(storePath: string, store: StoreState): Promise<void> {
  if (store.kind === "missing") {
    await rm(storePath, { force: true });
    return;
  }
  writeCount += 1;
  const temporaryPath = `${storePath}.${String(writeCount)}.tmp`;
  await writeFile(temporaryPath, store.kind === "unreadable" ? "{ not json" : storedContents(store.records), "utf8");
  await rename(temporaryPath, storePath);
}

/** The sidecar's host daemon feed, driven one complete list at a time. */
class ScriptedHostDaemon implements DaemonFeedSource {
  public readonly nodeId = HOST_NODE_ID;
  public readonly heartbeatIntervalMs = 10_000;
  #listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): () => void {
    this.#listener = listener;
    lifecycle.open(1);
    return () => {
      this.#listener = undefined;
    };
  }

  public list(agents: readonly RawAgentSnapshot[]): void {
    this.#listener?.({ event: "agent.list", agents });
  }
}

type HostFeed = Readonly<{
  storePath: string;
  daemon: ScriptedHostDaemon;
  diagnostics: unknown[];
  servedStamps(agentCount: number): readonly Stamp[];
  close(): void;
}>;

async function withHostFeed(body: (feed: HostFeed) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-host-feed-identity-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  const storePath = resolveAgentIdentitiesPath(rosterPath);
  const daemon = new ScriptedHostDaemon();
  const diagnostics: unknown[] = [];
  const source = new LocalMetadataFeedSource({
    source: daemon,
    rosterPath,
    identities: { path: storePath, herdrSession: HOST_SESSION },
    diagnostics: (message) => diagnostics.push(message),
  });
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const servedStamps = (agentCount: number): readonly Stamp[] => {
    const rows = new Map(consumer.getRoster()
      .filter((row) => row.nodeId === HOST_NODE_ID)
      .map((row) => [row.message.agentId, row.message] as const));
    return Array.from({ length: agentCount }, (_unused, index) => {
      const row: AgentStateMessage | undefined = rows.get(terminalId(index));
      assert.ok(row !== undefined, `the host feed serves ${terminalId(index)}`);
      assert.ok(row.cairnAgentIdStatus !== undefined, `${terminalId(index)} carries an ID status`);
      return { cairnAgentId: row.cairnAgentId ?? null, status: row.cairnAgentIdStatus };
    });
  };
  try {
    await body({ storePath, daemon, diagnostics, servedStamps, close: () => consumer.close() });
  } finally {
    consumer.close();
    await rm(directory, { recursive: true, force: true });
  }
}

void test("the host rows agree with the connector's binder for the same list and store", async () => {
  await fc.assert(fc.asyncProperty(stepsArbitrary, async (steps) => {
    await withHostFeed(async (feed) => {
      for (const step of steps) {
        await writeStore(feed.storePath, step.store);
        const agents = snapshotsOf(step.agents);
        feed.daemon.list(agents);
        const read: AgentIdentityStoreRead = step.store.kind === "unreadable"
          ? { kind: "unreadable", reason: "unreadable" }
          : {
              kind: "ok",
              records: step.store.kind === "missing" ? [] : step.store.records.map((record) => ({
                cairnAgentId: record.cairnAgentId,
                herdrSession: record.herdrSession,
                agentKind: record.agentKind,
                tuple: record.tuple,
                ...(record.launchPaneIndex === undefined ? {} : { launchPaneId: paneId(record.launchPaneIndex) }),
                ...(record.lastBoundTerminalIndex === undefined
                  ? {}
                  : { lastBoundTerminalId: terminalId(record.lastBoundTerminalIndex) }),
              })),
            };
        const listed: RawFeedEvent = { event: "agent.list", agents };
        const connectorEvent = stampFeedEvent(listed, read, HOST_SESSION).event;
        assert.ok(connectorEvent.event === "agent.list");
        assert.deepEqual(
          feed.servedStamps(agents.length),
          connectorEvent.agents.map((agent) => ({
            cairnAgentId: agent.cairn_agent_id ?? null,
            status: agent.cairn_agent_id_status,
          })),
        );
      }
    });
  }), { numRuns: 25 });
});

void test("a host row takes its parent assignment over the roster's launch parent, as the connector does", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-host-feed-parent-"));
  const rosterPath = join(directory, "dispatch-roster.json");
  const linksPath = join(directory, "agent-parent-links.json");
  const daemon = new ScriptedHostDaemon();
  const hostSource = new LocalMetadataFeedSource({ source: daemon, rosterPath, diagnostics: () => undefined });
  const consumer = new FeedConsumer([hostSource], { heartbeatSilenceMs: 60_000 });
  const child: RawAgentSnapshot = { terminal_id: "term-child", pane_id: "w1:p0", workspace_id: "w1", agent_status: "working", agent: "codex", name: "child-orch",
    agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "child-session" } };
  const director: RawAgentSnapshot = { terminal_id: "term-director", pane_id: "w1:p1", workspace_id: "w1", agent_status: "working", agent: "claude", name: "cairn-director",
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "director-session" } };
  const servedChild = (): AgentStateMessage | undefined => consumer.getRoster().find((row) => row.message.agentId === "term-child")?.message;
  const sessionKey = JSON.stringify(["session", JSON.stringify(["codex", "child-session"])]);
  try {
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: { "child-orch": { parentName: "cairn-director", parentNode: HOST_NODE_ID, pane: "w1:p0", parentLabel: "cairn-director" } } }));
    daemon.list([child, director]);
    assert.deepEqual(servedChild()?.parentRef, { kind: "name", node: HOST_NODE_ID, value: "cairn-director" }, "without an assignment the roster parent stands");

    await writeFile(linksPath, JSON.stringify({ version: 2, agents: { [sessionKey]: { parent: null, revision: 1 } } }));
    daemon.list([child, director]);
    const cleared = servedChild();
    assert.equal(cleared?.parentRef, undefined, "a cleared assignment removes the roster parent");
    assert.equal(cleared?.parentAgentId, null);
    assert.equal(cleared?.parentLabel, undefined);

    const assigned = { ref: { kind: "session", node: HOST_NODE_ID, value: JSON.stringify(["claude", "director-session"]) }, label: "cairn-director" };
    await writeFile(linksPath, JSON.stringify({ version: 2, agents: { [sessionKey]: { parent: assigned, revision: 2 } } }));
    daemon.list([child, director]);
    assert.deepEqual(servedChild()?.parentRef, assigned.ref, "an assignment replaces the roster parent");
  } finally {
    consumer.close();
    await rm(directory, { recursive: true, force: true });
  }
});
