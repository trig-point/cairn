import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseServerMessage, type GitHubPullRequestResponse, type PullRequestAgentRequestMessage } from "@cairn/contract";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { REVIEWS_SUBJECT, type ExternalRef, type RefreshScope } from "@cairn/contract/tracked-work";
import type { AttributedAgentStateMessage } from "../src/feed/index.ts";
import { harnessSuccessors } from "../src/harness-successors.ts";
import { openAsks } from "../src/operator-asks.ts";
import { PullRequestAgents } from "../src/pull-request-agents.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const HOUR = 3_600_000;
const NODE = "m1";
const REPOSITORY = "Trig-Point/Cairn";
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };
const OLD = "old-owner/engine";
const NEW = "new-owner/engine";

type Shape = Readonly<{ ticket?: string; role?: "orchestrator" | "lane"; node?: string; parent?: string }>;
const agent = (name: string, { ticket, role = "lane", node = NODE, parent }: Shape = {}) => ({ nodeId: node, message: {
  type: "agent.state", agentId: name, name, agentName: name, paneId: `pane-${name}`, sessionId: `session-${name}`, agentKind: "claude", role,
  state: "waiting", cairnAgentId: `cairn-${name}`, cairnAgentIdStatus: "bound", parentAgentId: parent ?? null, occurrenceId: `occurrence-${name}`,
  ...ticket === undefined ? {} : { ticket: { status: "known", key: ticket } },
} }) as unknown as AttributedAgentStateMessage;

const open = (state: "open" | "closed" | "merged" = "open", { title = "t", headBranch = "work", readAt = NOW + 2 * HOUR } = {}): GitHubPullRequestResponse =>
  ({ outcome: "read", readAt: new Date(readAt).toISOString(), pullRequest: { title, headBranch, state, checks: { state: "none" }, reviewDecision: "none" } });

