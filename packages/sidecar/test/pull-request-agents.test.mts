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
function host(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "pull-request-agents-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"), { busyTimeoutMs: 0, platform: process.platform === "darwin" ? "linux" : process.platform });
  assert.ok(opened.kind === "opened");
  const { store } = opened;
  const commit = (subject: ExternalRef, scope: RefreshScope, result: object) => {
    const begun = store.beginRefresh(subject, scope, new Date(NOW).toISOString());
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: new Date(NOW).toISOString(), sourceChangedAt: null, ...result } as never).kind, "accepted");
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
    listed: (() => {}) as (node: string) => void, asked: [] as number[] };
  const fleet = (): FleetReading => ({ roster: world.roster.filter(({ nodeId }) => !world.off.includes(nodeId)), stamping: new Set([NODE, "m5"].filter((node) => !world.off.includes(node))),
    notReporting: new Map(world.off.map((node) => [node, { machine: node, reason: "offline" as const }])) });
  const build = () => new PullRequestAgents({ path: join(directory, "named"), hosted: true, fleet,
    feed: { getRoster: () => world.roster, onRosterComplete: (listener) => { world.listed = listener; return () => undefined; } },
    tracked: () => ({ store: () => store }), sessions: { sessionsOf: (keys) => ({ kind: "read", sessions: world.last.filter(({ key }) => keys.includes(key)) }) },
    lookUp: ({ number }) => { world.asked.push(number); return Promise.resolve(() => world.github); }, now: () => world.now, onError: assert.ifError });
  let agents = build();
  // The clock is past the start-up grace for every case but the one that restarts the host.
  world.now = NOW + HOUR;
  const startedEarlier = () => { world.now = NOW - HOUR; agents.close(); agents = build(); world.now = NOW; };
  startedEarlier();
  const watched: DatabaseSync[] = [];
  // Windows cannot delete a folder while a file in it is open.
  context.after(() => { for (const database of watched) database.close(); agents.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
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
  const merged = (number: number) => commit({ connectionId: "github", externalId: `${REPOSITORY}#${number}` }, { role: "pr-status" },
    { outcome: "read", snapshot: { repositoryRef: { connectionId: "github", externalId: REPOSITORY }, state: "merged", draft: false, checks: "none", headOid: "a".repeat(40) } });
  const name = async (number: number, caller: string | undefined, target?: string) =>
    (await ask(number, { action: "name", ...target === undefined ? {} : { agent: target } }, caller)).kind;
  /** SQLite's own counter of commits that another connection made. */
  const watch = () => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    return () => Number(database.prepare("PRAGMA data_version").get()!.data_version);
  };
  const seedAuthor = (number: number, company: string) => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    database.prepare("INSERT INTO pull_request_author_families (repository, number, family) VALUES (?, ?, ?)").run(REPOSITORY.toLowerCase(), number, company);
  };
  const authorRows = (number: number) => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    return database.prepare("SELECT agent FROM pull_request_author_sessions WHERE number = ? ORDER BY agent").all(number).map(row => row.agent);
  };
  const authorModels = (number: number) => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    return database.prepare("SELECT companies FROM pull_request_author_sessions WHERE number = ?").all(number).map((row): unknown => JSON.parse(String(row.companies)));
  };
  const clearAuthors = (number: number) => {
    const database = new DatabaseSync(join(directory, "named"));
    watched.push(database);
    database.prepare("DELETE FROM pull_request_author_families WHERE repository = ? AND number = ?").run(REPOSITORY.toLowerCase(), number);
    database.prepare("DELETE FROM pull_request_author_sessions WHERE repository = ? AND number = ?").run(REPOSITORY.toLowerCase(), number);
  };
  const emptyProject = () => assert.equal(store.register({ projectRef: { connectionId: "linear", externalId: "unread" }, words: "other", tier: "now",
    doneCheck: { kind: "merged-prs" } }).kind, "registered");
  /** The review store's recorded renames: one after the rename, none after `forget`. */
  const renamed = (recorded = true) => commit(REVIEWS_SUBJECT, { role: "reviews" }, { outcome: "read",
    snapshot: { pullRequests: [], tickets: [], links: recorded ? [{ githubId: 7, present: NEW, first: OLD, names: [OLD, NEW] }] : [] } });
  /** What the next read of CAI-1's links stores. */
  const linked = (repository: string) => commit({ connectionId: "linear", externalId: "id-CAI-1" }, { role: "open-links" },
    { outcome: "read", snapshot: { links: [{ prRef: { connectionId: "github", externalId: `${repository}#1` } }] } });
  return { stored, world, ask, read, name, restart, watch, seedAuthor, authorRows, authorModels, clearAuthors, emptyProject, stop, completed, merged, renamed, linked, authors: (repository = REPOSITORY, number = 40) => agents.authorFamilies({ repository, number }) };
}

