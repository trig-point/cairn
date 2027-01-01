import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { GITHUB_HOST } from "@cairn/contract/config";
import { LinearDriver, type LinearKeySource } from "../src/tracked-work-linear.ts";
import { keyFileSource } from "../src/tracked-work-linear-connections.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { confirmedParts, mirrorTarget } from "../src/tracked-work-linear-mirror.ts";
import { decideMergeMove } from "../src/tracked-work-state.ts";
import type { ReadCost, TrackerMirror } from "../src/tracked-work-drivers.ts";
import { PROJECT_UUID, fakeLinear, notFound, type MirrorSource, type Source } from "./tracked-work-linear-fake.mts";

const directory = mkdtempSync(join(tmpdir(), "tracked-work-linear-mirror-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const tokenPath = join(directory, "linear.key");
writeFileSync(tokenPath, "lin_api_fixture\n", { mode: 0o600 });
const signal = new AbortController().signal;
const config = { projects: ["tracked-work"], statuses: { "in-progress": "status-started", done: "status-gone" } };
const statuses = [
  { id: "status-planned", name: "Planned", type: "planned", archivedAt: null },
  { id: "status-started", name: "In Progress", type: "started", archivedAt: null },
  { id: "status-gone", name: "Old", type: "completed", archivedAt: "2026-11-01T00:00:00.000Z" },
];
const mirrorSource = (): MirrorSource => ({ project: { id: PROJECT_UUID, status: { id: "status-planned" }, health: null, archivedAt: null, trashed: false }, statuses, updates: [] });

function linear(source: Partial<Source> = {}, options: Readonly<{ path?: string; keySource?: LinearKeySource; quota?: LinearQuota; now?: () => Date }> = {}) {
  const fake = fakeLinear({ issues: [], nestedPage: 2, mirror: mirrorSource(), ...source });
  const now = options.now ?? (() => new Date("2026-12-05T12:00:00.000Z"));
  const driver = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900, mirror: config },
    keySource: options.keySource ?? keyFileSource(options.path ?? tokenPath),
    fetchRequest: fake.fetchRequest,
    now,
    quota: options.quota ?? new LinearQuota(now),
  });
  return { calls: fake.calls, mirror: driver.mirror as TrackerMirror };
}

const update = { id: "0b6f5d1e-3c2a-4e8f-9a7b-1c2d3e4f5a6b", projectId: PROJECT_UUID, body: "State: in progress\nNext step: none", health: null };

void test("one fresh Linear request reads move evidence and the write uses the issue state ID", async (context) => {
  const calls: { query: string; variables: unknown }[] = [];
  const createdAt = "2026-12-05T12:00:00.000Z";
  const state = { id: "state-landed", type: "completed" };
  const sourceActor = { type: "integration", subType: "github" };
  const toStateId = state.id;
  const statuses = [{ id: "state-waiting", name: "Awaiting release", type: "completed" }];
  const page = <Entry,>(nodes: Entry[]) => ({ nodes, pageInfo: { hasNextPage: false } });
  const issue = { id: "issue", trashed: null as boolean | null, project: { id: PROJECT_UUID, slugId: "project" }, state,
    team: { states: page(statuses) }, attachments: page([{ url: `https://${GITHUB_HOST}/example/project/pull/6` }]),
    history: page([{ createdAt, toStateId, sourceActor }]) };
  const now = () => new Date(createdAt);
  const quota = new LinearQuota(now);
  let deleted = false;
  const driver = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: keyFileSource(tokenPath), now, quota,
    fetchRequest: (_url, init) => {
      const { body } = init;
      assert.ok(typeof body === "string");
      const call = JSON.parse(body) as (typeof calls)[number];
      calls.push(call);
      if (deleted) return Promise.resolve(Response.json({ data: null, errors: [notFound("issue")] }));
      if (call.query.includes("mutation MergeMoveSetState")) return Promise.resolve(Response.json({ data: { issueUpdate: { success: true } } }, { headers: { "x-complexity": "3" } }));
      assert.match(call.query, /toStateId createdAt sourceActor \{ type subType \}/u);
      return Promise.resolve(Response.json({ data: { issue } }));
    },
  });
  const costs: ReadCost[] = [];
  const spend = (cost: ReadCost) => { costs.push(cost); };
  const read = () => driver.readMoveTicket(issue.id, PROJECT_UUID, ["example/project#6"], signal, spend);
  assert.deepEqual(await read(), { kind: "read", state: { id: state.id, category: state.type }, statuses, history: [{ toStateId, at: Date.parse(createdAt), sourceActor }] });
  assert.equal(calls.length, 1);
  assert.deepEqual(await driver.writeMoveTicket(issue.id, "state-waiting", signal, spend), { kind: "accepted" });
  assert.match(calls[1]!.query, /input: \{ stateId: \$stateId \}/u);
  assert.deepEqual(calls[1]?.variables, { id: issue.id, stateId: "state-waiting" });
  assert.deepEqual(costs, [{ requests: 1, points: null }, { requests: 1, points: 3 }]);
  issue.attachments.nodes = [];
  assert.deepEqual(await read(), { kind: "left" });
  deleted = true;
  assert.deepEqual(await read(), { kind: "left" });
  deleted = false;
  issue.attachments.nodes = [{ url: `https://${GITHUB_HOST}/example/project/pull/6` }];
  issue.history.pageInfo.hasNextPage = true;
  const incomplete = await read();
  assert.equal(incomplete.kind, "read");
  assert.equal(decideMergeMove(incomplete.state, incomplete.history, Date.parse(createdAt), "state-waiting"), "pending");
  issue.history.nodes.push({ createdAt: "2026-12-05T11:00:00.000Z", toStateId, sourceActor });
  const sufficient = await read();
  assert.equal(sufficient.kind, "read");
  assert.deepEqual(decideMergeMove(sufficient.state, sufficient.history, Date.parse(createdAt), "state-waiting"), { kind: "write", at: Date.parse(createdAt) });
  for (const [scenario, override, expected] of [
    ["the ticket is trashed", { trashed: true }, { kind: "left" }],
    ["the ticket belongs to another project", { project: { id: "other", slugId: "other" } }, { kind: "left" }],
    ["the attachment page is incomplete", { attachments: { nodes: [], pageInfo: { hasNextPage: true } } }, { kind: "failed", reason: "links-incomplete" }],
    ["the team status page is incomplete", { team: { states: { nodes: statuses, pageInfo: { hasNextPage: true } } } }, { kind: "failed", reason: "catalog-incomplete" }],
  ] as const) {
    await context.test(`a move read refuses when ${scenario}`, async () => {
      const previous = { ...issue };
      Object.assign(issue, override);
      try { assert.deepEqual(await read(), expected); } finally { Object.assign(issue, previous); }
    });
  }
  while (quota.usedByKind().single.requests < 250) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  const before = calls.length;
  assert.deepEqual(await read(), { kind: "deferred", reason: "hourly-request-budget" });
  assert.deepEqual(await driver.writeMoveTicket(issue.id, "state-waiting", signal, spend), { kind: "deferred", reason: "hourly-request-budget" });
  assert.equal(calls.length, before);
});