/** Tickets CAI-1 (pull requests 1 and 2) and CAI-2 (pull request 3), all links read now. */
function host(context: TestContext, { legacy = false, onError = assert.ifError } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pull-request-agents-"));
  const asks = openAsks(join(directory, "asks.sqlite"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  let readTime = NOW;
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = store.beginRefresh(subject, scope, new Date(++readTime).toISOString());
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: new Date(readTime).toISOString(), sourceChangedAt: null, ...result } as never).kind, "accepted");
  };
  assert.equal(store.register({ projectRef: PROJECT, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
  commit(PROJECT, { role: "membership" }, { outcome: "read", snapshot: { members: ["CAI-1", "CAI-2"].map((key) => ({
    issueRef: { connectionId: "linear", externalId: `id-${key}` }, presence: "present", identifier: key, title: key, url: `${LINEAR}/cai/issue/${key}`,
    teamId: "team", workflowStateId: "s", workflowStateName: "In Progress", category: "started", priorityRank: null,
    transitions: [], blockedBy: [], sourceChangedAt: new Date(NOW).toISOString(), completedAt: null })) } });
  for (const [key, numbers] of [["CAI-1", [1, 2]], ["CAI-2", [3]]] as const) {
    commit({ connectionId: "linear", externalId: `id-${key}` }, { role: "open-links" },
      { outcome: "read", snapshot: { links: numbers.map((number) => ({ prRef: { connectionId: "github", externalId: `${REPOSITORY}#${number}` } })) } });
  }
  const world = { roster: [] as AttributedAgentStateMessage[], off: [] as string[], github: open(), now: NOW + HOUR,
    last: [] as { key: string; nodeId: string; sessionId: string | null; open: boolean; lastSeenMs: number }[],
    listed: (() => {}) as (node: string) => void, asked: [] as number[], trackedReads: 0 };
  const fleet = (): FleetReading => ({ roster: world.roster.filter(({ nodeId }) => !world.off.includes(nodeId)), stamping: new Set([NODE, "m5"].filter((node) => !world.off.includes(node))),
    notReporting: new Map(world.off.map((node) => [node, { machine: node, reason: "offline" as const }])) });
  const build = () => new PullRequestAgents({ path: join(directory, "named"), hosted: true, fleet,
    successor: harnessSuccessors(() => asks).successor,
    feed: { getRoster: () => world.roster, onRosterComplete: (listener) => { world.listed = listener; return () => undefined; } },
    tracked: () => { world.trackedReads += 1; return { store: () => store }; },
    sessions: { sessionsOf: (keys) => ({ kind: "read", sessions: world.last.filter(({ key }) => keys.includes(key)) }) },
    lookUp: ({ number }) => { world.asked.push(number); return Promise.resolve(() => world.github); }, now: () => world.now, onError });
  if (legacy) {
    const database = new DatabaseSync(join(directory, "named"));
    database.exec(`CREATE TABLE pull_request_author_families (
      repository TEXT NOT NULL, number INTEGER NOT NULL, family TEXT NOT NULL,
      PRIMARY KEY (repository, number, family)
    ) STRICT`);
    database.prepare("INSERT INTO pull_request_author_families VALUES (?, ?, ?)").run(REPOSITORY.toLowerCase(), 40, "muse");
    database.close();
  }
  let agents = build();
  // The clock is past the start-up grace for every case but the one that restarts the host.
  world.now = NOW + HOUR;
  const startedEarlier = () => { world.now = NOW - HOUR; agents.close(); agents = build(); world.now = NOW; };
  startedEarlier();
  const watched: DatabaseSync[] = [];
  // Windows cannot delete a folder while a file in it is open.
  context.after(() => { for (const database of watched) database.close(); agents.close(); asks.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const ask = async (number: number, operation: PullRequestAgentRequestMessage["operation"], caller?: string, repository = REPOSITORY) => {
    const found = world.roster.find(({ message }) => message.name === caller);
    const result = await agents.dispatch({ type: "pull-request-agent.request", requestId: "r", repository, number, operation,
      ...caller === undefined ? {} : { paneId: `pane-${caller}` } }, found?.nodeId ?? NODE);
    const wire = JSON.stringify({ type: "pull-request-agent.result", requestId: "r", result });
    const reply = parseServerMessage(JSON.parse(wire));
    assert.equal(reply.type, "pull-request-agent.result");
    return reply.result;
  };
  const read = async (number: number, repository = REPOSITORY) => {
    const result = await ask(number, { action: "read" }, undefined, repository);
    assert.ok(result.kind === "answer");
    return [result.state, ...result.agents.map(({ name, ticket }) => `${name}:${ticket ?? "named"}`), ...result.reason === undefined ? [] : [result.reason]];
  };
  const stop = () => agents.close();
  const stored = (number: number, repository = REPOSITORY) => {
    const { state, agents: found } = agents.reader()({ repository, number });
    return [state, ...found.map(({ name, ticket }) => `${name}:${ticket ?? "named"}`)];
  };
  const completed = (number: number) => {
    const completion = { sourceChangedAt: new Date(NOW).toISOString(), sequence: 1, startedAt: new Date(NOW).toISOString() };
    commit({ connectionId: "linear", externalId: "id-CAI-2" }, { role: "links", completion },
      { outcome: "read", snapshot: { links: [{ prRef: { connectionId: "github", externalId: `${REPOSITORY}#${number}` } }] } });
  };
  const restart = () => { agents.close(); agents = build(); };
  const pullStatus = (number: number, state: "open" | "closed" | "merged", repository = REPOSITORY) => commit({ connectionId: "github", externalId: `${repository}#${number}` }, { role: "pr-status" },
    { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: REPOSITORY }, state, draft: false, checks: "none", headOid: "a".repeat(40) } });
  const name = async (number: number, caller: string | undefined, target?: string) =>
    (await ask(number, { action: "name", ...target === undefined ? {} : { agent: target } }, caller)).kind;
  /** SQLite's own counter of commits that another connection made. */
  const watch = () => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    return () => Number(database.prepare("PRAGMA data_version").get()!.data_version);
  };
  const authorCount = (number: number) => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    return Number(database.prepare("SELECT count(*) AS count FROM pull_request_author_sessions WHERE number = ?").get(number)?.count);
  };
  const emptyProject = () => assert.equal(store.register({ projectRef: { connectionId: "linear", externalId: "unread" }, words: "other", tier: "now",
    doneCheck: { kind: "merged-prs" } }).kind, "registered");
  /** The review store's recorded renames: one after the rename, none after `forget`. */
  const renamed = (recorded = true) => commit(REVIEWS_SUBJECT, { role: "reviews" }, { outcome: "read",
    snapshot: { pullRequests: [], tickets: [], links: recorded ? [{ githubId: 7, present: NEW, first: OLD, names: [OLD, NEW] }] : [] } });
  /** What the next read of CAI-1's links stores. */
  const linked = (repository: string) => commit({ connectionId: "linear", externalId: "id-CAI-1" }, { role: "open-links" },
    { outcome: "read", snapshot: { links: [{ prRef: { connectionId: "github", externalId: `${repository}#1` } }] } });
  const damageStatus = (number: number) => {
    const database = new DatabaseSync(join(directory, "tracked-work.sqlite"));
    try {
      assert.equal(database.prepare("UPDATE observations SET confirmed_snapshot = ? WHERE role = 'pr-status' AND external_id = ?")
        .run("{", `${REPOSITORY}#${number}`).changes, 1);
    } finally {
      database.close();
    }
  };
  return { pullStatus, damageStatus, boardReader: () => agents.reader(), stored, world, ask, read, name, restart, watch, authorCount, emptyProject, stop, completed, renamed, linked, asks, authors: (repository = REPOSITORY, number = 40) => agents.authorFamilies({ repository, number }) };
}

function withModel(source: AttributedAgentStateMessage, agentKind: AttributedAgentStateMessage["message"]["agentKind"], model?: string): AttributedAgentStateMessage {
  return { ...source, message: { ...source.message, agentKind, model } };
}

void test("the model company wins over the program in the authorship answer", async context => {
  const { world, ask } = host(context);
  for (const [index, [kind, model, company]] of ([
    ["codex", "gateway/grok-4.6", "xai"], ["codex", "paid-grok/grok-4.7", "xai"], ["muse", "grok", "xai"],
    ["claude", "claude-opus-5-6", "anthropic"], ["codex", "gpt-6.2-sol", "openai"], ["gemini", "gemini-4-neon", "google"],
  ] as const).entries()) {
    const number = 40 + index;
    world.roster = [withModel(agent("builder"), kind, model)];
    assert.equal((await ask(number, { action: "opened" }, "builder")).kind, "named");
    assert.partialDeepStrictEqual(await ask(number, { action: "read" }), { authorship: { kind: "complete", companies: [company] } });
  }
});