function withModel(source: AttributedAgentStateMessage, agentKind: AttributedAgentStateMessage["message"]["agentKind"], model?: string): AttributedAgentStateMessage {
  return { ...source, message: { ...source.message, agentKind, model } };
}

void test("the model company wins over the program in the authorship answer", async context => {
  const { world, ask } = host(context);
  for (const [index, [kind, model, company]] of ([
    ["codex", "gateway/grok-4.6", "xai"], ["muse", "grok", "xai"],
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
  world.listed(NODE);
  world.listed("m5");
  assert.equal(version(), before);
  restart();
  const moved = withModel(builder, "codex", "grok-4.7");
  world.roster = [{ ...moved, nodeId: "m5", message: { ...moved.message, agentName: "renamed" } }];
  world.listed("m5");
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

void test("old Muse and Grok company rows are normalized when read", async context => {
  const { ask, seedAuthor, restart, authors } = host(context);
  await ask(40, { action: "read" });
  seedAuthor(40, "muse");
  seedAuthor(40, "meta");
  seedAuthor(40, "grok");
  seedAuthor(40, "grok-4.6");
  restart();
  assert.deepEqual(authors(), ["grok", "grok-4.6", "meta", "muse"]);
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "complete", companies: ["meta", "xai"] } });
});

void test("a model resolves its session's doubt and replaces its program fallback across restart", async context => {
  const { world, ask, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex");
  world.roster = [{ ...builder, message: { ...builder.message, sessionId: null } }];
  assert.equal((await ask(1, { action: "opened" }, "builder")).kind, "named");
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai"] } });
  restart();
  world.roster = [withModel(builder, "codex", "grok-4.7")];
  world.listed(NODE);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });
  world.roster = [builder];
  world.listed(NODE);
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });
});

void test("a departed author's doubt survives a new session of the same agent and a host restart", async context => {
  const { world, ask, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex");
  world.roster = [builder];
  await ask(1, { action: "read" });
  const successor = withModel(builder, "codex", "grok-4.7");
  world.roster = [{ ...successor, message: { ...successor.message, sessionId: "another-session", occurrenceId: "another-occurrence" } }];
  await ask(1, { action: "read" });
  world.roster = [];
  restart();
  world.github = open("merged");
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai", "xai"] } });
});

void test("resolving one ticket author leaves the other's doubt intact", async context => {
  const { world, ask, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex");
  const other = withModel(agent("other", { ticket: "CAI-1" }), "muse");
  world.roster = [builder, other];
  await ask(1, { action: "read" });
  world.roster = [withModel(builder, "codex", "grok-4.7"), other];
  world.listed(NODE);
  restart();
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["meta", "xai"] } });
});

void test("an unknown model before a switch keeps authorship incomplete", async context => {
  const { world, ask, restart } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "grok-4.7");
  world.roster = [{ ...builder, message: { ...builder.message, agentSwitch: {
    id: "switch", permissionMode: "default", state: "switched",
    launch: { from: { model: "unrecognized-model", effort: null }, to: { model: "grok-4.7", effort: null } },
  } } }];
  await ask(1, { action: "read" });
  world.roster = [builder];
  world.listed(NODE);
  restart();
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["xai"] } });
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