void test("a mapped state's status and update are written and read back as both confirmed, with a null health left to Linear", async () => {
  const source = mirrorSource();
  const { mirror, calls } = linear({ mirror: source });
  const catalog = await mirror.readStatuses(signal);
  assert.deepEqual(catalog.kind === "read" && catalog.statuses.map((status) => status.id), ["status-planned", "status-started"]);
  assert.deepEqual(mirrorTarget(config, "tracked-work", "in-progress", catalog), { kind: "mapped", statusId: "status-started" });
  assert.deepEqual(await mirror.findUpdate(update.id, signal), { kind: "absent" });
  assert.deepEqual(await mirror.setStatus(PROJECT_UUID, "status-started", signal), { kind: "accepted" });
  assert.deepEqual(await mirror.createUpdate(update, signal), { kind: "accepted" });
  assert.equal("health" in (calls.at(-1)!.variables.input as object), false);
  const readBack = await mirror.readBack("tracked-work", update.id, signal);
  assert.equal(readBack.kind, "read");
  if (readBack.kind !== "read") return;
  assert.deepEqual(confirmedParts(readBack, { projectId: PROJECT_UUID, statusId: "status-started", updateId: update.id, body: update.body }), { status: true, update: true });
  assert.equal(readBack.project.health, "onTrack");
  assert.deepEqual(confirmedParts(readBack, { projectId: PROJECT_UUID, statusId: "status-started", updateId: update.id, body: "edited" }), { status: true, update: false });
});

void test("a create whose reply is lost is unresolved, and the lookup then finds the one update that landed", async () => {
  const source = mirrorSource();
  const { mirror, calls } = linear({ mirror: source, dropReply: (call) => call.name === "MirrorCreateUpdate" });
  assert.deepEqual(await mirror.createUpdate(update, signal), { kind: "unresolved", reason: "unreachable" });
  const found = await mirror.findUpdate(update.id, signal);
  assert.deepEqual(found, { kind: "found", update: { id: update.id, body: update.body, projectId: PROJECT_UUID } });
  assert.equal(source.updates.length, 1);
  assert.match(calls.at(-1)!.query, /includeArchived: true, filter: \{ id: \{ eq: \$id \} \}/u);
});

void test("an unlisted project reads null, an unmapped state or a mapping outside the catalog is not synchronized, and no catalog leaves it pending", async () => {
  const catalog = await linear().mirror.readStatuses(signal);
  assert.equal(mirrorTarget(config, "other-project", "in-progress", catalog), null);
  assert.equal(mirrorTarget(undefined, "tracked-work", "in-progress", catalog), null);
  assert.deepEqual(mirrorTarget(config, "tracked-work", "in-review", undefined), { kind: "not-synchronized", reason: "state-not-mapped" });
  assert.deepEqual(mirrorTarget(config, "tracked-work", "done", catalog), { kind: "not-synchronized", reason: "mapped-status-invalid" });
  const broken = await linear({ respond: (call) => call.name === "MirrorStatuses" ? new Response("", { status: 503 }) : undefined }).mirror.readStatuses(signal);
  assert.deepEqual(broken, { kind: "transient", reason: "http-503" });
  assert.deepEqual(mirrorTarget(config, "tracked-work", "done", broken), { kind: "pending" });
});