void test("ticket authors survive host restart and a switch without rewriting unchanged rosters", async context => {
  const { world, ask, restart, watch } = host(context);
  world.github = open("open", { headBranch: "build/CAI-1" });
  const builder = agent("builder", { ticket: "CAI-1" });
  const other = agent("other", { ticket: "CAI-1", node: "m5" });
  world.roster = [withModel(builder, "codex", "gpt-6.2-sol"), withModel(other, "claude", "claude-opus-5-6")];
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic", "openai"] } });
  const version = watch();
  const before = version();
  const beforeReads = world.trackedReads;
  world.listed(NODE);
  world.listed("m5");
  assert.equal(version(), before);
  assert.equal(world.trackedReads - beforeReads, 2);
  restart();
  const moved = withModel(builder, "codex", "grok-4.7");
  world.roster = [{ ...moved, message: { ...moved.message, agentName: "renamed" } }];
  world.listed(NODE);
  assert.notEqual(version(), before);
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic", "openai", "xai"] } });
});

void test("a stored switch contributes its prior model on first discovery", async context => {
  const { world, stored, ask } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "grok-4.7");
  world.roster = [{ ...builder, message: { ...builder.message, agentSwitch: {
    id: "switch", permissionMode: "default", state: "switched",
    launch: { from: { model: "gemini-4-neon", effort: null }, to: { model: "grok-4.7", effort: null } },
  } } }];
  assert.deepEqual(stored(1), ["worker", "builder:CAI-1"]);
  world.roster = [];
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["google", "xai"] } });
});

void test("unknown authorship reports a reason and keeps the Codex program fallback", async context => {
  const { world, ask, restart, authors } = host(context);
  const builder = agent("builder");
  world.roster = [withModel(builder, undefined)];
  assert.equal((await ask(40, { action: "opened" }, "builder")).kind, "named");
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), {
    authorship: { kind: "not-known", reason: "An author's model company is unknown" },
  });
  assert.partialDeepStrictEqual(await ask(41, { action: "read" }), {
    authorship: { kind: "not-known", reason: "No author companies were recorded" },
  });
  world.roster = [withModel(builder, "codex")];
  assert.equal((await ask(42, { action: "opened" }, "builder")).kind, "named");
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(42, { action: "read" }), {
    authorship: { kind: "incomplete", companies: ["openai"], reason: "An author's model company is unknown" },
  });
  assert.deepEqual(authors(REPOSITORY, 42), ["openai"]);
});

void test("live model observations add companies without changing the start model", async context => {
  const { world, ask, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "gpt-6.2-sol");
  world.roster = [builder];
  await ask(1, { action: "read" });
  world.roster = [{ ...builder, message: { ...builder.message, modelObservation: { source: "unconfirmed", value: "gemini-4-neon" } } }];
  world.listed(NODE);
  world.roster = [{ ...builder, message: { ...builder.message, modelObservation: { source: "live", value: "grok-4.7" } } }];
  world.listed(NODE);
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["openai", "xai"] } });
});

void test("decision readings keep named-agent attribution when ticket authors differ", async context => {
  const { world, ask, authors, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "grok");
  world.roster = [builder, withModel(agent("other", { ticket: "CAI-1" }), "gemini", "gemini-4-neon")];
  assert.equal((await ask(1, { action: "opened" }, "builder")).kind, "named");
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["google", "xai"] } });
  world.roster = [];
  restart();
  assert.deepEqual(authors(REPOSITORY, 1), ["openai"]);
});

void test("Claude aliases remain known when the live model reading disappears", async context => {
  const { world, ask } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "claude", "opus[1m]");
  for (const source of ["live", "unconfirmed", undefined] as const) {
    world.roster = [{ ...builder, message: { ...builder.message, modelObservation: source === undefined ? undefined : { source, value: "claude-opus-5-6" } } }];
    assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic"] } });
  }
});

void test("an unrecognized model remains incomplete in either order across restart", async context => {
  const { world, ask, restart } = host(context);
  const builder = agent("builder", { ticket: "CAI-1" });
  for (const [number, models] of [[1, ["unrecognized", "grok"]], [2, ["grok", "unrecognized"]]] as const) {
    for (const model of models) {
      world.roster = [withModel(builder, "codex", model)];
      await ask(number, { action: "read" });
    }
  }
  world.roster = [];
  restart();
  for (const number of [1, 2]) assert.partialDeepStrictEqual(await ask(number, { action: "read" }), {
    authorship: { kind: "incomplete", companies: ["xai"], reason: "An author's model isn't recognized" },
  });
});