void test("a new launch without a session leaves the old session's doubt intact", async context => {
  const { world, ask } = host(context);
  const builder = withModel(agent("builder"), "codex");
  world.roster = [builder];
  await ask(40, { action: "opened" }, "builder");
  const next = withModel(builder, "codex", "grok");
  world.roster = [{ ...next, message: { ...next.message, occurrenceId: "next", sessionId: null } }];
  world.listed(NODE);
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai", "xai"] } });
  world.roster = [{ ...next, message: { ...next.message, occurrenceId: "next", sessionId: "next-session" } }];
  world.listed(NODE);
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai", "xai"] } });
});

void test("unrecognized current models and missing switch history keep authorship incomplete", async context => {
  const { world, ask } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "grok");
  world.roster = [builder];
  await ask(1, { action: "read" });
  world.roster = [withModel(builder, "codex", "unrecognized-model")];
  world.listed(NODE);
  world.roster = [builder];
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai", "xai"] } });
  world.roster = [{ ...builder, message: { ...builder.message, agentSwitch: {
    id: "switch", permissionMode: "default", state: "switched", launch: { to: { model: "grok", effort: null } },
  } } }];
  assert.partialDeepStrictEqual(await ask(2, { action: "read" }), { authorship: { kind: "incomplete", companies: ["openai", "xai"] } });
});

void test("a provisional launch binds when both IDs arrive or the host restarts", async context => {
  const { world, ask, restart, authorRows } = host(context);
  const builder = withModel(agent("builder", { ticket: "CAI-1" }), "codex", "unknown");
  const early = { ...builder, message: { ...builder.message, sessionId: null } };
  world.roster = [{ ...early, message: { ...early.message, cairnAgentIdStatus: undefined } }];
  await ask(1, { action: "read" });
  world.roster = [{ ...builder, message: { ...builder.message, modelObservation: { source: "live", value: "grok" } } }];
  world.listed(NODE);
  assert.deepEqual(authorRows(1), ["session:session-builder"]);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });

  world.roster = [early];
  await ask(2, { action: "read" });
  restart();
  world.roster = [{ ...withModel(builder, "codex", "grok"), message: { ...builder.message, occurrenceId: "after-restart", model: "grok" } }];
  world.listed(NODE);
  assert.deepEqual(authorRows(2), ["session:session-builder"]);
  assert.partialDeepStrictEqual(await ask(2, { action: "read" }), { authorship: { kind: "complete", companies: ["xai"] } });
});

void test("closed pull requests keep their authors unchanged during board and roster updates", async context => {
  const { world, ask, stored, restart, merged, authorModels } = host(context);
  const builder = agent("builder", { ticket: "CAI-1" });
  world.roster = [withModel(builder, "codex", "gpt-6.2-sol")];
  await ask(1, { action: "read" });
  await ask(2, { action: "read" });
  merged(2);
  world.github = open("merged");
  await ask(1, { action: "read" });
  restart();
  world.roster = [withModel(builder, "codex", "grok")];
  stored(1);
  assert.deepEqual(authorModels(1), [["openai"]]);
  world.listed(NODE);
  assert.partialDeepStrictEqual(await ask(1, { action: "read" }), { authorship: { kind: "complete", companies: ["openai"] } });
  assert.partialDeepStrictEqual(await ask(2, { action: "read" }), { authorship: { kind: "complete", companies: ["openai"] } });
});

void test("an old Codex program-only row gives an incomplete OpenAI fallback", async context => {
  const { world, ask, restart, clearAuthors, seedAuthor } = host(context);
  world.roster = [withModel(agent("builder"), "codex")];
  assert.equal((await ask(40, { action: "opened" }, "builder")).kind, "named");
  clearAuthors(40);
  seedAuthor(40, "openai");
  world.roster = [];
  restart();
  assert.partialDeepStrictEqual(await ask(40, { action: "read" }), {
    authorship: { kind: "incomplete", companies: ["openai"], reason: "An author's model company is unknown" },
  });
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
