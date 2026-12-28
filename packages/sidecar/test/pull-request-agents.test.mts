import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { GitHubPullRequestResponse, PullRequestAgentRequestMessage } from "@cairn/contract";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import type { ExternalRef, RefreshScope } from "@cairn/contract/tracked-work";
import type { AttributedAgentStateMessage } from "../src/feed/index.ts";
import { PullRequestAgents } from "../src/pull-request-agents.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";

const LINEAR = new URL(LINEAR_GRAPHQL_ENDPOINT).origin;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const HOUR = 3_600_000;
const NODE = "m1";
const REPOSITORY = "Trig-Point/Cairn";
const PROJECT: ExternalRef = { connectionId: "linear", externalId: "board" };

type Shape = Readonly<{ ticket?: string; role?: "orchestrator" | "lane"; node?: string; parent?: string }>;
const agent = (name: string, { ticket, role = "lane", node = NODE, parent }: Shape = {}) => ({ nodeId: node, message: {
  type: "agent.state", agentId: name, name, agentName: name, paneId: `pane-${name}`, sessionId: `session-${name}`, agentKind: "claude", role,
  state: "waiting", parentAgentId: parent ?? null, occurrenceId: `occurrence-${name}`,
  ...ticket === undefined ? {} : { ticket: { status: "known", key: ticket } },
} }) as unknown as AttributedAgentStateMessage;

const open = (state: "open" | "closed" = "open"): GitHubPullRequestResponse =>
  ({ outcome: "read", readAt: new Date(NOW).toISOString(), pullRequest: { title: "t", state, checks: { state: "none" }, reviewDecision: "none" } });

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
  const identities = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: () => null });
  const world = { roster: [] as AttributedAgentStateMessage[], off: [] as string[], github: open() as GitHubPullRequestResponse, now: NOW + HOUR,
    last: [] as { key: string; nodeId: string; open: boolean; lastSeenMs: number }[], listed: () => {} };
  const fleet = (): FleetReading => ({ roster: world.roster.filter(({ nodeId }) => !world.off.includes(nodeId)), stamping: new Set([NODE, "m5"].filter((node) => !world.off.includes(node))),
    notReporting: new Map(world.off.map((node) => [node, { machine: node, reason: "offline" as const }])) });
  const build = () => new PullRequestAgents({ path: join(directory, "agents.sqlite"), hosted: true, identities, fleet,
    feed: { getRoster: () => world.roster, onRosterComplete: (listener) => { world.listed = listener as () => void; return () => undefined; } },
    tracked: () => ({ store: () => store }), sessions: { sessionsOf: (keys) => ({ kind: "read", sessions: world.last.filter(({ key }) => keys.includes(key)) }) },
    lookUp: async () => () => world.github, now: () => world.now, onError: assert.ifError });
  let agents = build();
  // The clock is past the start-up grace for every case but the one that restarts the host.
  world.now = NOW + HOUR;
  const startedEarlier = () => { world.now = NOW - HOUR; agents.close(); agents = build(); world.now = NOW; };
  startedEarlier();
  context.after(() => { agents.close(); identities.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const ask = async (number: number, operation: PullRequestAgentRequestMessage["operation"], caller?: string, repository = REPOSITORY) => {
    const found = world.roster.find(({ message }) => message.name === caller);
    return agents.dispatch({ type: "pull-request-agent.request", requestId: "r", repository, number, operation,
      ...caller === undefined ? {} : { paneId: `pane-${caller}` } }, found?.nodeId ?? NODE);
  };
  const read = async (number: number) => {
    const result = await ask(number, { action: "read" });
    assert.ok(result.kind === "answer");
    return [result.state, ...result.agents.map(({ name, ticket }) => `${name}:${ticket ?? "named"}`), ...result.reason === undefined ? [] : [result.reason]];
  };
  const restart = () => { agents.close(); agents = build(); };
  const name = async (number: number, caller: string | undefined, target?: string) =>
    (await ask(number, { action: "name", ...target === undefined ? {} : { agent: target } }, caller)).kind;
  /** SQLite's own counter of commits that another connection made. */
  const watch = () => {
    const database = new DatabaseSync(join(directory, "agents.sqlite"));
    context.after(() => database.close());
    return () => Number(database.prepare("PRAGMA data_version").get()!.data_version);
  };
  return { world, ask, read, name, restart, watch };
}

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
  world.last = [{ key: "CAI-2", nodeId: "m5", open: true, lastSeenMs: NOW }];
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

void test("a late report from gh never undoes a handover", async (context) => {
  const { world, ask, read, name } = host(context);
  world.roster = [agent("first"), agent("second")];
  assert.equal(await name(40, undefined, "second"), "named");
  assert.equal((await ask(40, { action: "opened" }, "first")).kind, "error");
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

void test("links that are too old are not known, never nobody", async (context) => {
  const { world, read } = host(context);
  world.roster = [agent("builder", { ticket: "CAI-2" })];
  world.now = NOW + 2 * HOUR;
  assert.deepEqual(await read(80), ["not-known", "the ticket's pull request links were not read"]);
});

void test("an agent list that changes nothing about a named agent writes nothing, and a new name is kept", async (context) => {
  const { world, read, name, watch } = host(context);
  world.roster = [agent("owner")];
  assert.equal(await name(70, undefined, "owner"), "named");
  const version = watch();
  const before = version();
  world.listed();
  await read(70);
  assert.equal(version(), before);
  world.roster = [{ ...world.roster[0]!, message: { ...world.roster[0]!.message, agentName: "renamed" } }];
  world.listed();
  assert.notEqual(version(), before);
  world.off = [NODE];
  assert.deepEqual(await read(70), ["not-known", "renamed's machine m1 is not connected"]);
});