void test("a terminal keeps one author row before a session and after a restart", async context => {
  const { world, ask, restart, authorCount } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "unknown");
  world.roster = [{ ...builder, message: { ...builder.message, sessionId: null, cairnAgentIdStatus: undefined } }];
  await ask(1, { action: "read" });
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai"] } });
  world.roster = [withModel(builder, "codex", "grok")];
  world.listed(NODE);
  restart();
  world.roster = [{ ...world.roster[0]!, message: { ...world.roster[0]!.message, occurrenceId: "after-restart" } }];
  world.listed(NODE);
  assert.equal(authorCount(1), 1);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });
});

void test("missing switch history marks only an author whose model has never been read", async context => {
  const { world, ask } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "grok");
  world.roster = [builder];
  await ask(1, { action: "read" });
  world.roster = [{ ...builder, message: { ...builder.message, agentSwitch: {
    id: "switch", permissionMode: "default", state: "switched", launch: { to: { model: "grok", effort: null } },
  } } }];
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });
  assert.partialDeepStrictEqual(await ask(2, { action: "read" }), { authorship: { kind: "incomplete", companies: ["xai"] } });
});

void test("cancelled or waiting switches do not mark missing earlier models", async context => {
  const { world, ask } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "gemini", "gemini-4-neon");
  for (const [number, state] of [[1, "waiting"], [2, "closed"]] as const) {
    world.roster = [{ ...builder, message: { ...builder.message, agentSwitch: {
      id: "switch", permissionMode: "default", state, ...(state === "closed" ? { reason: "cancelled" as const } : {}),
      launch: { to: { model: "gemini-4-neon", effort: null } },
    } } }];
    assert.partialDeepStrictEqual(await ask(number, { action: "read" }), { authorship: { kind: "complete", companies: ["google"] } });
  }
});

void test("closed and merged aliases do not trigger repeated board link reads", async context => {
  const { world, ask, watch, renamed, linked, pullStatus } = host(context);
  linked(OLD);
  renamed();
  const named = agent("named");
  const lane = agent("ticket", { ticket: "CAI-1" });
  world.roster = [withModel(named, "codex", "gpt-6.2-sol"), withModel(lane, "claude", "opus")];
  assert.equal((await ask(1, { action: "opened" }, "named", NEW)).kind, "named");
  await ask(1, { action: "read" }, undefined, NEW);
  const version = watch();
  const stable = version();
  for (const state of ["open", "closed", "merged"] as const) {
    pullStatus(1, state, OLD);
    if (state === "closed") world.roster = [withModel(named, "codex", "grok"), withModel(lane, "gemini", "gemini-4-neon")];
    const before = world.trackedReads;
    world.listed(NODE);
    world.listed(NODE);
    assert.equal(world.trackedReads - before, 2, state);
    assert.equal(version(), stable, state);
  }
});

void test("naming and handing over a ticket lane preserves its roster updates", async context => {
  const { world, ask } = host(context);
  const lane = agent("ticket", { ticket: "CAI-1" });
  const successor = withModel(agent("successor"), "claude", "opus");
  world.roster = [withModel(lane, "codex", "gpt-6.2-sol"), successor];
  await ask(1, { action: "read" });
  assert.equal((await ask(1, { action: "name", agent: "ticket" })).kind, "named");
  assert.equal((await ask(1, { action: "name", agent: "successor" })).kind, "named");
  world.roster = [withModel(lane, "codex", "grok"), successor];
  world.listed(NODE);
  world.roster = [];
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic", "openai", "xai"] } });
});

void test("the roster saves a named author's later model without a ticket", async context => {
  const { world, ask, restart } = host(context);
  const named = agent("named");
  world.roster = [withModel(named, "codex", "gpt-6.2-sol")];
  assert.equal((await ask(40, { action: "opened" }, "named")).kind, "named");
  world.roster = [withModel(named, "codex", "grok")];
  world.listed(NODE);
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "complete", companies: ["openai", "xai"] } });
});

void test("naming an agent on a closed linked pull request records no author company", async context => {
  const { world, ask, pullStatus } = host(context);
  pullStatus(1, "closed");
  world.roster = [withModel(agent("named"), "codex", "grok")];
  assert.equal((await ask(1, { action: "name", agent: "named" })).kind, "named");
  world.github = open("closed");
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "not-known" } });
});

void test("forgetting a repository's former name preserves author companies and the model mark", async context => {
  const { world, ask, linked, renamed, restart } = host(context);
  linked(OLD);
  const lane = agent("ticket", { ticket: "CAI-1" });
  world.roster = [withModel(lane, "codex", "grok")];
  await ask(1, { action: "read" }, undefined, OLD);
  world.roster = [withModel(lane, "codex", "unrecognized")];
  world.listed(NODE);
  world.roster = [];
  renamed();
  world.listed(NODE);
  renamed(false);
  restart();
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }, undefined, NEW), {
    authorship: { kind: "incomplete", companies: ["xai"], reason: "An author's model isn't recognized" },
  });
});

void test("closed links freeze named and ticket authors until the board sees a reopen", async context => {
  const { world, ask, stored, pullStatus } = host(context);
  const named = agent("named");
  const lane = agent("ticket", { ticket: "CAI-1" });
  world.roster = [withModel(named, "codex", "gpt-6.2-sol"), withModel(lane, "claude", "opus")];
  await ask(1, { action: "opened" }, "named");
  await ask(1, { action: "read" });
  pullStatus(1, "merged");
  world.github = open("merged", { readAt: NOW });
  world.roster = [withModel(named, "codex", "grok"), withModel(lane, "gemini", "gemini-4-neon")];
  stored(1);
  world.listed(NODE);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic", "openai"] } });
  pullStatus(1, "open");
  stored(1);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["anthropic", "google", "openai", "xai"] } });
});