void test("the catalog is read once per interval, and a status Linear rejects drops it, at most once per interval", async () => {
  let now = Date.parse("2026-12-05T12:00:00.000Z");
  const { mirror, calls } = linear({}, { now: () => new Date(now) });
  const reads = () => calls.filter((call) => call.name === "MirrorStatuses").length;
  await mirror.readStatuses(signal);
  await mirror.readStatuses(signal);
  assert.equal(reads(), 2, "two pages, read once");
  const rejected = { kind: "failed", reason: "status-rejected" };
  assert.deepEqual(await mirror.setStatus(PROJECT_UUID, "status-archived-since", signal), rejected);
  await mirror.readStatuses(signal);
  assert.equal(reads(), 4, "the rejection dropped the cached catalog");
  assert.deepEqual(await mirror.setStatus(PROJECT_UUID, "status-archived-since", signal), rejected);
  await mirror.readStatuses(signal);
  assert.equal(reads(), 4, "a second rejection in one interval keeps the catalog");
  now += 900_000;
  await mirror.readStatuses(signal);
  assert.equal(reads(), 6);
});

void test("mirror polls use the poll share while write attempts use the single share", async () => {
  const now = () => new Date("2026-12-05T12:00:00.000Z");
  const quota = new LinearQuota(now);
  for (let sends = 0; sends < 250; sends += 1) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  assert.equal(quota.headroom(), null, "a follow-up read still fits");
  const { mirror, calls } = linear({}, { quota, now });
  assert.equal((await mirror.readStatuses(signal)).kind, "read");
  assert.equal((await mirror.readProject("tracked-work", signal, "poll")).kind, "read");
  assert.deepEqual(await mirror.readProject("tracked-work", signal), { kind: "deferred", reason: "hourly-request-budget" });
  assert.deepEqual(await mirror.setStatus(PROJECT_UUID, "status-started", signal), { kind: "deferred", reason: "hourly-request-budget" });
  assert.deepEqual(calls.map((call) => call.name), ["MirrorStatuses", "MirrorStatuses", "MirrorProject"]);
});

void test("each refusal is classified once: missing, archived, refused or unreadable fail; limits and server errors are transient or unresolved", async () => {
  const reply = (body: object, status = 200) => () => Response.json(body, { status });
  const forbidden = reply({ errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }], data: null });
  const cases: readonly (readonly [string, Partial<Source>, (mirror: TrackerMirror) => Promise<unknown>, unknown, string?])[] = [
    ["project missing", { mirror: { ...mirrorSource(), project: "missing" } }, (mirror) => mirror.readProject("tracked-work", signal), { kind: "failed", reason: "project-missing" }],
    ["project trashed", { mirror: { ...mirrorSource(), project: { id: PROJECT_UUID, status: null, health: null, archivedAt: null, trashed: true } } }, (mirror) => mirror.readProject("tracked-work", signal), { kind: "failed", reason: "project-archived" }],
    ["permission refused", { respond: forbidden }, (mirror) => mirror.findUpdate(update.id, signal), { kind: "failed", reason: "permission-refused" }],
    ["an unrecognized error with null data", { respond: reply({ errors: [{ message: "Query too complex", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }], data: null }) }, (mirror) => mirror.readProject("tracked-work", signal), { kind: "failed", reason: "source-error" }],
    ["rate limited", { respond: reply({ errors: [{ message: "Rate limited", extensions: { code: "RATELIMITED" } }] }) }, (mirror) => mirror.readStatuses(signal), { kind: "transient", reason: "rate-limited" }],
    ["create with a server error", { respond: reply({}, 502) }, (mirror) => mirror.createUpdate(update, signal), { kind: "unresolved", reason: "http-502" }],
    ["status on a missing project", { respond: reply({ errors: [notFound("projectUpdate", "Project")], data: null }) }, (mirror) => mirror.setStatus(PROJECT_UUID, "status-started", signal), { kind: "failed", reason: "project-missing" }],
    ["token unreadable", {}, (mirror) => mirror.readProject("tracked-work", signal), { kind: "failed", reason: "token-unreadable" }, join(directory, "absent.key")],
  ];
  for (const [name, source, run, expected, path] of cases) {
    const { mirror } = linear(source, path === undefined ? {} : { path });
    assert.deepEqual(await run(mirror), expected, name);
  }
  const vaultDown: LinearKeySource = () => Promise.resolve({ kind: "failed", reason: "credential-store-unavailable" });
  const { mirror, calls } = linear({}, { keySource: vaultDown });
  assert.deepEqual(await mirror.setStatus(PROJECT_UUID, "status-started", signal), { kind: "deferred", reason: "credential-store-unavailable" }, "a vault that did not answer defers");
  assert.equal(calls.length, 0);
});