void test("main's author table upgrades and keeps its legacy Muse row shared", async context => {
  const { ask, authors, restart } = host(context, { legacy: true });
  assert.deepEqual(authors(), ["muse"]);
  restart();
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "complete", companies: ["meta"] } });
});

void test("a pull request follows a harness successor and keeps both author families", async context => {
  const { world, ask, authors, stored, restart, asks } = host(context);
  const first = agent("first");
  const second = agent("second", { node: "next-node" });
  second.message.agentKind = "codex";
  second.message.model = "gemini-test";
  const identity = ({ nodeId, message }: AttributedAgentStateMessage) => ({
    ref: { kind: "cairn", node: nodeId, value: message.cairnAgentId }, name: message.name, agentId: message.agentId,
    sessionRef: { kind: "session", node: nodeId, value: JSON.stringify([message.agentKind, message.sessionId]) },
  });
  world.roster = [first];
  assert.equal((await ask(40, { action: "opened" }, "first")).kind, "named");
  const predecessor = identity(first);
  asks.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", predecessor.ref.value ?? "missing",
    JSON.stringify({ predecessor, children: [] }), JSON.stringify(identity(second)));
  restart();
  world.roster = [];
  assert.deepEqual(authors().sort(), ["anthropic", "openai"]);
  world.roster = [second];
  world.listed(second.nodeId);
  world.roster = [];
  restart();
  assert.deepEqual(authors().sort(), ["anthropic", "google", "openai"]);
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { companies: ["anthropic", "google"] } });
  world.roster = [second];
  assert.deepEqual(stored(40), ["worker", "second:named"]);
});

void test("a lane counts for each pull request its ticket links, and for another ticket's once it is named", async (context) => {
  const { world, read, name } = host(context);
  world.roster = [agent("builder", { ticket: "CAI-1" })];
  assert.deepEqual([await read(1), await read(2), await read(3)], [["worker", "builder:CAI-1"], ["worker", "builder:CAI-1"], ["nobody"]]);
  assert.equal(await name(3, "builder"), "named");
  assert.deepEqual(await read(3), ["worker", "builder:named"]);
});

void test("an agent on a machine that is off is not known, never nobody", async (context) => {
  const { world, read, name } = host(context);
  world.roster = [agent("away", { node: "m5" })];
  assert.equal(await name(9, undefined, "away"), "named");
  world.off = ["m5"];
  assert.deepEqual(await read(9), ["not-known", "away's machine m5 is not connected"]);
  world.last = [{ key: "CAI-2", nodeId: "m5", sessionId: "session-gone", open: true, lastSeenMs: NOW }];
  assert.deepEqual(await read(3), ["not-known", "the machine of the ticket's last lane is not connected"]);
});

void test("a host that just started says not known while a machine is missing", async (context) => {
  const { world, read, restart } = host(context);
  world.off = ["m5"];
  assert.deepEqual(await read(1), ["nobody"]);
  restart();
  assert.deepEqual(await read(1), ["not-known", "the host just started"]);
});

void test("gh names the opener before the links are read again, also a lane without a ticket", async (context) => {
  const { world, ask, read } = host(context);
  world.roster = [agent("fresh"), agent("other", { ticket: "CAI-2" })];
  assert.equal((await ask(40, { action: "opened" }, "fresh")).kind, "named");
  assert.deepEqual(await read(40), ["worker", "fresh:named"]);
});

void test("pull request authors survive a handover and host restart", async context => {
  const { world, ask, name, restart, authors, read } = host(context);
  const first = agent("first"), next = agent("next", { role: "orchestrator" });
  world.roster = [first];
  assert.equal((await ask(40, { action: "opened" }, "first")).kind, "named");
  world.roster = [{ ...next, message: { ...next.message, agentKind: "codex", model: "gpt-6.2-sol" } }];
  assert.equal(await name(40, undefined, "next"), "named");
  restart();
  assert.deepEqual(authors().sort(), ["anthropic", "openai"]);
  world.github = open("closed"); assert.deepEqual(await read(40), ["not-open"]);
  world.github = open(); assert.deepEqual(authors().sort(), ["anthropic", "openai"]);
  assert.equal(await name(40, undefined, "next"), "named");
  world.roster = [{ ...next, message: { ...next.message, agentKind: "codex", model: "gemini-4-neon" } }];
  world.listed(NODE);
  world.roster = [];
  world.github = open("merged"); assert.deepEqual(await read(40), ["not-open"]);
  restart();
  assert.deepEqual(authors().sort(), ["anthropic", "google", "openai"]);
});

void test("a late report from gh never undoes a handover", async (context) => {
  const { world, ask, read, name } = host(context);
  world.roster = [agent("first"), agent("second")];
  assert.equal(await name(40, undefined, "second"), "named");
  assert.partialDeepStrictEqual(await ask(40, { action: "opened" }, "first"), { code: "already-named" });
  world.roster = [agent("first")];
  assert.equal((await ask(40, { action: "opened" }, "first")).kind, "error");
  assert.deepEqual(await read(40), ["nobody"]);
});

void test("a lane names only itself, with a ticket, and never over a worker lane that runs or is away", async (context) => {
  const { world, name } = host(context);
  const claimant = agent("claimant", { ticket: "CAI-2" });
  world.roster = [claimant, agent("holder", { node: "m5" }), agent("boss", { role: "orchestrator" }), agent("reviewer")];
  assert.equal(await name(50, "reviewer"), "error", "no ticket");
  assert.equal(await name(50, "claimant", "holder"), "error", "somebody else");
  assert.equal(await name(50, undefined, "holder"), "named");
  assert.equal(await name(50, "claimant"), "error", "a running lane");
  world.off = ["m5"];
  assert.equal(await name(50, "claimant"), "error", "a machine that is off");
  world.off = [];
  world.roster = world.roster.filter(({ message }) => message.name !== "holder");
  assert.equal(await name(50, "claimant"), "named", "an ended agent");
  assert.equal(await name(51, undefined, "boss"), "named");
  assert.equal(await name(51, "claimant"), "named", "an orchestrator");
});

void test("an orchestrator names itself and its lanes, and a pane that matches nobody is refused", async (context) => {
  const { world, ask, read, name } = host(context);
  world.roster = [agent("boss", { role: "orchestrator" }), agent("mine", { parent: "boss" }), agent("theirs")];
  assert.equal(await name(60, "boss", "theirs"), "error");
  assert.equal(await name(60, "boss"), "named");
  assert.deepEqual(await read(60), ["orchestrator", "boss:named"]);
  assert.equal(await name(61, "boss", "mine"), "named");
  assert.equal((await ask(62, { action: "name", agent: "theirs" }, "ghost")).kind, "error");
});

void test("one entry per repository and number whatever the case, removed only when GitHub says closed", async (context) => {
  const { world, ask, read, name } = host(context);
  world.roster = [agent("owner")];
  assert.equal(await name(70, undefined, "owner"), "named");
  const lower = await ask(70, { action: "read" }, undefined, REPOSITORY.toLowerCase());
  assert.partialDeepStrictEqual(lower, { state: "worker", repository: REPOSITORY });
  world.github = { outcome: "refused", reason: "unavailable" };
  assert.deepEqual(await read(70), ["worker", "owner:named"]);
  assert.deepEqual(await read(71), ["not-known", "GitHub was not read (unavailable)"]);
  world.github = open("closed");
  assert.deepEqual(await read(70), ["not-open"]);
  world.github = open();
  assert.deepEqual(await read(70), ["nobody"]);
});

void test("the branch and title name a pull request's tickets, on the board or not", async (context) => {
  const { world, read } = host(context);
  world.roster = [agent("offboard", { ticket: "CAI-99" })];
  world.github = open("open", { headBranch: "agent/cai-99-fix" });
  assert.deepEqual(await read(40), ["worker", "offboard:CAI-99"], "opened a second ago, no stored link");
  world.github = open("open", { title: "CAI-99 Fix the thing" });
  assert.deepEqual(await read(41), ["worker", "offboard:CAI-99"]);
});

void test("a lane on another ticket leaves another pull request's answer at nobody", async (context) => {
  const { world, read } = host(context);
  world.roster = [agent("finished", { ticket: "CAI-500" })];
  world.now = NOW + 2 * HOUR;
  assert.deepEqual(await read(80), ["nobody"]);
});

void test("a project whose tickets were never read doesn't fail the answer", async (context) => {
  const { world, read, emptyProject } = host(context);
  emptyProject();
  world.roster = [agent("builder", { ticket: "CAI-1" })];
  assert.deepEqual(await read(1), ["worker", "builder:CAI-1"]);
});

void test("a named agent that moved is found on its new machine and nobody else may take over", async (context) => {
  const { world, read, name } = host(context);
  world.roster = [agent("moved")];
  assert.equal(await name(70, undefined, "moved"), "named");
  world.roster = [agent("moved", { node: "m5" }), agent("claimant", { ticket: "CAI-2" })];
  assert.equal(await name(70, "claimant"), "error");
  assert.deepEqual(await read(70), ["worker", "moved:named"]);
  world.off = ["m5"];
  assert.deepEqual(await read(70), ["not-known", "moved's machine m5 is not connected"]);
});

void test("a running last lane whose ticket can't be read leaves a doubt", async (context) => {
  const { world, read } = host(context);
  world.roster = [agent("quiet")];
  world.last = [{ key: "CAI-2", nodeId: NODE, sessionId: "session-quiet", open: true, lastSeenMs: NOW }];
  assert.deepEqual(await read(3), ["not-known", "a lane's ticket was not read"]);
});

void test("an entry whose agent is gone goes without anybody asking, once GitHub says closed", async (context) => {
  const { world, read, name } = host(context);
  world.roster = [agent("ended")];
  assert.equal(await name(70, undefined, "ended"), "named");
  world.roster = [];
  world.github = open("closed");
  world.asked.length = 0;
  world.listed(NODE);
  world.listed(NODE);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(world.asked, [70], "once an hour");
  world.roster = [agent("ended")];
  world.github = open();
  assert.deepEqual(await read(70), ["nobody"]);
});

void test("an answer from before the agent was named removes nothing", async (context) => {
  const { world, read, name } = host(context);
  world.roster = [agent("owner")];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.github = open("closed", { readAt: NOW - HOUR });
  assert.deepEqual(await read(70), ["not-open"]);
  world.github = open();
  assert.deepEqual(await read(70), ["worker", "owner:named"]);
});

void test("an agent without an ID yet is refused by name, and a Cairn ID that is unbound for a moment is kept", async (context) => {
  const { world, ask, read, name } = host(context);
  const fresh = agent("fresh");
  world.roster = [{ ...fresh, message: { ...fresh.message, sessionId: null, cairnAgentIdStatus: undefined } }];
  assert.partialDeepStrictEqual(await ask(70, { action: "name", agent: "fresh" }), { code: "refused", detail: "fresh has just started and has no ID yet; try again" });
  const owner = agent("owner");
  world.roster = [owner];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.roster = [{ ...owner, message: { ...owner.message, cairnAgentIdStatus: undefined } }];
  world.listed(NODE);
  world.roster = [{ ...owner, message: { ...owner.message, sessionId: "after-clear" } }];
  assert.deepEqual(await read(70), ["worker", "owner:named"]);
});

void test("an agent list that changes nothing about a named agent writes nothing, and a new name is kept", async (context) => {
  const { world, read, name, watch } = host(context);
  world.roster = [agent("owner")];
  assert.equal(await name(70, undefined, "owner"), "named");
  const version = watch();
  const before = version();
  world.listed(NODE);
  await read(70);
  assert.equal(version(), before);
  world.roster = [{ ...world.roster[0]!, message: { ...world.roster[0]!.message, agentName: "renamed" } }];
  world.listed(NODE);
  assert.notEqual(version(), before);
  world.off = [NODE];
  assert.deepEqual(await read(70), ["not-known", "renamed's machine m1 is not connected"]);
});

void test("any session still open on a machine that went off leaves a doubt, an ended one none", async (context) => {
  const { world, read } = host(context);
  world.off = ["m5"];
  world.last = [{ key: "CAI-2", nodeId: "m5", sessionId: "first", open: true, lastSeenMs: NOW - HOUR },
    { key: "CAI-2", nodeId: NODE, sessionId: "second", open: false, lastSeenMs: NOW }];
  assert.deepEqual(await read(3), ["not-known", "the machine of the ticket's last lane is not connected"]);
  world.last = [{ key: "CAI-2", nodeId: "m5", sessionId: "first", open: false, lastSeenMs: NOW }];
  assert.deepEqual(await read(3), ["nobody"]);
});

void test("a completed ticket's links still hold its pull request", async (context) => {
  const { world, read, completed } = host(context);
  completed(90);
  world.roster = [agent("late", { ticket: "CAI-2" })];
  assert.deepEqual(await read(90), ["worker", "late:CAI-2"]);
});

void test("a Cairn ID wins over a session, and another bound ID is not the same agent", async (context) => {
  const { world, read, name } = host(context);
  const owner = agent("owner");
  world.roster = [owner];
  assert.equal(await name(70, undefined, "owner"), "named");
  const other = agent("other");
  const copy = { ...other, message: { ...other.message, sessionId: "session-owner" } };
  world.roster = [copy, agent("owner", { node: "m5" })];
  assert.deepEqual(await read(70), ["worker", "owner:named"]);
  world.roster = [copy];
  assert.deepEqual(await read(70), ["nobody"]);
});

void test("an agent of the entry's name with a new session is not known, never nobody", async (context) => {
  const { world, read, name } = host(context);
  const owner = agent("owner");
  world.roster = [owner];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.roster = [{ ...owner, message: { ...owner.message, sessionId: "after-clear", cairnAgentId: "cairn-new" } }];
  assert.deepEqual(await read(70), ["not-known", "owner on m1 may run with a new session"]);
});

void test("naming the same agent again keeps a Cairn ID that is unbound for a moment", async (context) => {
  const { world, read, name } = host(context);
  const owner = agent("owner");
  world.roster = [owner];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.roster = [{ ...owner, message: { ...owner.message, cairnAgentIdStatus: undefined } }];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.roster = [{ ...owner, message: { ...owner.message, sessionId: "after-clear" } }];
  assert.deepEqual(await read(70), ["worker", "owner:named"]);
});

void test("a machine whose list isn't in the fleet reading counts nobody as gone", async (context) => {
  const { world, name } = host(context);
  world.roster = [agent("owner")];
  assert.equal(await name(70, undefined, "owner"), "named");
  world.off = [NODE];
  world.asked.length = 0;
  world.listed(NODE);
  assert.deepEqual(world.asked, []);
});

void test("a read that outlasts the host does not open the file again", async (context) => {
  const { read, stop } = host(context);
  const pending = read(70);
  stop();
  await assert.rejects(pending, /closed/u);
});

void test("a renamed repository's pull request finds its lane under either name", async (context) => {
  const { world, ask, renamed, linked } = host(context);
  renamed();
  world.roster = [agent("builder", { ticket: "CAI-1" })];
  // A link read before the rename was recorded may be stored under either name.
  for (const stored of [OLD, NEW]) {
    linked(stored);
    for (const repository of [NEW, OLD]) {
      assert.partialDeepStrictEqual(await ask(1, { action: "read" }, undefined, repository), { state: "worker", repository: NEW, agents: [{ name: "builder" }] });
    }
  }
});

void test("an agent named before a rename is still named after it, the later one if both names held one", async (context) => {
  const { world, ask, read, renamed } = host(context);
  world.roster = [agent("first"), agent("second")];
  const nameUnder = async (number: number, repository: string, target: string) => {
    world.now += 1;
    assert.equal((await ask(number, { action: "name", agent: target }, undefined, repository)).kind, "named");
  };
  await nameUnder(40, OLD, "first");
  await nameUnder(41, OLD, "first");
  await nameUnder(41, NEW, "second");
  await nameUnder(42, NEW, "first");
  await nameUnder(42, OLD, "second");
  renamed();
  assert.deepEqual([await read(40, NEW), await read(41, OLD), await read(42, NEW)],
    [["worker", "first:named"], ["worker", "second:named"], ["worker", "second:named"]]);
});

void test("after forget the lost name finds neither the lane nor the named agent", async (context) => {
  const { world, read, ask, renamed, linked, authors } = host(context);
  linked(OLD);
  world.roster = [agent("builder", { ticket: "CAI-1" }), agent("owner")];
  assert.equal((await ask(40, { action: "name", agent: "owner" }, undefined, OLD)).kind, "named");
  assert.equal((await ask(41, { action: "name", agent: "owner" }, undefined, OLD)).kind, "named");
  world.github = open("merged");
  assert.deepEqual(await read(41, OLD), ["not-open"]);
  world.github = open();
  renamed();
  // Nobody asks while the rename is recorded: the agent list alone has to move the entry.
  world.listed(NODE);
  renamed(false);
  assert.deepEqual(authors(NEW, 41), ["anthropic"]);
  linked(NEW);
  assert.deepEqual([await read(1, OLD), await read(40, OLD)], [["nobody"], ["nobody"]]);
  assert.deepEqual([await read(1, NEW), await read(40, NEW)], [["worker", "builder:CAI-1"], ["worker", "owner:named"]]);
});

void test("the board's reader answers as the command does, from the stored links and without asking GitHub", (context) => {
  const { world, stored } = host(context);
  world.roster = [agent("builder", { ticket: "CAI-2" }), agent("boss", { role: "orchestrator" })];
  assert.deepEqual([stored(3), stored(1)], [["worker", "builder:CAI-2"], ["nobody"]]);
  world.off = ["m5"];
  assert.deepEqual([stored(1), world.asked], [["nobody"], []]);
});

void test("the board's reader finds an agent and a lane of a renamed repository", async (context) => {
  const { world, ask, stored, renamed, linked } = host(context);
  world.roster = [agent("builder", { ticket: "CAI-1" }), agent("owner")];
  linked(OLD);
  assert.equal((await ask(40, { action: "name", agent: "owner" }, undefined, OLD)).kind, "named");
  renamed();
  for (const repository of [NEW, OLD]) assert.deepEqual([stored(40, repository), stored(1, repository)], [["worker", "owner:named"], ["worker", "builder:CAI-1"]]);
});

void test("one board pass reads the ticket links once for multiple pull requests", context => {
  const { world, boardReader } = host(context);
  world.roster = [agent("builder", { ticket: "CAI-1" }), agent("tester", { ticket: "CAI-2" })];
  const read = boardReader();
  const beforeLinks = world.trackedReads;
  assert.deepEqual(read({ repository: REPOSITORY, number: 1 }).agents, [{ name: "builder", node: NODE, ticket: "CAI-1" }]);
  assert.deepEqual(read({ repository: REPOSITORY, number: 3 }).agents, [{ name: "tester", node: NODE, ticket: "CAI-2" }]);
  assert.equal(world.trackedReads - beforeLinks, 1);
  assert.deepEqual(world.asked, []);
});

void test("a damaged PR status reports one error and leaves both ticket links readable", async context => {
  const errors: unknown[] = [];
  const { world, boardReader, pullStatus, damageStatus, read } = host(context, { onError: error => errors.push(error) });
  world.roster = [agent("builder", { ticket: "CAI-1" }), agent("tester", { ticket: "CAI-2" })];
  pullStatus(1, "open");
  pullStatus(3, "open");
  damageStatus(1);
  assert.deepEqual(await read(3), ["worker", "tester:CAI-2"]);
  assert.equal(errors.length, 1);
  const fromBoard = boardReader();
  const beforeLinks = world.trackedReads;
  assert.deepEqual(fromBoard({ repository: REPOSITORY, number: 1 }).agents, [{ name: "builder", node: NODE, ticket: "CAI-1" }]);
  assert.deepEqual(fromBoard({ repository: REPOSITORY, number: 3 }).agents, [{ name: "tester", node: NODE, ticket: "CAI-2" }]);
  assert.equal(world.trackedReads - beforeLinks, 1);
  assert.equal(errors.length, 2);
  assert.ok(errors.every(error => error instanceof SyntaxError));
});
