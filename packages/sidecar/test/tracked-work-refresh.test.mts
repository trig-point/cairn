import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { format, inspect } from "node:util";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, type CairnConfig } from "@cairn/contract/config";
import { repairSeats } from "@cairn/connector/review-seat-login";
import { BUILD_TOKENS_SUBJECT, REVIEWS_SUBJECT, REVIEW_TOKENS_SUBJECT, ticketApproach, type DerivePolicy, type EvidenceRole, type ExternalRef, type KeelSource, type Observation, type RefreshResult, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { CredentialVault } from "../src/credential-vault.ts";
import { readReadyOwners, type OwnerAccess } from "../src/github-access.ts";
import type { HostReviewRead } from "../src/host-review-reads.ts";
import { SessionTicketStore } from "../src/session-ticket-store.ts";
import type { AskSessionTokens, BuildTokenSources } from "../src/tracked-work-build-tokens.ts";
import { deriveAttention } from "../src/tracked-work-attention.ts";
import { LinearTeamKeys } from "../src/linear-team-keys.ts";
import { decodeOutsideEntries, encodeOutsideEntries, type OutsideReads, type OutsideTicketReader } from "../src/tracked-work-outside-tickets.ts";
import type { DescriptionReader } from "../src/tracked-work-ticket-requirements.ts";
import { TrackerDriverRegistry, type LinkReads, type MembershipRead, type ReadCost, type TrackerDriver } from "../src/tracked-work-drivers.ts";
import { GitHubMergeReader, type MergeReadCaps } from "../src/tracked-work-github.ts";
import { LinearDriver } from "../src/tracked-work-linear.ts";
import { designDecisionCompliance } from "../src/design-decision-compliance.ts";
import { storedRepositoryNames } from "../src/repository-names.ts";
import { readReviewTokens } from "../src/host-review-reads.ts";
import { DIRECTOR_SWEEP_INTERVAL_MS, REVIEW_TOKENS_BATCH, SWEEP_TICKS_PER_INTERVAL } from "../src/tracked-work-limits.ts";
import { connectionPolicy, keyFileSource, reconcileLinearConnections } from "../src/tracked-work-linear-connections.ts";
import { HOURLY_REQUEST_BUDGET, LinearQuota, POINTS_BUDGET } from "../src/tracked-work-linear-quota.ts";
import { decodeTrackedWorkSummary, encodeTrackedWorkPage, failedReadText } from "@cairn/contract/tracked-work-page";
import { buildTrackedWorkPage } from "../src/tracked-work-page.ts";
import { confirmFailure, loadStartedPrReads, ticketPrReads } from "../src/tracked-work-pr-status.ts";
import { createTrackedWorkDispositions, loadItemEvidence } from "../src/tracked-work-read.ts";
import { deriveTrackedWork } from "../src/tracked-work-state.ts";
import { REQUEST_TIMEOUT_MS } from "../src/tracked-work-limits.ts";
import type { FleetReading } from "../src/tracked-work-owners.ts";
import { ReadyWaits } from "../src/tracked-work-ready-waits.ts";
import { startTrackedWork, TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import { RELEASE_COMPARE_MAX_PAGES } from "../src/tracked-work-releases.ts";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { WebhookStore } from "../src/webhook-store.ts";
import { busyStoreSetup, holdReadTransaction } from "./support/tracked-work-busy-store.mts";
import { openFastStore } from "./support/tracked-work-fast-store.mts";
import { blob, KEEL_EXPRESSION, KEEL_SNAPSHOT, KEEL_SOURCE, keelReply, tasksFile } from "./support/tracked-work-keel-sample.mts";
import { PROJECT_UUID, classLabel, fakeLinear, issue, move, type Call, type Source } from "./tracked-work-linear-fake.mts";

const directory = mkdtempSync(join(tmpdir(), "tracked-work-refresh-"));
const openedStores: TrackedWorkStore[] = [];
const openedHolders: DatabaseSync[] = [];
const openedSignals: WebhookStore[] = [];
// Windows cannot delete an open SQLite file, so every store closes before the directory goes.
after(() => {
  for (const store of openedStores) store.close();
  for (const holder of openedHolders) holder.close();
  for (const signals of openedSignals) signals.close();
  rmSync(directory, { recursive: true, force: true });
});
const tokenPath = join(directory, "linear.key");
writeFileSync(tokenPath, "lin_api_fixture", { mode: 0o600 });
const NOW = new Date("2026-12-05T12:00:00.000Z");
const NO_COST = { requests: 0, points: 0 };
const NO_POLICIES = new Map<string, { derive: DerivePolicy; staleAfterMs: null }>();
const linkReads = (reads: Iterable<readonly [string, RefreshResult<"links">]> = []): LinkReads => Object.assign(new Map(reads), { cost: NO_COST });
const projectRef = (connectionId = "linear-work", externalId = "project-1") => ({ connectionId, externalId });
let stores = 0;
const storePath = () => join(directory, `store-${stores += 1}.sqlite`);
const OPENED = { stores: openedStores, holders: openedHolders };
const BUSY_READ = { project: { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" }, readAt: NOW.toISOString() };

function openStore(path = storePath()): TrackedWorkStore {
  const opened = openFastStore(path);
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return assert.fail();
  openedStores.push(opened.store);
  return opened.store;
}

function register(store: TrackedWorkStore, ref = projectRef()): string {
  const result = store.register({ projectRef: ref, words: "Ship the tracker", tier: "standard", doneCheck: { kind: "merged-prs" } });
  return result.kind === "registered" ? result.itemId : assert.fail(result.kind);
}

/** A stepped scheduler: each armed callback waits in `pending` until the test fires it. */
function steppedSchedule(now = () => 0) {
  const pending: { delayMs: number; dueAt: number; callback: () => void }[] = [];
  return { pending, schedule: (delayMs: number, callback: () => void) => {
    const entry = { delayMs, dueAt: now() + delayMs, callback };
    pending.push(entry);
    return () => void pending.splice(0, pending.length, ...pending.filter((other) => other !== entry));
  } };
}

void test("the director sweep waits for a pass before rearming and stopping", async () => {
  const store = openStore();
  const clock = steppedSchedule();
  let release!: () => void;
  let releaseSecond!: () => void;
  let calls = 0;
  const pass = new Promise<void>((resolve) => { release = resolve; });
  const secondPass = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map()), schedule: clock.schedule,
    directorSweep: { run: () => { calls += 1; return calls === 1 ? pass : secondPass; } } });
  await refresher.start();
  const timer = clock.pending.find(({ delayMs }) => delayMs === DIRECTOR_SWEEP_INTERVAL_MS)!;
  assert.ok(timer);
  clock.pending.splice(clock.pending.indexOf(timer), 1);
  timer.callback();
  assert.equal(calls, 1);
  assert.equal(clock.pending.filter(({ delayMs }) => delayMs === DIRECTOR_SWEEP_INTERVAL_MS).length, 0);
  release();
  await pass;
  const next = clock.pending.find(({ delayMs }) => delayMs === DIRECTOR_SWEEP_INTERVAL_MS)!;
  assert.ok(next);
  clock.pending.splice(clock.pending.indexOf(next), 1);
  next.callback();
  assert.equal(calls, 2);
  let stopped = false;
  const stopping = refresher.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  releaseSecond();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(clock.pending.filter(({ delayMs }) => delayMs === DIRECTOR_SWEEP_INTERVAL_MS).length, 0);
});

function linearRefresher(store: TrackedWorkStore, source: Source | (() => Source), schedule = steppedSchedule().schedule, now = () => NOW, quota?: LinearQuota,
  decisionCompliance?: ReturnType<typeof designDecisionCompliance>) {
  const current = typeof source === "function" ? source : () => source;
  const calls: Call[] = [];
  const diagnostics: unknown[] = [];
  const driver = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: keyFileSource(tokenPath),
    fetchRequest: (url, init) => { const fake = fakeLinear(current()); return fake.fetchRequest(url, init).finally(() => calls.push(...fake.calls)); },
    now,
    pageSize: 2,
    attachmentPageSize: 2,
    quota: quota ?? new LinearQuota(now),
  });
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now, schedule, ...quota === undefined ? {} : { quota }, decisionCompliance,
    diagnostics: (message) => diagnostics.push(message) });
  return { refresher, driver, calls, diagnostics };
}

void test("a scheduled decision pre-read uses the poll share through the refresher", async () => {
  const quota = new LinearQuota(() => NOW);
  for (let count = 0; count < 250; count += 1) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  const store = openStore();
  register(store);
  const decision = { entry: { id: "decision", words: "Use the chosen route", covers: "route", proof: "fixture", node: "host",
    receipt: { kind: "none" as const, reason: "fixture", conversation: "test" }, tickets: [], writtenAt: "date", saidAt: "date" }, check: { result: "found" as const } };
  const compliance = designDecisionCompliance({ decisions: () => ({ kind: "read", decisions: [decision] }), cache: { get: () => undefined, put: () => true },
    inventory: () => ({ seats: repairSeats.filter((seat) => seat.kind === "claude" || seat.kind === "codex"), multipleCompanies: true, login: { kind: "own" } }),
    diagnostics: () => {}, run: ({ seat }) => Promise.resolve({ exitCode: 0, text: "[]", observedModel: seat.model }) });
  const source: Source = { issues: [issue("issue-17", "started", { identifier: "FAKE-17" })], respond: (call) => call.name === "TicketByKey"
    ? { data: { issue: { id: "issue-17", identifier: "FAKE-17", previousIdentifiers: [], title: "A ticket", description: "Use the chosen route",
      updatedAt: NOW.toISOString(), trashed: null, state: { name: "Doing", type: "started" }, project: null } } } : undefined };
  const run = linearRefresher(store, source, steppedSchedule().schedule, () => NOW, quota, compliance);
  await run.refresher.start();
  await run.refresher.idle();
  assert.equal(run.calls.filter(({ name }) => name === "TicketByKey").length, 1);
  await run.refresher.stop();
});

const membershipOf = (store: TrackedWorkStore, ref = projectRef()) => store.readObservation(ref, { role: "membership" });

function stored<Role extends EvidenceRole>(observation: Observation<Role>) {
  return "latest" in observation ? observation : assert.fail("observation is unread");
}
const memberIds = (snapshot: { members: readonly { issueRef: { externalId: string } }[] } | undefined) => snapshot?.members.map((member) => member.issueRef.externalId);

const askedIds = (calls: readonly Call[], name: string) => calls.filter((call) => call.name === name)
  .flatMap((call) => Object.entries(call.variables).filter(([key]) => /^id\d+$/u.test(key)).map(([, id]) => String(id)));

/** The issue IDs one poll asked Linear to read in detail. */
async function detailsAfterPoll(refresher: TrackedWorkRefresher, calls: readonly Call[], itemId: string): Promise<string[]> {
  const sent = calls.length;
  await refresher.refreshItem(itemId);
  return askedIds(calls.slice(sent), "IssueDetails");
}

void test("a poll that fails mid-read keeps the complete last good membership, the next poll reads details only after a failure that questions the content", async (context) => {
  const rows = [
    { name: "an interrupted page", failure: "source-error", next: ["a", "b", "c"], reply: () => ({ errors: [{ message: "boom" }], data: null }) },
    { name: "a rate limit", failure: "rate-limited", next: [], reply: () => new Response(JSON.stringify({ errors: [{ message: "slow down", extensions: { code: "RATELIMITED" } }] }),
      { status: 429, headers: { "retry-after": "60" } }) },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const store = openStore();
      const itemId = register(store);
      let failing = false;
      let clock = NOW;
      const { refresher, calls } = linearRefresher(store, () => ({ issues: [issue("a"), issue("b"), issue("c")],
        respond: (call) => failing && call.variables.after === "2" ? row.reply() : undefined }), undefined, () => clock);
      const poll = () => detailsAfterPoll(refresher, calls, itemId);
      assert.deepEqual(await poll(), ["a", "b", "c"]);
      failing = true;
      assert.deepEqual(await poll(), []);
      const membership = stored(membershipOf(store));
      assert.deepEqual([membership.latest.outcome, membership.latest.failure], ["failed", row.failure]);
      assert.deepEqual([memberIds(membership.lastGood?.snapshot), memberIds(membership.confirmed?.snapshot ?? undefined)], [["a", "b", "c"], ["a", "b", "c"]]);
      assert.equal(stored(store.readObservation(projectRef(), { role: "project" })).latest.outcome, "read");
      failing = false;
      clock = new Date(NOW.getTime() + 15 * 60_000);
      assert.deepEqual([await poll(), await poll()], [row.next, []]);
    });
  }
});

void test("polls the points budget refuses before any request leave the stored tickets reusable, unless a content failure came before them", async (context) => {
  const rows = [
    { name: "two refusals after a good read", broken: false, next: [] },
    { name: "a refusal after a content failure", broken: true, next: ["a", "b", "c"] },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const store = openStore();
      const itemId = register(store);
      let failing = false;
      let clock = NOW;
      const quota = new LinearQuota(() => clock);
      const { refresher, calls } = linearRefresher(store, () => ({ issues: [issue("a"), issue("b"), issue("c")],
        respond: () => failing ? { errors: [{ message: "boom" }], data: null } : undefined }), undefined, () => clock, quota);
      const poll = () => detailsAfterPoll(refresher, calls, itemId);
      const later = (minutes: number) => { clock = new Date(clock.getTime() + minutes * 60_000); };
      assert.deepEqual(await poll(), ["a", "b", "c"]);
      if (row.broken) {
        failing = true;
        await poll();
        failing = false;
      }
      later(61);
      const admitted = quota.admit();
      quota.settle("spend" in admitted ? admitted.spend : assert.fail(admitted.refusal), POINTS_BUDGET + 1);
      const sent = calls.length;
      await poll();
      later(15);
      await poll();
      assert.equal(calls.length, sent);
      assert.equal(stored(membershipOf(store)).latest.failure, "hourly-points-budget");
      assert.equal(stored(store.readObservation(projectRef(), { role: "project" })).latest.failure, "hourly-points-budget");
      later(61);
      assert.deepEqual([await poll(), await poll()], [row.next, []]);
    });
  }
});

void test("a refusal that overwrites a content failure still leaves the next read full", async (context) => {
  const rows = [
    { name: "a failed read, then a restart", rejected: false, restart: true },
    { name: "a rejected snapshot", rejected: true, restart: false },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const store = openStore();
      const itemId = register(store);
      let failing = false;
      let clock = NOW;
      const quota = new LinearQuota(() => clock);
      const source = (): Source => ({ issues: [issue("a"), issue("b"), failing && row.rejected ? issue("c", "completed", { completedAt: null }) : issue("c")],
        respond: () => failing && !row.rejected ? { errors: [{ message: "boom" }], data: null } : undefined });
      const start = () => linearRefresher(store, source, undefined, () => clock, quota);
      const later = (minutes: number) => { clock = new Date(clock.getTime() + minutes * 60_000); };
      let running = start();
      await running.refresher.refreshItem(itemId);
      failing = true;
      await running.refresher.refreshItem(itemId);
      failing = false;
      if (row.restart) running = start();
      later(61);
      const admitted = quota.admit();
      quota.settle("spend" in admitted ? admitted.spend : assert.fail(admitted.refusal), POINTS_BUDGET + 1);
      await running.refresher.refreshItem(itemId);
      assert.equal(stored(membershipOf(store)).latest.failure, "hourly-points-budget");
      later(61);
      assert.deepEqual(await detailsAfterPoll(running.refresher, running.calls, itemId), ["a", "b", "c"]);
    });
  }
});

void test("a snapshot the store rejects after a good read lands as failed on its own ticket", async () => {
  const store = openStore();
  const itemId = register(store);
  let completedWithoutTime = false;
  const { refresher } = linearRefresher(store, () => ({ issues: [completedWithoutTime ? issue("a", "completed", { completedAt: null }) : issue("a")] }));
  await refresher.refreshItem(itemId);
  completedWithoutTime = true;
  await refresher.refreshItem(itemId);
  const membership = stored(membershipOf(store));
  assert.deepEqual([membership.latest.outcome, membership.latest.failure, membership.latest.sequence], ["failed", "snapshot-rejected", 4]);
  assert.deepEqual(memberIds(membership.lastGood?.snapshot), ["a"]);
});

void test("each item is read by its own connection's driver and an unknown connection fails, and each read is logged with its outcome", async () => {
  const store = openStore();
  const read = (project: RefreshResult<"project">["readAt"]): MembershipRead => ({
    project: { outcome: "read", snapshot: { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" }, readAt: project, sourceChangedAt: null },
    membership: { outcome: "read", snapshot: { members: [] }, readAt: project, sourceChangedAt: null },
    cost: NO_COST,
  });
  const asked: string[] = [];
  const driver = (name: string): TrackerDriver => ({ refreshIntervalMs: 60_000, readMembership: (projectId) => { asked.push(`${name}:${projectId}`); return Promise.resolve(read(NOW.toISOString())); }, readLinks: () => Promise.resolve(linkReads()) });
  const registry = new TrackerDriverRegistry(new Map([["linear-a", driver("a")], ["linear-b", driver("b")]]));
  for (const ref of [projectRef("linear-a", "pa"), projectRef("linear-b", "pb"), projectRef("linear-c", "pc")]) register(store, ref);
  const diagnostics: unknown[] = [];
  await new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry, now: () => NOW, schedule: steppedSchedule().schedule, diagnostics: (message) => diagnostics.push(message) }).start();
  assert.deepEqual(asked.sort(), ["a:pa", "b:pb"]);
  assert.deepEqual(diagnostics.map(String).sort(), ["linear-a/pa: read, 0 requests, 0 points.", "linear-b/pb: read, 0 requests, 0 points.", "linear-c/pc: connection-unknown, 0 requests, 0 points."].map((line) => `Tracked work: read ${line}`));
  assert.equal(stored(membershipOf(store, projectRef("linear-c", "pc"))).latest.failure, "connection-unknown");
});

void test("a reopen seen only in history fails the read with no commit and no link read, a re-completion keeps the later time, and a failed next attempt keeps what was stored", async (context) => {
  const toCompleted = move("h1", "2026-12-04T00:00:00.000Z", "started", "completed");
  const reopen = move("h2", "2026-12-05T00:00:00.000Z", "completed", "started");
  const completion = (sourceChangedAt: string, sequence: number) => ({ sourceChangedAt, sequence, startedAt: NOW.toISOString() });
  const sibling = issue("b", "completed", { completedAt: "2026-12-03T00:00:00.000Z" });
  const siblingHistory = [move("b1", "2026-12-03T00:00:00.000Z", "started", "completed")];
  const rows = [
    { name: "complete then reopen during the read: the read fails as unresolved, keeping the stored members, and reads no links",
      page: issue("a", "completed", { completedAt: "2026-12-04T00:00:00.000Z" }),
      history: [toCompleted, reopen, move("h3", "2026-12-05T01:00:00.000Z", "started", "unstarted"), move("h4", "2026-12-05T02:00:00.000Z", "unstarted", "started"),
        move("h5", "2026-12-05T03:00:00.000Z", null, null)],
      outcome: ["failed", "completion-unresolved"], completion: null, links: [] },
    { name: "reopen then re-complete: the later completion is kept", page: issue("a", "completed", { completedAt: "2026-12-04T00:00:00.000Z" }),
      history: [toCompleted, reopen, move("h3", "2026-12-06T00:00:00.000Z", "started", "completed")], outcome: ["read", null],
      completion: completion("2026-12-06T00:00:00.000Z", 5), links: ["a"] },
    { name: "reopen only: the page says started, the read succeeds with no completion", page: issue("a", "started", { completedAt: "2026-12-04T00:00:00.000Z" }),
      history: [toCompleted, reopen], outcome: ["read", null], completion: null, links: [] },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const store = openStore();
      const itemId = register(store);
      let attempt: "started" | "row" | "failed" = "started";
      const { refresher, calls } = linearRefresher(store, () => ({
        issues: [attempt === "row" ? row.page : issue("a", "started"), sibling],
        details: { a: { history: attempt === "started" ? [] : row.history }, b: { history: siblingHistory } },
        respond: () => attempt === "failed" ? { errors: [{ message: "boom" }], data: null } : undefined,
      }));
      const completions = () => {
        const membership = stored(membershipOf(store));
        const confirmed = membership.confirmed?.outcome === "read" ? membership.confirmed.snapshot : undefined;
        return [membership.lastGood?.snapshot, confirmed].map((snapshot) => snapshot?.members.map((member) => member.presence === "present" && member.completion));
      };
      await refresher.refreshItem(itemId);
      attempt = "row";
      const sent = calls.length;
      await refresher.refreshItem(itemId);
      assert.deepEqual(askedIds(calls.slice(sent), "IssueLinks"), row.links);
      const membership = stored(membershipOf(store));
      assert.deepEqual([membership.latest.outcome, membership.latest.failure], row.outcome);
      const expected = [row.completion, completion("2026-12-03T00:00:00.000Z", 2)];
      assert.deepEqual(completions(), [expected, expected]);
      const project = stored(store.readObservation(projectRef(), { role: "project" }));
      assert.deepEqual([project.latest.outcome, project.confirmed?.sequence], ["read", project.latest.sequence]);
      attempt = "failed";
      await refresher.refreshItem(itemId);
      assert.equal(stored(membershipOf(store)).latest.outcome, "failed");
      assert.deepEqual(completions(), [expected, expected]);
    });
  }
});

void test("an item registered after start is read on its connection's next tick", async () => {
  const store = openStore();
  const { pending, schedule } = steppedSchedule();
  const { refresher } = linearRefresher(store, { issues: [issue("a")] }, schedule);
  await refresher.start();
  assert.deepEqual(pending.map((entry) => entry.delayMs), [900_000, 225_000]);
  const itemId = register(store);
  assert.deepEqual(membershipOf(store), { outcome: "unread" });
  pending.shift()?.callback();
  // The tick begins its project and membership tickets at once, so the shared counter's next value is 3, not 1.
  const probe = store.beginRefresh(projectRef("probe"), { role: "project" }, NOW.toISOString());
  assert.equal(probe.kind === "begun" && probe.ticket.sequence, 3);
  await refresher.refreshItem(itemId);
  assert.equal(stored(membershipOf(store)).latest.outcome, "read");
  assert.deepEqual(pending.map((entry) => entry.delayMs), [225_000, 900_000]);
});

void test("a reply delivered after shutdown commits nothing", async () => {
  const store = openStore();
  const itemId = register(store);
  let deliver: (response: Response) => void = () => {};
  let asked: () => void = () => {};
  const requested = new Promise<void>((resolve) => { asked = resolve; });
  const driver = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: keyFileSource(tokenPath),
    fetchRequest: () => new Promise<Response>((resolve) => { deliver = resolve; asked(); }),
    now: () => NOW,
    quota: new LinearQuota(() => NOW),
  });
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW, schedule: steppedSchedule().schedule });
  const reading = refresher.refreshItem(itemId);
  await requested;
  const stopped = refresher.stop();
  deliver(Response.json({ data: { project: { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work", updatedAt: NOW.toISOString(), externalLinks: { nodes: [] }, issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
  await Promise.all([reading, stopped]);
  assert.deepEqual(membershipOf(store), { outcome: "unread" });
  assert.deepEqual(store.readObservation(projectRef(), { role: "project" }), { outcome: "unread" });
});

const pr = (number: number) => `https://github.com/trig-point/cairn/pull/${number}`;
const done = (id: string, completedAt: string, attachments: readonly string[] = [pr(1)]) =>
  [issue(id, "completed", { completedAt }), { attachments }] as const;
const X = "2026-12-01T00:00:00.000Z";
const Y = "2026-12-03T00:00:00.000Z";

function completedSource(entries: readonly (readonly [Record<string, unknown>, { attachments: readonly string[] }])[], extra: Partial<Source> = {}): Source {
  return { issues: entries.map(([node]) => node), details: Object.fromEntries(entries.map(([node, detail]) => [String(node.id), detail])), ...extra };
}

const linkRows = (store: TrackedWorkStore, id: string) => store.listObservations("links", { connectionId: "linear-work", externalId: id });

void test("a completed member's links are read under the completion its membership read stamped", async () => {
  const store = openStore();
  const itemId = register(store);
  const source = completedSource([done("c", X, [pr(2641)])]);
  const { refresher, calls } = linearRefresher(store, { ...source, issues: [issue("a", "started"), issue("b", "canceled"), ...source.issues] });
  await refresher.refreshItem(itemId);
  const member = stored(membershipOf(store)).lastGood?.snapshot.members.find((entry) => entry.issueRef.externalId === "c");
  assert.ok(member?.presence === "present" && member.completion !== null);
  assert.deepEqual(member.completion, { sourceChangedAt: X, sequence: 2, startedAt: NOW.toISOString() });
  const links = stored(store.readObservation(member.issueRef, { role: "links", completion: member.completion }));
  assert.deepEqual([links.latest.outcome, links.lastGood?.snapshot], ["read", { links: [{ prRef: { connectionId: "github-work", externalId: "trig-point/cairn#2641" }, linkGeneration: 3 }] }]);
  assert.deepEqual([linkRows(store, "a"), linkRows(store, "b")], [[], []]);
  assert.deepEqual(calls.filter((call) => call.name === "IssueLinks").map((call) => call.variables.id0), ["c"]);
});

void test("the read log line carries the requests a read sent and their summed points, with points unknown once a request gets no reply or a reply has no cost", async () => {
  const source = completedSource([done("c", X, [pr(2641)])]);
  const issues = [issue("a", "started"), ...source.issues];
  const store = openStore();
  const itemId = register(store);
  const priced = linearRefresher(store, { ...source, issues, complexity: () => 7 });
  const expected: string[] = [];
  // The first read sends the list, detail and link batches; the second is a no-change poll.
  for (const poll of [0, 1]) {
    const sent = priced.calls.length;
    await priced.refresher.refreshItem(itemId);
    const requests = priced.calls.length - sent;
    expected.push(`Tracked work: read linear-work/project-1: read, ${requests} requests, ${requests * 7} points.`);
    if (poll === 0) assert.ok(priced.calls.some((call) => call.name === "IssueLinks"));
  }
  const readLines = (lines: readonly unknown[]) => lines.filter((line) => String(line).startsWith("Tracked work: read "));
  assert.deepEqual(readLines(priced.diagnostics), expected);
  const second = openStore();
  const unpriced = linearRefresher(second, { ...source, issues, complexity: (call) => call.name === "ProjectIssues" ? undefined : 7 });
  await unpriced.refresher.refreshItem(register(second));
  assert.deepEqual(readLines(unpriced.diagnostics), [`Tracked work: read linear-work/project-1: read, ${unpriced.calls.length} requests, points unknown.`]);
  const third = openStore();
  const lost = linearRefresher(third, { ...source, issues, complexity: () => 7, respond: (call) => { if (call.name === "IssueDetails") throw new Error("socket closed"); return undefined; } });
  await lost.refresher.refreshItem(register(third));
  assert.deepEqual(readLines(lost.diagnostics), ["Tracked work: read linear-work/project-1: unreachable, 3 requests, points unknown."]);
});

void test("a member whose links fail keeps its last good links while its sibling and the membership stay read", async () => {
  const store = openStore();
  const itemId = register(store);
  let failB = false;
  const source = completedSource([done("a", X), done("b", X, [pr(2), pr(3), pr(4)])], {
    respond: (call) => failB && call.name === "IssueAttachments" && call.variables.id === "b" ? { errors: [{ message: "boom" }], data: null } : undefined,
  });
  let clock = NOW;
  const { refresher } = linearRefresher(store, () => source, undefined, () => clock);
  await refresher.refreshItem(itemId);
  failB = true;
  clock = new Date(NOW.getTime() + 60 * 60_000);
  await refresher.refreshItem(itemId);
  const [rowA] = linkRows(store, "a");
  const [rowB] = linkRows(store, "b");
  assert.deepEqual([rowA?.latest.outcome, rowA?.latest.sequence], ["read", 7]);
  assert.deepEqual([rowB?.latest.outcome, rowB?.latest.failure], ["failed", "source-error"]);
  assert.deepEqual(rowB?.lastGood?.snapshot.links.map((link) => link.prRef.externalId), ["trig-point/cairn#2", "trig-point/cairn#3", "trig-point/cairn#4"]);
  assert.equal(stored(membershipOf(store)).latest.outcome, "read");
});

void test("each member's link scope comes from a membership read taken just before its ticket begins", async () => {
  const store = openStore();
  const itemId = register(store);
  const ids = Array.from({ length: 26 }, (_, index) => `m${String(index + 1).padStart(2, "0")}`);
  let recompleted = false;
  const respond = (call: Call) => {
    if (call.name !== "IssueLinks" || recompleted) return undefined;
    recompleted = true;
    // Another reader commits a membership read in which m26 was completed again, while the first batch is in flight.
    const confirmed = stored(membershipOf(store)).confirmed;
    const members = (confirmed?.outcome === "read" ? confirmed.snapshot.members : []).map((member) => {
      if (member.presence !== "present") return member;
      const { completion, retainedHistory, ...rest } = member;
      void completion;
      void retainedHistory;
      return rest.issueRef.externalId === "m26" ? { ...rest, completedAt: Y } : rest;
    });
    const begun = store.beginRefresh(projectRef(), { role: "membership" }, NOW.toISOString());
    assert.ok(begun.kind === "begun");
    store.commitRefresh(begun.ticket, { outcome: "read", snapshot: { members }, readAt: NOW.toISOString(), sourceChangedAt: null });
    return undefined;
  };
  const { refresher } = linearRefresher(store, completedSource(ids.map((id) => done(id, X)), { respond }));
  await refresher.refreshItem(itemId);
  assert.deepEqual(linkRows(store, "m26").map((row) => row.scope.completion.sourceChangedAt), [Y]);
  assert.deepEqual(linkRows(store, "m01").map((row) => row.scope.completion.sourceChangedAt), [X]);
});

void test("a membership read the store rejects starts no link read in that attempt", async () => {
  const store = openStore();
  const itemId = register(store);
  let rejected = false;
  const { refresher, calls } = linearRefresher(store, () => completedSource([[issue("a", "completed", { completedAt: rejected ? null : X }), { attachments: [pr(1)] }]]));
  await refresher.refreshItem(itemId);
  rejected = true;
  await refresher.refreshItem(itemId);
  assert.equal(stored(membershipOf(store)).latest.failure, "snapshot-rejected");
  assert.deepEqual(linkRows(store, "a").map((row) => row.latest.sequence), [3]);
  assert.equal(calls.filter((call) => call.name === "IssueLinks").length, 1);
});

void test("a completion that returns after a recompletion gets a new link scope and a new generation for the same PR", async () => {
  const store = openStore();
  const itemId = register(store);
  let completedAt = X;
  const { refresher } = linearRefresher(store, () => completedSource([done("a", completedAt)]));
  for (const time of [X, Y, X]) {
    completedAt = time;
    await refresher.refreshItem(itemId);
  }
  const rows = linkRows(store, "a").map((row) => [row.scope.completion.sourceChangedAt, row.scope.completion.sequence, row.latest.sequence,
    row.lastGood?.snapshot.links.map((link) => link.linkGeneration)]);
  assert.deepEqual(rows, [[X, 8, 9, [9]], [Y, 5, 6, [6]], [X, 2, 3, [3]]]);
});

void test("a full read after a failure still keeps a stored member the list left out while Linear places it in the project", async () => {
  const store = openStore();
  const itemId = register(store);
  let step: "first" | "failed" | "omitted" = "first";
  const { refresher } = linearRefresher(store, () => ({
    issues: step === "omitted" ? [issue("a"), issue("c")] : [issue("a"), issue("b"), issue("c")],
    placements: { b: { trashed: false, project: { id: PROJECT_UUID } } },
    respond: (call) => step === "failed" && call.variables.after === "2" ? { errors: [{ message: "boom" }], data: null } : undefined,
  }));
  for (const next of ["first", "failed", "omitted"] as const) {
    step = next;
    await refresher.refreshItem(itemId);
  }
  const membership = stored(membershipOf(store));
  assert.deepEqual([membership.latest.outcome, membership.latest.failure, memberIds(membership.lastGood?.snapshot)], ["failed", "membership-incomplete", ["a", "b", "c"]]);
});

void test("links are read for a new completion and retried after a failure on the next poll, every other scope only on the hourly sweep, and a completed member's stored blockers with its sweep", async () => {
  const store = openStore();
  const itemId = register(store);
  let clock = NOW;
  const blockedC = [issue("c", "completed", { completedAt: X }), { attachments: [pr(1)], relations: [{ type: "blocks", issue: { id: "outside", identifier: "CAI-9", state: { type: "started", name: "Started" } } }] }] as const;
  let entries: readonly (readonly [Record<string, unknown>, { attachments: readonly string[] }])[] = [blockedC];
  let failD = true;
  const respond = (call: Call) => failD && call.name === "IssueLinks" && call.variables.id0 === "d" ? { errors: [{ message: "boom" }], data: null } : undefined;
  const { refresher, calls } = linearRefresher(store, () => completedSource(entries, { respond }), undefined, () => clock);
  const poll = async (minutes: number) => {
    clock = new Date(NOW.getTime() + minutes * 60_000);
    const sent = calls.length;
    await refresher.refreshItem(itemId);
    return [askedIds(calls.slice(sent), "IssueLinks"), askedIds(calls.slice(sent), "IssueBlockerPages")];
  };
  assert.deepEqual(await poll(0), [["c"], []]);
  entries = [blockedC, done("d", Y)];
  assert.deepEqual(await poll(15), [["d"], []]);
  failD = false;
  assert.deepEqual([await poll(30), await poll(45), await poll(60)], [[["d"], []], [[], []], [["c"], ["c"]]]);
  assert.deepEqual(linkRows(store, "d").map((row) => [row.latest.outcome, row.lastGood?.snapshot.links.length]), [["read", 1]]);
});

void test("a store closed during the startup sweep is not read again and the sweep ends without throwing", async () => {
  const store = openStore();
  for (let index = 0; index < 10; index += 1) register(store, projectRef("linear-work", `project-${index}`));
  let closed = false;
  const readsAfterClose: string[] = [];
  const item = store.item.bind(store);
  store.item = (itemId) => { if (closed) readsAfterClose.push(itemId); return item(itemId); };
  let deliver: () => void = () => {};
  let asked: () => void = () => {};
  const requested = new Promise<void>((resolve) => { asked = resolve; });
  const failed = { outcome: "failed", failure: "aborted", readAt: NOW.toISOString() } as const;
  const driver: TrackerDriver = { refreshIntervalMs: 60_000, readMembership: () => new Promise((resolve) => { deliver = () => resolve({ project: failed, membership: failed, cost: NO_COST }); asked(); }), readLinks: () => Promise.resolve(linkReads()) };
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW, schedule: steppedSchedule().schedule });
  const sweep = refresher.start();
  await requested;
  const stopped = refresher.stop();
  deliver();
  await stopped;
  store.close();
  closed = true;
  openedStores.splice(openedStores.indexOf(store), 1);
  await sweep;
  assert.deepEqual(readsAfterClose, []);
});

type PrState = "open" | "merged" | "closed" | "missing" | "archived";
const MINUTE = 60_000;
const READY: OwnerAccess = { kind: "ready", token: "fixture-credential", generation: "g1" };

/** One PR as GitHub's GraphQL answers it for each state; a missing PR is a null `pullRequest`. */
const MERGED_AT = "2026-12-04T00:00:00Z";
function pullRequestOf(number: number, state: PrState) {
  const merged = state === "merged";
  return state === "missing" ? null : { number, title: `PR ${number}`, state: merged ? "MERGED" : state === "open" || state === "archived" ? "OPEN" : "CLOSED", merged,
    mergedAt: merged ? MERGED_AT : null, closedAt: state === "closed" ? "2026-12-04T00:00:00Z" : null, mergeCommit: merged ? { oid: "a".repeat(40) } : null };
}

/** GitHub's reply for the aliases asked: each PR as `states` says, open when unlisted, with a missing PR's NOT_FOUND error. */
function githubReply(variables: Record<string, unknown>, aliases: readonly string[], states: ReadonlyMap<string, PrState>): Response {
  const entries: [string, unknown][] = [["rateLimit", { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-05T13:00:00Z" }]];
  const errors: unknown[] = [];
  for (const alias of aliases) {
    const [number, repository, owner] = [Number(variables[`number${alias}`]), String(variables[`name${alias}`]), String(variables.owner)];
    const pullRequest = pullRequestOf(number, states.get(`${owner}/${repository}#${number}`) ?? "open");
    entries.push([`pr${alias}`, { nameWithOwner: `${owner}/${repository}`, databaseId: RENAMED_LINK.githubId, isArchived: states.get(`${owner}/${repository}#${number}`) === "archived", pullRequest }]);
    if (pullRequest === null) errors.push({ type: "NOT_FOUND", path: [`pr${alias}`, "pullRequest"], message: "Could not resolve to a PullRequest" });
  }
  return Response.json({ data: Object.fromEntries(entries), ...errors.length === 0 ? {} : { errors } });
}

/** The GitHub transport: records each call's owner and PR numbers, then fails the owner or answers from `states`. */
function githubFetch(fake: { calls: { owner: string; numbers: number[] }[]; states: ReadonlyMap<string, PrState>; failing: ReadonlySet<string>; limited: ReadonlySet<string>; unauthorized: ReadonlySet<string>; onSend: () => void; keel: { asked: string[]; reply: () => Response }; workflow: { asked: string[]; text: string | null } }): typeof fetch {
  return (_url, init) => {
    const { query, variables } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { query: string; variables: Record<string, unknown> };
    if (query.includes("query RepositoryWorkflow")) {
      const repository = `${String(variables.owner)}/${String(variables.name)}`;
      fake.workflow.asked.push(repository);
      return Promise.resolve(Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-05T13:00:00Z" },
        repository: { nameWithOwner: repository, defaultRevision: { oid: "a".repeat(40) }, workflow: fake.workflow.text === null ? null : blob(fake.workflow.text) } } }));
    }
    if (typeof variables.expression === "string") {
      fake.keel.asked.push(variables.expression);
      return Promise.resolve(fake.keel.reply());
    }
    const owner = String(variables.owner);
    const aliases = Object.keys(variables).filter((key) => key.startsWith("name")).map((key) => key.slice(4));
    fake.calls.push({ owner, numbers: aliases.map((alias) => Number(variables[`number${alias}`])) });
    fake.onSend();
    if (fake.unauthorized.has(owner)) return Promise.resolve(new Response("bad credentials", { status: 401 }));
    if (fake.limited.has(owner)) return Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after": "2400" } }));
    return Promise.resolve(fake.failing.has(owner) ? new Response("down", { status: 500 }) : githubReply(variables, aliases, fake.states));
  };
}

type Linked = { id: string; completedAt: string; category: "completed" | "canceled" | "started" | "unstarted"; prs: string[]; project: string; classLabels?: ("judgment" | "standard")[]; blockers?: readonly { externalId: string; identifier: string; category: WorkflowCategory }[] };
const present = ({ id, completedAt, category, classLabels, blockers }: Linked) => ({ ...classLabels && { classLabels }, issueRef: { connectionId: "linear-work", externalId: id }, presence: "present", identifier: `CAI-${id}`, previousIdentifiers: [],
  title: id, url: `https://linear.app/cairn/issue/${id}`, teamId: "team", workflowStateId: "state", workflowStateName: category, category, priorityRank: null, transitions: [] as never[],
  blockedBy: (blockers ?? []).map(({ externalId, identifier, category: blockerCategory }) => ({ issueRef: { connectionId: "linear-work", externalId }, identifier, category: blockerCategory, stateName: blockerCategory === "started" ? "Doing" : "Todo" })),
  descriptionWait: null, sourceChangedAt: completedAt, completedAt: category === "completed" ? completedAt : null }) as const;

/** Completed members with their PRs behind a stub driver, a GitHub transport that answers from `states`, and a clock the test steps. */
function mergeSetup(options: { catchUpOnStart?: boolean; fleet?: () => FleetReading; path?: string; intervalMs?: number; staleAfterMs?: number; caps?: Partial<MergeReadCaps>; keelSource?: KeelSource; linkedKeel?: KeelSource; onSend?: (store: TrackedWorkStore) => void; onAccess?: (store: TrackedWorkStore) => void; busy?: boolean; onKeelSource?: (repository: string) => void; status?: typeof fetch; required?: typeof fetch; releases?: typeof fetch; readyOwners?: string[]; teams?: readonly string[]; readReviewHistory?: HostReviewRead; buildTokens?: BuildTokenSources } = {}) {
  const intervalMs = options.intervalMs ?? 15 * MINUTE;
  const busy = options.busy === true ? busyStoreSetup(storePath(), BUSY_READ, OPENED) : undefined;
  const store = busy?.store ?? openStore(options.path);
  const itemId = register(store);
  if (options.keelSource !== undefined) assert.equal(store.updateInputs(itemId, 1, { keelSource: options.keelSource }).kind, "updated");
  const itemIds = [itemId];
  const keel = { asked: [] as string[], reply: () => {
    const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
    Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: null });
    return Response.json(response);
  } };
  const workflow = { asked: [] as string[], text: null as string | null };
  const owners = new Map<string, OwnerAccess>();
  const states = new Map<string, PrState>();
  const failing = new Set<string>();
  const limited = new Set<string>();
  const unauthorized = new Set<string>();
  const calls: { owner: string; numbers: number[] }[] = [];
  const members: Linked[] = [];
  const linksAsked: string[][] = [];
  const quota = new LinearQuota(() => clock);
  const diagnostics: unknown[] = [];
  const linkFailure: { reason?: string } = {};
  const linkWait: { current?: (ids: readonly string[]) => Promise<void> } = {};
  const membership = { fail: false, wait: undefined as Promise<void> | undefined };
  const linked: { current: KeelSource | null | undefined } = { current: options.linkedKeel ?? null };
  let clock = NOW;
  /** Linear's plan tickets by key: a category, null for not found, or a failure's reason. A test sets `wait` to hold the answer. */
  const outside = { askedAt: new Map<string, string>(), tickets: new Map<string, WorkflowCategory | null | Readonly<{ reason: string }>>(), projects: new Map<string, Readonly<{ projectName: string; projectUrl: string }>>(), asked: [] as string[][], wait: undefined as Promise<void> | undefined, teamsWait: undefined as Promise<void> | undefined, readTeams: undefined as LinearDriver["readTeamKeys"] | undefined };
  /** Descriptions by issue id, or a failure's reason. */
  const descriptions = { texts: new Map<string, string | Readonly<{ reason: string }>>(), asked: [] as string[][] };
  const readTickets: OutsideTicketReader["readTickets"] = async (keys) => {
    outside.asked.push([...keys]);
    await outside.wait;
    const reads: OutsideReads["reads"] = new Map(keys.map((key) => {
      const found = outside.tickets.get(key) ?? null;
      return [key, typeof found === "object" && found !== null ? { kind: "failed", ...found } : { kind: "answered",
        ticket: found === null ? null : { issueId: `uuid-${key}`, key, url: `https://localhost/issue/${key}`, statusName: found, category: found, blockedBy: [], descriptionWait: null, ...(outside.projects.get(key) ?? {}) } }] as const;
    }));
    return { reads, cost: { requests: 1, points: 1 }, askedAt: outside.askedAt };
  };
  const driver: TrackerDriver = {
    ...options.teams === undefined ? {} : { readTickets, readTeamKeys: async (signal: AbortSignal) => {
      if (outside.readTeams !== undefined) return outside.readTeams(signal);
      await outside.teamsWait;
      return { kind: "read", workspace: "cairn", teamKeys: options.teams! } as const;
    } },
    refreshIntervalMs: intervalMs,
    ...{ readDescriptions: ((ids) => {
      descriptions.asked.push([...ids]);
      return Promise.resolve({ reads: new Map(ids.map((id) => { const found = descriptions.texts.get(id) ?? null; return [id, typeof found === "object" && found !== null ? { kind: "failed", ...found } as const : { kind: "answered", found: true, description: found } as const] as const; })), cost: { requests: 1, points: 11 } });
    }) satisfies DescriptionReader["readDescriptions"] },
    readMembership: async (projectId) => {
      await membership.wait;
      return {
      project: { outcome: "read", snapshot: { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work", ...linked.current === undefined ? {} : { keelSource: linked.current } }, readAt: clock.toISOString(), sourceChangedAt: null },
      membership: membership.fail ? { outcome: "failed", failure: "unreachable", readAt: clock.toISOString() }
        : { outcome: "read", snapshot: { members: members.filter((member) => member.project === projectId).map(present) }, readAt: clock.toISOString(), sourceChangedAt: null },
      cost: NO_COST,
      };
    },
    readLinks: async (ids) => {
      linksAsked.push([...ids]);
      await linkWait.current?.(ids);
      const reads = linkReads(ids.map((id): [string, RefreshResult<"links">] => [id, linkFailure.reason !== undefined ? { outcome: "failed", failure: linkFailure.reason, readAt: clock.toISOString() }
      : { outcome: "read", readAt: clock.toISOString(), sourceChangedAt: null,
        snapshot: { links: (members.find((member) => member.id === id)?.prs ?? []).map((externalId) => ({ prRef: { connectionId: "github-work", externalId } })) } }]));
      return options.status === undefined ? reads : Object.assign(reads, { cost: { requests: 1, points: 1 } });
    },
  };
  const access = (owner: string) => {
    options.onAccess?.(store);
    return Promise.resolve(owners.get(owner) ?? READY);
  };
  const fetchMerge = githubFetch({ calls, states, failing, limited, unauthorized, keel, workflow, onSend: () => options.onSend?.(store) });
  const reader = new GitHubMergeReader({
    access, now: () => clock, refreshIntervalMs: intervalMs, ...options.caps === undefined ? {} : { caps: options.caps }, readyOwners: () => Promise.resolve(options.readyOwners ?? []),
    fetchRequest: (url, init) => ((url as string).includes("/compare/") || (typeof init?.body === "string" && init.body.includes("query RepositoryReleases"))) && options.releases !== undefined ? options.releases(url, init)
      : ((url as string).includes("/branches/") || (typeof init?.body === "string" && init.body.includes("query RequiredChecks"))) && options.required !== undefined ? options.required(url, init)
        : typeof init?.body === "string" && init.body.includes("PullRequestStatuses") && options.status !== undefined ? options.status(url, init) : fetchMerge(url, init),
  });
  const derive = { refreshIntervalMs: { project: intervalMs, membership: intervalMs }, reviewStates: new Map() };
  const stepped = steppedSchedule(() => clock.getTime());
  const refresher = new TrackedWorkRefresher({ store, catchUpOnStart: options.catchUpOnStart, policies: new Map([["linear-work", { derive, staleAfterMs: options.staleAfterMs ?? null }]]), registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => clock, schedule: stepped.schedule, merges: reader, ...options.fleet === undefined ? {} : { waits: new ReadyWaits({ hasTeam: () => true, store, fleet: options.fleet, now: () => clock.getTime() }) }, onKeelSource: options.onKeelSource, readReviewHistory: options.readReviewHistory, buildTokens: options.buildTokens, diagnostics: (message) => diagnostics.push(message), ...options.status === undefined ? {} : { quota }, ...options.teams === undefined ? {} : { teamKeys: new LinearTeamKeys(() => {}) } });
  const pass = (minutes: number) => {
    clock = new Date(NOW.getTime() + minutes * MINUTE);
    return refresher.passConnection("linear-work");
  };
  const link = (id: string, prs: string[], completedAt = X, category: Linked["category"] = "completed", project = "project-1") => { members.push({ id, completedAt, category, prs, project }); };
  const addProject = (externalId: string) => { itemIds.push(register(store, projectRef("linear-work", externalId))); return itemIds.at(-1)!; };
  const poll = async (minutes: number) => {
    clock = new Date(NOW.getTime() + minutes * MINUTE);
    const sent = calls.length;
    for (const id of itemIds) await refresher.refreshItem(id);
    return calls.slice(sent);
  };
  const rows = (externalId: string) => store.listObservations("merge", { connectionId: "github-work", externalId });
  const tick = (minutes: number, delayMinutes: number) => {
    clock = new Date(NOW.getTime() + minutes * MINUTE);
    const index = stepped.pending.findIndex(({ delayMs }) => Math.abs(delayMs - delayMinutes * MINUTE) <= 5_000);
    assert.ok(index >= 0, `the ${delayMinutes}-minute timer is armed`);
    stepped.pending.splice(index, 1)[0]!.callback();
  };
  const fireDue = (minutes: number) => {
    clock = new Date(NOW.getTime() + minutes * MINUTE);
    for (const entry of stepped.pending.filter(({ dueAt }) => dueAt <= clock.getTime())) {
      stepped.pending.splice(stepped.pending.indexOf(entry), 1);
      entry.callback();
    }
  };
  /** Runs the one timer a read left armed, at the time given, and returns the GitHub calls it made. */
  const wake = async (minutes: number) => {
    clock = new Date(NOW.getTime() + minutes * MINUTE);
    const sent = calls.length;
    stepped.pending.pop()?.callback();
    await refresher.idle();
    return calls.slice(sent);
  };
  const state = () => deriveTrackedWork({ item: store.item(itemId)!, evidence: loadItemEvidence(store, store.item(itemId)!), evaluatedAt: clock.getTime(), policy: derive });
  const page = (shown = itemId) => buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: clock.getTime(), mergeReader: true,
    items: [{ item: store.item(shown)!, evidence: loadItemEvidence(store, store.item(shown)!) }], startedPrReads: loadStartedPrReads(store, [store.item(shown)!.projectRef]), neglectWindowMs: new Map(), claims: [],
    policyFor: () => ({ derive, staleAfterMs: null }), outsideTickets: (connectionId) => store.outsideTickets(connectionId), reviews: store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }) });
  return { pass, outside, descriptions, driver, store, owners, states, failing, limited, unauthorized, calls, keel, workflow, link, addProject, poll, rows, state, page, refresher, itemId, wake, linkFailure, linkWait, linked, pending: stepped.pending, holder: busy?.holder, members, linksAsked, tick, quota, diagnostics,
    membership, fireDue, delayReply: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}
const planStates = (run: ReturnType<typeof mergeSetup>) => {
  const { selection } = run.page();
  return selection.kind === "project" ? selection.detail.keel?.tasks.map(({ state }) => state) : undefined;
};

function spendPolls(quota: LinearQuota, amount: number): void {
  for (let count = 0; count < amount; count += 1) {
    const admission = quota.admit();
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
}

void test("a crowded polling share slows unchanged projects while active projects keep their interval", async () => {
  const run = mergeSetup({ intervalMs: 15 * MINUTE, status: statusGithub().status });
  const quiet = run.addProject("project-2");
  run.link("active", [], X, "started");
  run.link("quiet", [], X, "unstarted", "project-2");
  await run.refresher.start();
  const sequence = (itemId: string) => {
    const item = run.store.item(itemId)!;
    return stored(run.store.readObservation(item.projectRef, { role: "membership" })).latest.sequence;
  };
  const initial = [sequence(run.itemId), sequence(quiet)];
  spendPolls(run.quota, 200);
  run.fireDue(15);
  await run.refresher.idle();
  const first = [sequence(run.itemId), sequence(quiet)];
  assert.ok(first[0]! > initial[0]!);
  assert.ok(first[1]! > initial[1]!);
  spendPolls(run.quota, 300);
  run.fireDue(30);
  await run.refresher.idle();
  const crowded = [sequence(run.itemId), sequence(quiet)];
  assert.ok(crowded[0]! > first[0]!);
  assert.equal(crowded[1], first[1]);
  run.fireDue(45);
  await run.refresher.idle();
  assert.ok(sequence(run.itemId) > crowded[0]!);
  assert.ok(sequence(quiet) > crowded[1]!);
  await run.refresher.stop();
});

void test("a quiet project read just after a tick gets a full read on the second tick", async () => {
  const run = mergeSetup({ intervalMs: 15 * MINUTE, status: statusGithub().status });
  const another = run.addProject("project-2");
  run.link("quiet", [], X, "unstarted");
  run.link("other", [], X, "unstarted", "project-2");
  const read = run.driver.readMembership;
  let delayNext = false;
  const order: string[] = [];
  Object.assign(run.driver, { readMembership: async (...args: Parameters<typeof read>) => {
    order.push(args[0]);
    if (delayNext) { delayNext = false; run.delayReply(1_000); }
    return read(...args);
  } });
  await run.refresher.start();
  order.length = 0;
  delayNext = true;
  run.fireDue(15);
  await run.refresher.idle();
  const quiet = order[1] === "project-1" ? run.itemId : another;
  const sequence = () => stored(run.store.readObservation(run.store.item(quiet)!.projectRef, { role: "membership" })).latest.sequence;
  assert.equal(stored(run.store.readObservation(run.store.item(quiet)!.projectRef, { role: "membership" })).latest.startedAt,
    new Date(NOW.getTime() + 15 * MINUTE + 1_000).toISOString());
  const initial = sequence();
  spendPolls(run.quota, 500);
  run.fireDue(30);
  await run.refresher.idle();
  assert.equal(sequence(), initial);
  run.fireDue(44.99);
  await run.refresher.idle();
  assert.equal(sequence(), initial, "the follow-up stays behind the next tick");
  run.fireDue(45);
  await run.refresher.idle();
  assert.ok(sequence() > initial, "the full pass reads the quiet project on the second tick");
  await run.refresher.stop();
});

void test("a skipped project remains current for the extra interval without extending other projects", async () => {
  const interval = 15 * MINUTE;
  const run = mergeSetup({ intervalMs: interval, staleAfterMs: interval * 1.25, status: statusGithub().status });
  const quiet = run.addProject("project-2");
  run.link("active", [], X, "started");
  run.link("quiet", [], X, "unstarted", "project-2");
  await run.refresher.start();
  spendPolls(run.quota, 500);
  run.fireDue(15);
  await run.refresher.idle();
  run.fireDue(20);
  await run.refresher.idle();
  const policyFor = (connectionId: string, itemId?: string) => run.refresher.policyFor(connectionId, itemId);
  const item = run.store.item(quiet)!;
  const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: NOW.getTime() + 20 * MINUTE,
    items: [{ item, evidence: loadItemEvidence(run.store, item) }], neglectWindowMs: new Map(), claims: [], policyFor });
  assert.equal(page.sources.linear.state, "connected");
  assert.equal(policyFor("linear-work", quiet).staleAfterMs, interval * 2.25);
  assert.equal(policyFor("linear-work", run.itemId).staleAfterMs, interval * 1.25);
  const active = run.store.item(run.itemId)!;
  const activePage = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: NOW.getTime() + 34 * MINUTE,
    items: [{ item: active, evidence: loadItemEvidence(run.store, active) }], neglectWindowMs: new Map(), claims: [], policyFor });
  assert.equal(activePage.sources.linear.state, "stale");
  await run.refresher.stop();
});

void test("skipped projects keep their limit until a full read", async (context) => {
  for (const scenario of ["a late read is skipped only once", "a failed read keeps the limit", "a plan stays current during a full read", "pressure stays consistent during a pass", "a refused plan read keeps the limit"] as const) await context.test(scenario, async () => {
    const run = mergeSetup({ staleAfterMs: 15 * MINUTE * 1.25, status: statusGithub().status, linkedKeel: KEEL_SOURCE,
      ...scenario === "a refused plan read keeps the limit" ? { caps: { pointsSharePercent: 0.0001 } } : {} });
    run.link("quiet", [], X, "completed");
    if (scenario === "pressure stays consistent during a pass") { run.addProject("project-2"); run.link("other", [], X, "unstarted", "project-2"); }
    await run.refresher.start();
    if (scenario !== "a failed read keeps the limit") await run.pass(13);
    spendPolls(run.quota, 500);
    if (scenario === "pressure stays consistent during a pass") { let checks = 0; run.quota.pollingCrowded = () => ++checks <= 2; }
    run.fireDue(15);
    await run.refresher.idle();
    if (scenario === "pressure stays consistent during a pass") {
      assert.equal(stored(run.store.readObservation(run.store.item(run.itemId)!.projectRef, { role: "membership" })).latest.startedAt, new Date(NOW.getTime() + 13 * MINUTE).toISOString());
    } else if (scenario === "a late read is skipped only once") {
      const ref = run.store.item(run.itemId)!.projectRef;
      const before = stored(run.store.readObservation(ref, { role: "membership" })).latest.sequence;
      run.fireDue(30);
      await run.refresher.idle();
      assert.ok(stored(run.store.readObservation(ref, { role: "membership" })).latest.sequence > before);
    } else if (scenario === "a failed read keeps the limit" || scenario === "a refused plan read keeps the limit") {
      const plan = () => stored(run.store.readObservation(projectRef(), { role: "keel", ...KEEL_SOURCE })).latest.sequence;
      const before = plan(), sends = run.keel.asked.length;
      if (scenario === "a failed read keeps the limit") run.membership.fail = true;
      run.fireDue(30);
      await run.refresher.idle();
      assert.equal(run.refresher.policyFor("linear-work", run.itemId).staleAfterMs, 15 * MINUTE * 2.25);
      if (scenario === "a failed read keeps the limit") assert.equal(stored(run.store.readObservation(projectRef(), { role: "membership" })).latest.outcome, "failed");
      if (scenario === "a refused plan read keeps the limit") assert.deepEqual([plan(), run.keel.asked.length], [before, sends]);
      run.fireDue(33.76);
      await run.refresher.idle();
      const item = run.store.item(run.itemId)!;
      const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: NOW.getTime() + 33.76 * MINUTE,
        items: [{ item, evidence: loadItemEvidence(run.store, item) }], neglectWindowMs: new Map(), claims: [], mergeReader: true,
        policyFor: (connectionId, itemId) => run.refresher.policyFor(connectionId, itemId) });
      assert.equal(page.sources[scenario === "a failed read keeps the limit" ? "linear" : "github"].state, "stale");
      if (scenario === "a failed read keeps the limit") spendPolls(run.quota, 500);
      const beforeTick = stored(run.store.readObservation(item.projectRef, { role: "membership" })).latest.sequence;
      run.fireDue(45);
      await run.refresher.idle();
      if (scenario === "a failed read keeps the limit") assert.deepEqual([run.quota.pollingCrowded(), stored(run.store.readObservation(item.projectRef, { role: "membership" })).latest.sequence > beforeTick], [true, true]);
      assert.equal(run.refresher.policyFor("linear-work", run.itemId).staleAfterMs, 15 * MINUTE * 1.25);
    } else {
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<Response>();
      run.keel.reply = () => { entered.resolve(); return release.promise as unknown as Response; };
      run.fireDue(30);
      await entered.promise;
      run.delayReply(4 * MINUTE);
      const during = run.refresher.policyFor("linear-work", run.itemId).staleAfterMs, item = run.store.item(run.itemId)!;
      const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: NOW.getTime() + 34 * MINUTE, items: [{ item, evidence: loadItemEvidence(run.store, item) }],
        neglectWindowMs: new Map(), claims: [], mergeReader: true, policyFor: (connectionId, itemId) => run.refresher.policyFor(connectionId, itemId) });
      assert.equal(page.sources.github.state, "connected");
      release.resolve(Response.json(keelReply(blob())));
      await run.refresher.idle();
      assert.deepEqual([during, run.refresher.policyFor("linear-work", run.itemId).staleAfterMs], [15 * MINUTE * 2.25, 15 * MINUTE * 2.25]);
      run.fireDue(45);
      await run.refresher.idle();
      assert.equal(run.refresher.policyFor("linear-work", run.itemId).staleAfterMs, 15 * MINUTE * 1.25);
    }
    await run.refresher.stop();
  });
});

void test("a change seen on an hourly read keeps the next hourly poll", async () => {
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: statusGithub().status });
  run.link("recent", [], new Date(NOW.getTime() - 50 * MINUTE).toISOString(), "unstarted");
  await run.refresher.start();
  const sequence = () => stored(run.store.readObservation(run.store.item(run.itemId)!.projectRef, { role: "membership" })).latest.sequence;
  const initial = sequence();
  run.fireDue(30);
  await run.refresher.idle();
  spendPolls(run.quota, 500);
  run.fireDue(60);
  await run.refresher.idle();
  assert.ok(sequence() > initial, "the project changed during the preceding read interval");
  await run.refresher.stop();
});

void test("a change since a delayed previous read keeps the next poll", async () => {
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: statusGithub().status });
  run.link("recent", [], X, "unstarted");
  await run.refresher.start();
  run.members[0]!.completedAt = new Date(NOW.getTime() + 120 * MINUTE).toISOString();
  await run.pass(180);
  const sequence = () => stored(run.store.readObservation(run.store.item(run.itemId)!.projectRef, { role: "membership" })).latest.sequence;
  const initial = sequence();
  run.delayReply(30 * MINUTE);
  spendPolls(run.quota, 500);
  run.fireDue(240);
  await run.refresher.idle();
  assert.ok(sequence() > initial, "the change is newer than the read before last");
  await run.refresher.stop();
});

void test("a changed class label or blocker keeps the next poll without a new timestamp", async () => {
  const results: boolean[] = [];
  for (const change of ["class label", "blocker"] as const) {
    const run = mergeSetup({ intervalMs: 15 * MINUTE, status: statusGithub().status });
    run.link("quiet", [], X, "unstarted");
    await run.refresher.start();
    if (change === "class label") run.members[0]!.classLabels = ["judgment"];
    else run.members[0]!.blockers = [{ externalId: "blocked", identifier: "FAKE-19", category: "started" }];
    await run.pass(15);
    const sequence = () => stored(run.store.readObservation(run.store.item(run.itemId)!.projectRef, { role: "membership" })).latest.sequence;
    const initial = sequence();
    spendPolls(run.quota, 500);
    run.fireDue(30);
    await run.refresher.idle();
    results.push(sequence() > initial);
    await run.refresher.stop();
  }
  assert.deepEqual(results, [true, true], "each change keeps the next poll");
});

void test("crowded polls still read a new project and retry a failed project", async () => {
  const run = mergeSetup({ intervalMs: 15 * MINUTE, status: statusGithub().status });
  await run.refresher.start();
  run.membership.fail = true;
  await run.refresher.refreshItem(run.itemId);
  const failedRef = run.store.item(run.itemId)!.projectRef;
  const failed = stored(run.store.readObservation(failedRef, { role: "membership" })).latest;
  assert.equal(failed.outcome, "failed");
  run.membership.fail = false;
  const added = run.addProject("project-2");
  const addedRef = run.store.item(added)!.projectRef;
  assert.equal(run.store.readObservation(addedRef, { role: "membership" }).outcome, "unread");
  spendPolls(run.quota, 500);
  run.fireDue(15);
  await run.refresher.idle();
  assert.equal(stored(run.store.readObservation(failedRef, { role: "membership" })).latest.outcome, "read");
  assert.equal(stored(run.store.readObservation(addedRef, { role: "membership" })).latest.outcome, "read");
  await run.refresher.stop();
});

function moveSetup(open = false, releases?: typeof fetch) {
  const run = mergeSetup({ keelSource: KEEL_SOURCE, ...(open ? { status: statusGithub().status } : {}), ...(releases === undefined ? {} : { releases }) });
  const issueId = "900001";
  const pullRequest = { connectionId: "github-work", externalId: `${KEEL_SOURCE.repository}#49` };
  const key = { issue: { ...projectRef(), externalId: issueId }, trigger: "merge", pullRequest } as const;
  const targetId = "waiting";
  const landedId = "landed";
  const githubActor = { type: "integration", subType: "github" };
  const history = [{ toStateId: landedId, at: Date.parse(MERGED_AT), sourceActor: githubActor as typeof githubActor | null }];
  const statuses = [{ id: targetId, name: "Queued for release", type: "completed" }];
  const write = { attempts: [] as string[], current: landedId, error: false, left: false, lag: false };
  const driver = {
    readMoveTicket: (_issue: string, _project: string, addresses: readonly string[], _signal: AbortSignal, spend?: (cost: ReadCost) => void) => {
      spend?.({ requests: 1, points: 2 });
      return Promise.resolve(write.left || !addresses.some((address) => run.members[0]!.prs.includes(address))
        ? { kind: "left" as const }
        : { kind: "read" as const, state: { id: write.current, category: open ? "started" as const : "completed" as const }, history, statuses });
    },
    writeMoveTicket: (_issue: string, target: string, _signal: AbortSignal, spend?: (cost: ReadCost) => void) => {
      spend?.({ requests: 1, points: 3 });
      assert.ok(run.store.projectTicketMoves(projectRef(), "merge", true).some(({ state }) => state.kind === "sent"));
      write.attempts.push(target);
      if (write.error) return Promise.resolve({ kind: "failed" as const, reason: "status-rejected" });
      if (!write.lag) {
        write.current = target;
        history.push({ toStateId: target, at: Math.max(...history.map(({ at }) => at)) + 1, sourceActor: null });
      }
      return Promise.resolve({ kind: "accepted" as const });
    },
  };
  Object.assign(run.driver, driver);
  const workflow = (postMerge: string | null) => {
    const reply = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
    Object.assign(reply.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: postMerge === null ? null : blob(postMerge) });
    run.keel.reply = () => Response.json(reply);
  };
  workflow('{"version":1,"postMerge":{"onMerge":"Queued for release"}}');
  run.link(issueId, [pullRequest.externalId], X, open ? "started" : "completed");
  run.link("900002", [], X, "started");
  const enable = () => run.pass((Date.parse(MERGED_AT) - NOW.getTime()) / MINUTE - 1);
  const merge = () => run.states.set(pullRequest.externalId, "merged");
  const sent = () => run.store.saveTicketMove({ ...key, projectId: projectRef().externalId, ticketKey: "CAI-900001",
    mergedAt: new Date(MERGED_AT).toISOString(), revision: "a".repeat(40),
    state: { kind: "sent", targetId, since: NOW.getTime(), sourceAt: Date.parse(MERGED_AT), failure: null } });
  return { ...run, key, targetId, landedId, history, statuses, write, workflow, enable, merge, sent, writer: driver, githubActor };
}

void test("a merge moves its ticket once while another ticket is open and mirroring is off", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  await run.pass(0);
  assert.deepEqual(run.write.attempts, [run.targetId]);
  assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "target", targetId: run.targetId, sourceAt: Date.parse(MERGED_AT) + 1 });
  assert.ok(run.diagnostics.some((message) => typeof message === "string" && message.includes("read linear-work/project-1:") && message.includes("3 requests, 7 points")));
  run.write.current = run.landedId;
  await run.pass(15);
  assert.deepEqual(run.write.attempts, [run.targetId]);
});

void test("an absent or unreadable workflow cannot move a ticket, even after a good read", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.workflow("bad JSON");
  await run.pass(0);
  assert.deepEqual(run.write.attempts, []);
  assert.ok(run.store.moveWorkflowSince(projectRef()));
  run.workflow(null);
  await run.pass(15);
  assert.deepEqual(run.write.attempts, []);
  assert.equal(run.store.moveWorkflowSince(projectRef()), null);
});

void test("a refused ticket move stays visible and retries from fresh evidence", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.write.error = true;
  await run.pass(0);
  assert.deepEqual(run.store.projectTicketMoves(projectRef(), "merge").map(({ ticketKey, state }) => ({ ticketKey, state })), [{
    ticketKey: "CAI-900001", state: { kind: "sent", targetId: run.targetId, since: NOW.getTime(), sourceAt: Date.parse(MERGED_AT), failure: "status-rejected" },
  }]);
  const before = run.page().selection;
  assert.deepEqual(before.kind === "project" && before.detail.failedReads?.map(failedReadText), ["Merge status for CAI-900001: status-rejected"]);
  run.write.error = false;
  await run.pass(15);
  assert.deepEqual(run.write.attempts, [run.targetId, run.targetId]);
  const after = run.page().selection;
  assert.equal(after.kind === "project" && after.detail.failedReads, undefined);
});

void test("a fresh read leaves a ticket that moved to a different project", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.write.left = true;
  await run.pass(0);
  assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "left" });
  assert.deepEqual(run.write.attempts, []);
});

void test("two merged pull requests keep separate decisions and one status write", async () => {
  const run = moveSetup();
  const pullRequest = { ...run.key.pullRequest, externalId: `${KEEL_SOURCE.repository}#50` };
  run.members[0]!.prs.push(pullRequest.externalId);
  await run.enable();
  run.merge();
  run.states.set(pullRequest.externalId, "merged");
  run.write.lag = true;
  await run.pass(0);
  assert.deepEqual([run.store.ticketMoveState(run.key)?.kind, run.store.ticketMoveState({ ...run.key, pullRequest })?.kind].sort(), ["accepted", "pending"]);
  assert.deepEqual(run.write.attempts, [run.targetId]);
});

void test("a second pass leaves an accepted move alone when its new status is still missing", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.write.lag = true;
  await run.pass(0);
  assert.equal(run.store.ticketMoveState(run.key)?.kind, "accepted");
  await run.pass(15);
  assert.equal(run.store.ticketMoveState(run.key)?.kind, "accepted");
  assert.deepEqual(run.write.attempts, [run.targetId]);
});

for (const invalid of ["missing", "started"] as const) {
  void test(`a ${invalid} target blocks Done only for the history wait and never gets a write`, async () => {
    const run = moveSetup();
    await run.enable();
    run.merge();
    if (invalid === "missing") run.statuses.length = 0;
    else run.statuses[0]!.type = invalid;
    await run.pass(0);
    assert.equal(run.store.hasPendingTicketMoves(projectRef(), "merge", NOW.getTime(), run.driver.refreshIntervalMs), true);
    await run.pass(30);
    assert.equal(run.store.hasPendingTicketMoves(projectRef(), "merge", NOW.getTime() + 30 * MINUTE, run.driver.refreshIntervalMs), false);
    assert.deepEqual(run.write.attempts, []);
    const page = run.page().selection;
    assert.ok(page.kind === "project" && page.detail.failedReads?.some(({ read }) => read === "ticket-move"));
    run.history.push({ toStateId: run.landedId, at: Date.parse(MERGED_AT) + 1, sourceActor: null });
    await run.pass(45);
    assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "left" });
  });
}

void test("a ticket in the target waits for the second merge to change its status", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  await run.pass(0);
  const second = { ...run.key.pullRequest, externalId: `${KEEL_SOURCE.repository}#50` };
  run.members[0]!.prs.push(second.externalId);
  run.states.set(second.externalId, "merged");
  const later = Date.parse(MERGED_AT) + 1;
  run.history.at(-1)!.at = later + 1;
  const readAt = NOW.toISOString();
  const completion = stored(run.store.readObservation(projectRef(), { role: "membership" })).confirmed?.snapshot?.members[0];
  assert.ok(completion?.presence === "present" && completion.completion);
  const linksScope = { role: "links", completion: completion.completion } as const;
  const begun = run.store.beginRefresh(run.key.issue, linksScope, readAt);
  assert.equal(begun.kind, "begun");
  run.store.commitRefresh(begun.ticket, { outcome: "read", readAt, sourceChangedAt: null, snapshot: { links: [{ prRef: second }] } });
  const link = stored(run.store.readObservation(run.key.issue, linksScope)).confirmed?.snapshot?.links[0];
  assert.ok(link);
  const merge = run.store.beginRefresh(second, { role: "merge", memberRef: run.key.issue, completion: completion.completion, linkGeneration: link.linkGeneration }, readAt);
  assert.equal(merge.kind, "begun");
  run.store.commitRefresh(merge.ticket, { outcome: "read", readAt, sourceChangedAt: new Date(later).toISOString(), snapshot: {
    repositoryRef: { ...second, externalId: KEEL_SOURCE.repository }, state: "merged", deliveredRevision: "a".repeat(40),
  } });
  await run.pass(15);
  assert.equal(run.store.ticketMoveState({ ...run.key, pullRequest: second })?.kind, "pending");
  run.write.current = run.landedId;
  run.history.push({ toStateId: run.landedId, at: later + 2, sourceActor: run.githubActor });
  run.write.lag = true;
  await run.pass(30);
  assert.deepEqual(run.write.attempts, [run.targetId, run.targetId]);
});

for (const category of ["started", "completed"] as const) {
  void test(`a ${category} ticket whose status predates the merge settles without a warning`, async () => {
    const run = moveSetup(category === "started");
    await run.enable();
    run.merge();
    run.history[0] = { toStateId: run.landedId, at: Date.parse(MERGED_AT) - 1, sourceActor: null };
    if (category === "started") {
      run.members[0]!.prs.push(`${KEEL_SOURCE.repository}#51`);
      run.delayReply(NOW.getTime() - Date.parse(MERGED_AT) + MINUTE);
      const { signals, signal } = signalStore(() => NOW);
      signal(projectRef().externalId, [run.key.issue.externalId]);
      run.refresher.readSignals(signals);
      run.fireDue(1);
      await run.refresher.idle();
    } else await run.pass(0);
    assert.equal(run.store.ticketMoveState(run.key)?.kind, "pending");
    await run.pass(32);
    assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "left" });
    assert.deepEqual(run.write.attempts, []);
    const page = run.page().selection;
    assert.equal(page.kind === "project" && page.detail.failedReads?.some(({ read }) => read === "ticket-move"), undefined);
  });
}

void test("a refused move uses the new onMerge target on retry", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.write.error = true;
  await run.pass(0);
  run.write.error = false;
  run.statuses.push({ id: "release-queue", name: "Release queue", type: "completed" });
  run.workflow('{"version":1,"postMerge":{"onMerge":"Release queue"}}');
  await run.pass(15);
  assert.deepEqual(run.write.attempts, [run.targetId, "release-queue"]);
});

void test("a pending move is read again after its pull request is unlinked", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.history.length = 0;
  await run.pass(0);
  run.members[0]!.prs.length = 0;
  run.members[0]!.completedAt = NOW.toISOString();
  await run.pass(15);
  assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "left" });
  assert.equal(run.store.hasPendingTicketMoves(projectRef(), "merge", NOW.getTime() + 15 * MINUTE, run.driver.refreshIntervalMs), false);
});

void test("a merge before the first onMerge read creates no move", async () => {
  const run = moveSetup();
  run.merge();
  await run.pass(0);
  assert.ok(run.store.moveWorkflowSince(projectRef()));
  assert.equal(run.store.ticketMoveState(run.key), undefined);
  assert.deepEqual(run.write.attempts, []);
});

void test("a webhook reads the named merged pull request and moves its ticket", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.delayReply(NOW.getTime() - Date.parse(MERGED_AT) + MINUTE);
  const { signals, signal, waiting } = signalStore(() => NOW);
  signal(projectRef().externalId, [run.key.issue.externalId]);
  run.refresher.readSignals(signals);
  run.fireDue(1);
  await run.refresher.idle();
  assert.deepEqual(waiting(), []);
  assert.deepEqual(run.write.attempts, [run.targetId]);
});

for (const landed of [false, true]) {
  void test(`recovery after the sent checkpoint with the write ${landed ? "applied" : "missing"}`, async () => {
    const run = moveSetup();
    await run.enable();
    run.merge();
    assert.equal(run.sent(), true);
    if (landed) {
      run.write.current = run.targetId;
      run.history.push({ toStateId: run.targetId, at: Date.parse(MERGED_AT) + 1, sourceActor: null });
    }
    await run.pass(0);
    assert.deepEqual(run.write.attempts, landed ? [] : [run.targetId]);
    assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "target", targetId: run.targetId, sourceAt: Date.parse(MERGED_AT) + 1 });
  });
}

void test("missing GitHub history waits silently and then settles as unknown", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  run.history.length = 0;
  await run.pass(0);
  assert.equal(run.store.ticketMoveState(run.key)?.kind, "pending");
  assert.equal(run.store.hasPendingTicketMoves(projectRef(), "merge", NOW.getTime(), run.driver.refreshIntervalMs), true);
  const pending = run.page().selection;
  assert.equal(pending.kind === "project" && pending.detail.failedReads, undefined);
  await run.pass(30);
  assert.deepEqual(run.store.ticketMoveState(run.key), { kind: "settled", outcome: "cannot-tell" });
  assert.deepEqual(run.write.attempts, []);
  const settled = run.page().selection;
  assert.deepEqual(settled.kind === "project" && settled.detail.failedReads?.map(failedReadText), ["Merge status for CAI-900001: could not confirm GitHub set the status"]);
  run.members[0]!.category = "started";
  await run.pass(45);
  const reopened = run.page().selection;
  assert.equal(reopened.kind === "project" && reopened.detail.failedReads?.some(({ read }) => read === "ticket-move"), undefined);
});

void test("expired target omits sourceAt and a deploy trigger row is isolated from merge reads and mirror", async () => {
  const run = moveSetup();
  const expired = moveSetup();
  await run.enable();
  let reads = 0;
  const origRead = run.driver.readMoveTicket!;
  run.driver.readMoveTicket = (...args: Parameters<typeof origRead>) => {
    reads += 1;
    return origRead(...args);
  };
  assert.equal(run.store.saveTicketMove({ ...run.key, trigger: "deploy", projectId: projectRef().externalId, ticketKey: "CAI-900001",
    mergedAt: new Date(MERGED_AT).toISOString(), revision: "a".repeat(40), state: { kind: "pending", since: NOW.getTime(), failure: "deploy-err" } }), true);
  const before = run.page().selection;
  assert.deepEqual([run.store.hasPendingTicketMoves(projectRef(), "merge", NOW.getTime(), run.driver.refreshIntervalMs), before.kind === "project" ? before.detail.failedReads : "bad"], [false, undefined]);
  await run.pass(0);
  await expired.enable();
  expired.merge();
  expired.write.current = expired.targetId;
  expired.history[0] = { toStateId: expired.targetId, at: Date.parse(MERGED_AT) - 1, sourceActor: null };
  await expired.pass(0);
  await expired.pass(31);
  assert.deepEqual([reads, expired.store.ticketMoveState(expired.key)], [0, { kind: "settled", outcome: "target", targetId: expired.targetId }]);
});

const [REL_C1, REL_C2, REL_C3, REL_C4, REL_C5, REL_H1, REL_S1, REL_C9] = ["1", "2", "3", "4", "5", "a", "b", "9"]
  .map((hex) => hex.repeat(40)) as [string, string, string, string, string, string, string, string];
const releaseNode = (id: string, publishedAt: string | null, commitOid: string | null, flags: { isDraft?: boolean; isPrerelease?: boolean } = {}) =>
  ({ id, isDraft: flags.isDraft ?? false, isPrerelease: flags.isPrerelease ?? false, publishedAt, tagCommit: commitOid === null ? null : { oid: commitOid } });
const cmpKey = (base: string, head: string, page = 1) => `${base}...${head}@${page}`;
const cmpOk = (status: string, commits: string[], mergeBase: string, total = commits.length) =>
  () => Response.json({ status, total_commits: total, merge_base_commit: { sha: mergeBase }, commits: commits.map((sha) => ({ sha })) });
const RELEASE_WORKFLOW = '{"version":1,"postMerge":{"onMerge":"Queued for release","onDeploy":"Live","deploySource":{"kind":"release"}}}';

function releaseHarness() {
  const mock = { defaultOid: REL_C1, hasNextPage: false, fail: false, onRelease: undefined as (() => void) | undefined, releaseCalls: 0, nodes: [] as ReturnType<typeof releaseNode>[], compares: new Map<string, () => Response>() };
  const releaseFetch: typeof fetch = (url, init) => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (href.includes("/compare/")) {
      const parsed = new URL(href);
      const range = parsed.pathname.split("/compare/")[1]!;
      return Promise.resolve((mock.compares.get(`${range}@${Number(parsed.searchParams.get("page") ?? "1")}`) ?? mock.compares.get(range))?.() ?? new Response("not found", { status: 404 }));
    }
    assert.ok(typeof init?.body === "string" && init.body.includes("query RepositoryReleases"));
    mock.releaseCalls += 1;
    if (mock.onRelease !== undefined) {
      const hook = mock.onRelease;
      mock.onRelease = undefined;
      hook();
      return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }
    return Promise.resolve(mock.fail ? new Response("boom", { status: 500 }) : Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4999, resetAt: "2026-12-08T01:00:00Z" },
      repository: { nameWithOwner: KEEL_SOURCE.repository, databaseId: 1, defaultRevision: { oid: mock.defaultOid }, releases: { pageInfo: { hasNextPage: mock.hasNextPage }, nodes: mock.nodes } } } }));
  };
  const run = moveSetup(false, releaseFetch);
  const repo = KEEL_SOURCE.repository.toLowerCase();
  run.workflow(RELEASE_WORKFLOW);
  const hasProblem = (needle: string) => {
    const { selection } = run.page();
    return selection.kind === "project" && selection.detail.workflow?.problems.some(({ text }) => text.includes(needle)) === true;
  };
  const commitsOf = (id: string) => run.store.releaseCommits(repo, id).map(({ commitOid }) => commitOid);
  const putCompares = (entries: readonly (readonly [string, () => Response])[]) => {
    for (const [key, reply] of entries) mock.compares.set(key, reply);
  };
  return { mock, releaseFetch, run, repo, hasProblem, commitsOf, putCompares };
}

void test("release tracking covers seeding, drafts, ordering, branches, rollback, incomplete retry, resets, truncation, and failure isolation", async () => {
  const { mock, releaseFetch, run, repo, hasProblem, commitsOf, putCompares } = releaseHarness();
  const seeded = moveSetup(false, releaseFetch);
  seeded.workflow(RELEASE_WORKFLOW);
  assert.equal(run.store.releaseRepository(repo), undefined);
  mock.nodes = [releaseNode("rel-draft", null, REL_C1, { isDraft: true }), releaseNode("rel-pre", "2026-12-01T00:00:00Z", REL_C1, { isPrerelease: true })];
  await run.enable();
  assert.deepEqual([run.store.releaseRepository(repo)?.seeded, run.store.releaseRepository(repo)?.baseCommit, run.store.releaseRepository(repo)?.handledIds.size], [true, REL_C1, 0]);
  assert.equal(run.store.updateInputs(run.addProject("project-2"), 1, { keelSource: KEEL_SOURCE }).kind, "updated");
  mock.nodes.unshift(releaseNode("rel-1", "2026-12-02T00:00:00Z", REL_C1));
  const callsBefore = mock.releaseCalls;
  await run.pass(15);
  await seeded.pass(0);
  assert.deepEqual([mock.releaseCalls - callsBefore, run.store.releaseRepository(repo)?.baseCommit, run.store.releaseCommits(repo).length,
    seeded.store.releaseRepository(repo)?.baseCommit, [...seeded.store.releaseRepository(repo)!.handledIds], seeded.store.releaseCommits(repo)], [2, REL_C1, 0, REL_C1, ["rel-1"], []]);
  mock.defaultOid = REL_C4;
  mock.nodes = [releaseNode("rel-draft", "2026-12-04T00:00:00Z", REL_C4), releaseNode("rel-2b", "2026-12-03T00:00:00Z", REL_C3), releaseNode("rel-2a", "2026-12-03T00:00:00Z", REL_C2), releaseNode("rel-1", "2026-12-02T00:00:00Z", REL_C9)];
  putCompares([[cmpKey(REL_C1, REL_C2), cmpOk("ahead", [REL_C2], REL_C1)], [cmpKey(REL_C4, REL_C2), cmpOk("behind", [], REL_C2, 0)], [cmpKey(REL_C2, REL_C3), cmpOk("ahead", [REL_C3], REL_C2)], [cmpKey(REL_C4, REL_C3), cmpOk("behind", [], REL_C3, 0)], [cmpKey(REL_C3, REL_C4, 1), cmpOk("ahead", [REL_C4], REL_C3, 2)], [cmpKey(REL_C3, REL_C4, 2), cmpOk("ahead", [REL_S1], REL_C3, 2)]]);
  await run.pass(30);
  assert.deepEqual([commitsOf("rel-2a"), commitsOf("rel-2b"), commitsOf("rel-draft"), run.store.releaseRepository(repo)?.baseCommit], [[REL_C2], [REL_C3], [REL_C4, REL_S1], REL_C4]);
  mock.defaultOid = REL_C5;
  mock.nodes = [releaseNode("rel-same", "2026-12-08T00:00:00Z", REL_C5), releaseNode("rel-back", "2026-12-07T00:00:00Z", REL_C2), releaseNode("rel-side", "2026-12-06T00:00:00Z", REL_S1), releaseNode("rel-hotfix", "2026-12-05T00:00:00Z", REL_H1), releaseNode("rel-2a", "2026-12-03T00:00:00Z", null)];
  putCompares([[cmpKey(REL_C4, REL_H1), cmpOk("diverged", [REL_H1], REL_C4)], [cmpKey(REL_C5, REL_H1), cmpOk("diverged", [REL_H1], REL_C4)], [cmpKey(REL_C4, REL_S1), cmpOk("ahead", [REL_C5, REL_S1], REL_C4)], [cmpKey(REL_C5, REL_S1), cmpOk("diverged", [REL_S1], REL_C5)], [cmpKey(REL_C4, REL_C5), cmpOk("ahead", [REL_C5], REL_C4)], [cmpKey(REL_C5, REL_C2), cmpOk("behind", [], REL_C2, 0)]]);
  await run.pass(45);
  assert.deepEqual([commitsOf("rel-hotfix"), commitsOf("rel-side"), commitsOf("rel-back"), commitsOf("rel-same"), commitsOf("rel-2a"), run.store.releaseRepository(repo)?.baseCommit], [[REL_H1], [REL_C5, REL_S1], [], [], [REL_C2], REL_C5]);
  mock.defaultOid = REL_C9;
  mock.nodes = [releaseNode("rel-after", "2026-12-10T00:00:00Z", REL_C9), releaseNode("rel-inc", "2026-12-09T00:00:00Z", REL_C4)];
  putCompares([[cmpKey(REL_C5, REL_C4, 1), cmpOk("ahead", [REL_C4], REL_C5, 2)], [cmpKey(REL_C5, REL_C4, 2), cmpOk("ahead", [], REL_C5, 2)]]);
  await run.pass(60);
  assert.deepEqual([run.store.releaseRepository(repo)?.handledIds.has("rel-inc"), run.store.releaseRepository(repo)?.handledIds.has("rel-after"), hasProblem("incomplete")], [false, false, true]);
  putCompares([[cmpKey(REL_C5, REL_C4, 2), cmpOk("ahead", [REL_C3], REL_C5, 2)], [cmpKey(REL_C9, REL_C4), cmpOk("behind", [], REL_C4, 0)], [cmpKey(REL_C4, REL_C9), cmpOk("ahead", [REL_C9], REL_C4)]]);
  await run.pass(75);
  assert.deepEqual([commitsOf("rel-inc"), commitsOf("rel-after")], [[REL_C3, REL_C4], [REL_C9]]);
  mock.compares.clear();
  mock.defaultOid = REL_C1;
  mock.nodes = [releaseNode("rel-404", "2026-12-11T00:00:00Z", REL_C1)];
  await run.pass(90);
  assert.deepEqual([run.store.releaseRepository(repo)?.baseCommit, hasProblem("base commit unknown")], [REL_C1, true]);
  mock.defaultOid = REL_C2;
  mock.nodes = [releaseNode("rel-cap", "2026-12-12T00:00:00Z", REL_C2)];
  mock.compares.set(cmpKey(REL_C1, REL_C2, 1), cmpOk("ahead", [REL_C2], REL_C1, RELEASE_COMPARE_MAX_PAGES * 100 + 1));
  await run.pass(105);
  assert.deepEqual([run.store.releaseRepository(repo)?.baseCommit, commitsOf("rel-cap"), hasProblem("page cap")], [REL_C2, [], true]);
  mock.hasNextPage = true;
  mock.nodes = [releaseNode("rel-cut", "2026-12-13T00:00:00Z", REL_C2)];
  await run.pass(120);
  const truncated = hasProblem("exceeded 100");
  const webhookCalls = mock.releaseCalls;
  const { signals, signal } = signalStore(() => NOW);
  signal(projectRef().externalId, [run.key.issue.externalId]);
  run.refresher.readSignals(signals);
  run.fireDue(130);
  await run.refresher.idle();
  mock.fail = true;
  run.merge();
  await run.pass(200);
  assert.deepEqual([truncated, mock.releaseCalls, run.write.attempts, hasProblem("GitHub releases not read")], [true, webhookCalls + 1, [run.targetId], true]);
});

void test("initial release seed chooses the base furthest ahead on the default branch", async () => {
  const { mock, run, repo, commitsOf, putCompares } = releaseHarness();
  mock.defaultOid = REL_C3;
  mock.nodes = [releaseNode("v1.0.1", "2026-12-03T00:00:00Z", REL_H1), releaseNode("v2.0", "2026-12-02T00:00:00Z", REL_C2), releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  putCompares([
    [cmpKey(REL_C3, REL_H1), cmpOk("diverged", [REL_H1], REL_C1)], [cmpKey(REL_C3, REL_C2), cmpOk("behind", [], REL_C2, 0)],
    [cmpKey(REL_C3, REL_C1), cmpOk("behind", [], REL_C1, 0)], [cmpKey(REL_C1, REL_C2), cmpOk("ahead", [REL_C2], REL_C1)],
    [cmpKey(REL_C2, REL_C3), cmpOk("ahead", [REL_C3], REL_C2)], [cmpKey(REL_C1, REL_C3), cmpOk("ahead", [REL_C2, REL_C3], REL_C1)],
  ]);
  await run.enable();
  assert.equal(run.store.releaseRepository(repo)?.baseCommit, REL_C2);
  mock.nodes.unshift(releaseNode("v2.1", "2026-12-04T00:00:00Z", REL_C3));
  await run.pass(15);
  assert.deepEqual([commitsOf("v2.1"), run.store.releaseRepository(repo)?.baseCommit], [[REL_C3], REL_C3]);
});

void test("first release after an empty complete list records its commits from the default branch head", async () => {
  const { mock, run, repo, commitsOf, putCompares } = releaseHarness();
  mock.defaultOid = REL_C1;
  await run.enable();
  assert.equal(run.store.releaseRepository(repo)?.baseCommit, REL_C1);
  mock.defaultOid = REL_C2;
  mock.nodes = [releaseNode("v1.0", "2026-12-02T00:00:00Z", REL_C2)];
  putCompares([[cmpKey(REL_C1, REL_C2), cmpOk("ahead", [REL_C2], REL_C1)]]);
  await run.pass(15);
  assert.deepEqual([commitsOf("v1.0"), run.store.releaseRepository(repo)?.baseCommit], [[REL_C2], REL_C2]);
});

void test("truncated release list never seeds or advances base and keeps the note", async () => {
  const unseeded = releaseHarness();
  unseeded.mock.hasNextPage = true;
  unseeded.mock.nodes = [releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  await unseeded.run.enable();
  await unseeded.run.pass(15);
  assert.deepEqual([unseeded.run.store.releaseRepository(unseeded.repo)?.seeded, unseeded.hasProblem("exceeded 100")], [false, true]);
  const seeded = releaseHarness();
  seeded.mock.nodes = [releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  await seeded.run.enable();
  seeded.mock.hasNextPage = true;
  seeded.mock.defaultOid = REL_C2;
  seeded.mock.nodes = [releaseNode("v9.0", "2026-12-02T00:00:00Z", REL_C2)];
  await seeded.run.pass(15);
  await seeded.run.pass(30);
  assert.deepEqual([seeded.run.store.releaseRepository(seeded.repo)?.baseCommit, seeded.run.store.releaseRepository(seeded.repo)?.handledIds.has("v9.0"), seeded.hasProblem("exceeded 100")], [REL_C1, false, true]);
});

void test("release base moves to the new default branch when the old base is no longer on it", async () => {
  const { mock, run, repo, commitsOf, putCompares } = releaseHarness();
  mock.nodes = [releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  await run.enable();
  mock.defaultOid = REL_C4;
  mock.nodes = [releaseNode("v2.0", "2026-12-02T00:00:00Z", REL_C4), releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  putCompares([[cmpKey(REL_C1, REL_C4), cmpOk("diverged", [REL_C4], REL_C9)]]);
  await run.pass(15);
  assert.deepEqual([commitsOf("v2.0"), run.store.releaseRepository(repo)?.baseCommit], [[REL_C4], REL_C4]);
});

void test("an uncomparable tag is skipped with a note while transient compare errors retry", async () => {
  const { mock, run, repo, hasProblem, commitsOf, putCompares } = releaseHarness();
  mock.nodes = [releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  await run.enable();
  mock.defaultOid = REL_C2;
  mock.nodes = [releaseNode("v2.0", "2026-12-03T00:00:00Z", REL_C2), releaseNode("orphan", "2026-12-02T00:00:00Z", REL_H1), releaseNode("v1.0", "2026-12-01T00:00:00Z", REL_C1)];
  putCompares([[cmpKey(REL_C1, REL_C2), cmpOk("ahead", [REL_C2], REL_C1)]]);
  await run.pass(15);
  await run.pass(30);
  assert.deepEqual([run.store.releaseRepository(repo)?.handledIds.has("orphan"), commitsOf("orphan"), commitsOf("v2.0"), run.store.releaseRepository(repo)?.baseCommit, hasProblem("could not be compared")], [true, [], [REL_C2], REL_C2, true]);
  mock.defaultOid = REL_C3;
  mock.nodes.unshift(releaseNode("v3.0", "2026-12-04T00:00:00Z", REL_C3));
  putCompares([[cmpKey(REL_C2, REL_C3), () => new Response("err", { status: 500 })]]);
  await run.pass(45);
  assert.deepEqual([run.store.releaseRepository(repo)?.handledIds.has("v3.0"), hasProblem("incomplete"), hasProblem("could not be compared")], [false, true, true]);
  putCompares([[cmpKey(REL_C2, REL_C3), cmpOk("ahead", [REL_C3], REL_C2)]]);
  await run.pass(60);
  assert.deepEqual([commitsOf("v3.0"), hasProblem("incomplete"), hasProblem("could not be compared")], [[REL_C3], false, true]);
});

void test("release sync caps work per pass, allows early ticks, retries after abort, and clears start time without a repo", async () => {
  const { mock, run, repo, putCompares } = releaseHarness();
  await run.enable();
  mock.defaultOid = REL_C2;
  mock.nodes = [6, 5, 4, 3, 2, 1].map((num) => releaseNode(`v${num}`, `2026-12-0${num}T00:00:00Z`, REL_C2));
  putCompares([[cmpKey(REL_C1, REL_C2), cmpOk("ahead", [REL_C2], REL_C1)]]);
  mock.onRelease = () => run.refresher.cancelItem(run.itemId);
  await run.pass(8);
  assert.equal(run.store.releaseRepository(repo)?.handledIds.size, 0);
  await run.pass(9);
  assert.deepEqual([run.store.releaseRepository(repo)?.handledIds.size, run.store.releaseRepository(repo)?.handledIds.has("v6")], [5, false]);
  await run.pass(17);
  assert.equal(run.store.releaseRepository(repo)?.handledIds.has("v6"), true);
  assert.ok(run.store.deploySourceSince(projectRef()) !== null);
  assert.equal(run.store.updateInputs(run.itemId, run.store.item(run.itemId)!.version, { keelSource: null }).kind, "updated");
  await run.pass(32);
  assert.equal(run.store.deploySourceSince(projectRef()), null);
});

void test("stopping during a ticket write waits for the send to finish", async () => {
  const run = moveSetup();
  await run.enable();
  run.merge();
  const sending = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const order: string[] = [];
  Object.assign(run.driver, { writeMoveTicket: async (issue: string, target: string, signal: AbortSignal) => {
    sending.resolve();
    await finish.promise;
    const written = await run.writer.writeMoveTicket(issue, target, signal);
    order.push("write finished");
    return written;
  } });
  const pass = run.pass(0);
  await Promise.race([sending.promise, pass.then(() => assert.fail("pass ended without starting the write"))]);
  const stop = run.refresher.stop().then(() => order.push("stop finished"));
  finish.resolve();
  await stop;
  await pass;
  assert.deepEqual(order, ["write finished", "stop finished"]);
  assert.equal(run.store.ticketMoveState(run.key)?.kind, "accepted");
});
const cairnPr = (number: number) => `trig-point/cairn#${number}`;

/** A commit's rollup with one status in the given state. */
const rollupOf = (state: string) => ({ state, contexts: { totalCount: 1, nodes: [{ __typename: "StatusContext", context: "ci", state }] } });

function statusReply(rollup: string, draft = false, headOid = "a".repeat(40), state = "OPEN"): Response {
  return Response.json({ data: {
    rateLimit: { cost: 1, limit: 100, remaining: 50, resetAt: "2026-12-05T13:00:00Z" },
    pr0: { nameWithOwner: "trig-point/cairn", pullRequest: { number: 1, state, isDraft: draft, headRefOid: headOid,
      commits: { nodes: [{ commit: { oid: headOid, statusCheckRollup: rollupOf(rollup) } }] } } },
  } });
}

/** A review store that answers when the test says so, and records which pull requests each request named. */
function heldReviews() {
  const asked: number[][] = [];
  const tickets: string[][] = [];
  const waiting: ((reply: Awaited<ReturnType<HostReviewRead>>) => void)[] = [];
  const tokens = { asked: [] as number[][], answer: (() => new Promise(() => {})) as (numbers: number[]) => ReturnType<HostReviewRead> };
  const read: HostReviewRead = (operation) => {
    const wanted = operation.name === "host_reviews" ? operation.arguments : assert.fail(operation.name);
    if (wanted.tokens !== undefined) {
      const numbers = wanted.tokens.pullRequests.map(({ number }) => number);
      tokens.asked.push(numbers);
      return tokens.answer(numbers);
    }
    asked.push(wanted.pullRequests.map(({ number }) => number));
    tickets.push(wanted.tickets);
    return new Promise((resolve) => waiting.push(resolve));
  };
  // Every step after an answer is a microtask, so one turn of the event loop ends the read.
  const answer = async (reply: Awaited<ReturnType<HostReviewRead>>) => { waiting.shift()!(reply); await nextTick(); };
  const rounds = (...numbers: number[]) => ({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ tickets: (tickets.at(-1) ?? []).map((ticket) => ({ ticket, check: null })), pullRequests: numbers.map((number) => (
    { repository: "trig-point/cairn", number, round: { number: 1, result: "SHIP", commit: "a".repeat(40), at: NOW.toISOString(), worst: "critical", touches: ["security"] } })) }) }] } }) as const;
  return { asked, tickets, read, answer, rounds, tokens };
}

void test("the review store is asked every five minutes, one request at a time, while the board has an open pull request, also with no active project", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  await run.refresher.start();
  const fire = async (minutes: number) => { run.fireDue(minutes); await nextTick(); };
  await nextTick();
  await reviews.answer(reviews.rounds());
  await fire(5);
  await reviews.answer(reviews.rounds());
  assert.deepEqual(reviews.asked, [[], []], "read at start and on the timer, for the repository links, with nothing on the board");
  run.link("done", [cairnPr(1), cairnPr(2)]);
  run.states.set(cairnPr(2), "merged");
  await run.poll(6);
  assert.ok(!run.pending.some(({ delayMs }) => delayMs === 2 * MINUTE), "no active project, so the status timer is off");
  await fire(9);
  assert.deepEqual(reviews.asked, [[], []]);
  await fire(10);
  await fire(15);
  assert.deepEqual(reviews.asked, [[], [], [1]], "the second request waits for the first one's answer");
  await reviews.answer(reviews.rounds(1));
  await fire(19);
  await fire(20);
  assert.deepEqual(reviews.asked, [[], [], [1], [1]]);
  const before = run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  await run.refresher.stop();
  await reviews.answer(reviews.rounds(1, 2));
  assert.ok(!run.pending.some(({ delayMs }) => delayMs === 5 * MINUTE), "nothing is armed after the stop");
  assert.deepEqual(run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }), before, "the late answer is not stored");
});

void test("the review read uses the latest GitHub head and base and the board drops the old decision", async () => {
  const head = "a".repeat(40);
  let current = head;
  const identities: unknown[] = [];
  const readReviewHistory: HostReviewRead = (operation) => {
    if (operation.name !== "host_reviews") return assert.fail(operation.name);
    const { pullRequests } = operation.arguments;
    identities.push(pullRequests[0]?.noPanel);
    return Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({
      tickets: [], pullRequests: pullRequests.map(({ repository, number }) => ({
        repository, number, round: null, noPanel: { head, targetBranch: "main" },
      })),
    }) }] } });
  };
  const run = mergeSetup({ caps: { pointsSharePercent: 100 }, readReviewHistory, status: async () => {
    const reply = await statusReply("PENDING", false, current).json() as { data: { pr0: { pullRequest: object } } };
    Object.assign(reply.data.pr0.pullRequest, { baseRefName: "main" });
    return Response.json(reply);
  } });
  try {
    run.link("1", [cairnPr(1)], X, "started");
    await run.refresher.start();
    await run.poll(0);
    for (const minute of [2, 4, 5]) {
      run.fireDue(minute);
      await run.refresher.idle();
      await nextTick();
    }
    const review = () => {
      const { selection } = run.page();
      assert.equal(selection.kind, "project");
      if (selection.kind !== "project") return undefined;
      return selection.detail.members?.find(({ identifier }) => identifier === "CAI-1")?.pullRequests?.[0]?.reviewRound;
    };
    assert.deepEqual(identities.at(-1), { head, targetBranch: "main" });
    assert.equal(review(), "No review needed");
    current = "b".repeat(40);
    run.fireDue(8);
    await run.refresher.idle();
    const status = stored(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }));
    assert.equal(status.confirmed?.snapshot?.headOid, current);
    assert.equal(review(), "No review yet");
  } finally {
    await run.refresher.stop();
  }
});

void test("open tickets whose class was read as judgment start the review read on their own, and one with an unread class reads not read yet", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  for (const [id, category, label] of [["1", "unstarted", "judgment"], ["2", "started", "judgment"], ["3", "started", "standard"], ["4", "completed", "judgment"], ["5", "started", undefined]] as const) {
    run.link(id, [], X, category);
    if (label !== undefined) run.members.at(-1)!.classLabels = [label];
  }
  await run.refresher.start();
  run.fireDue(5);
  await nextTick();
  await reviews.answer(reviews.rounds());
  await run.refresher.stop();
  assert.deepEqual([reviews.asked, reviews.tickets], [[[]], [["CAI-1", "CAI-2"]]]);
  const row = run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  assert.deepEqual(["CAI-1", "CAI-5"].map((ticket) => ticketApproach(row, ticket, NOW.getTime()).state), ["none", "not-read"]);
});

void test("the review tokens of merged pull requests are read every hour, sooner for a new one or after a failure, and a failed batch keeps its last answer", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  let output = 1;
  const failing = new Set<number>();
  reviews.tokens.answer = (numbers) => Promise.resolve(numbers.some((number) => failing.has(number)) ? { outcome: "unavailable", reason: "data-host-unavailable" } as const
    : { outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ pullRequests: [], tickets: [], tokens: { unnamedRounds: [{ repository: "trig-point/cairn", rounds: 1 }],
      pullRequests: numbers.map((number) => ({ repository: "trig-point/cairn", number, rounds: 1, counted: 1, uncounted: 0, withoutPool: 0, newInput: 0, cachedInput: 0, output })) } }) }] } } as const);
  const merge = (id: string, first: number, many: number) => {
    const linked = Array.from({ length: many }, (_slot, index) => cairnPr(first + index));
    for (const pr of linked) run.states.set(pr, "merged");
    run.link(id, linked);
  };
  /** Fires what is due and gives the sizes of the token requests that it sent. */
  const fire = async (minutes: number) => {
    const before = reviews.tokens.asked.length;
    run.fireDue(minutes);
    for (let turn = 0; turn < 5; turn += 1) await nextTick();
    return reviews.tokens.asked.slice(before).map(({ length }) => length);
  };
  const tokens = () => stored(run.store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" })).confirmed!.snapshot!;
  const outputs = () => [1, 201].map((number) => tokens().pullRequests.find((entry) => entry.number === number)?.output);
  merge("many", 1, 200);
  await run.refresher.start();
  assert.deepEqual([await fire(5), await fire(10)], [[200], []], "no pull request is open, and an answer counts for an hour");
  merge("new", 201, 1);
  await run.poll(11);
  output = 2;
  assert.deepEqual([await fire(15), outputs(), tokens().unnamedRounds], [[200, 1], [2, 2], [{ repository: "trig-point/cairn", rounds: 1 }]], "a merged one without an answer");
  output = 3;
  failing.add(201);
  assert.deepEqual([await fire(70), await fire(75), outputs(), tokens().failure], [[], [200, 1], [3, 2], "data-host-unavailable"]);
  failing.clear();
  assert.deepEqual([await fire(80), outputs(), tokens().failure, await fire(85)], [[200, 1], [3, 3], undefined, []], "read again at the next tick");
  await run.refresher.stop();
});

void test("the read of the open pull requests goes on while the read of the review tokens fails or gets no answer", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  run.link("done", [cairnPr(1), cairnPr(2)]);
  run.states.set(cairnPr(2), "merged");
  await run.refresher.start();
  const fire = async (minutes: number) => { run.fireDue(minutes); await nextTick(); await nextTick(); await reviews.answer(reviews.rounds(1)); };
  reviews.tokens.answer = () => Promise.resolve({ outcome: "unavailable", reason: "data-host-unavailable" });
  await fire(5);
  reviews.tokens.answer = () => new Promise(() => {});
  await fire(10);
  await fire(15);
  assert.deepEqual([reviews.asked, reviews.tokens.asked], [[[1], [1], [1]], [[2], [2]]]);
  const rounds = stored(run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" }));
  assert.deepEqual([rounds.latest.outcome, rounds.latest.readAt], ["read", new Date(NOW.getTime() + 15 * MINUTE).toISOString()]);
  assert.equal(stored(run.store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" })).latest.failure, "data-host-unavailable");
  await run.refresher.stop();
});

void test("the build sessions of a merged pull request are asked on their own timer, also under the ticket's old key, and the other reads go on while a machine gives no answer", async (context) => {
  const sessions = new SessionTicketStore({ path: storePath() });
  context.after(() => sessions.close());
  const lane = (key: string, minute: number) => sessions.record({ roster: [{ nodeId: "box", message: { agentId: "pane", sessionId: "s1", agentKind: "claude", ticket: { status: "known", key } } } as unknown as FleetReading["roster"][number]],
    stamping: new Set(["box"]), notReporting: new Map() }, Date.parse(MERGED_AT) + minute * MINUTE);
  for (const [key, minute] of [["OLD-1", -30], ["OLD-1", -20], ["CAI-1", -19], ["CAI-1", 5]] as const) lane(key, minute);
  const asked: number[] = [];
  let answer: AskSessionTokens = () => Promise.resolve("off");
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read, buildTokens: { sessions, ask: (nodeId, queries) => { asked.push(...queries.map(({ spans }) => spans.length)); return answer(nodeId, queries); } } });
  assert.equal(run.store.saveOutsideTickets("linear-work", new Map([["OLD-1", { failure: null, answer: { readAt: NOW.toISOString(), ticket: { issueId: "1", key: "CAI-1", url: "https://localhost/issue/1", statusName: "Done", category: "completed" } } }]])).kind, "saved");
  run.link("1", [cairnPr(2)]);
  run.link("2", [cairnPr(1)]);
  run.states.set(cairnPr(2), "merged");
  await run.refresher.start();
  const fire = async (minutes: number) => { run.fireDue(minutes); for (let turn = 0; turn < 5; turn += 1) await nextTick(); };
  const row = () => stored(run.store.readObservation(BUILD_TOKENS_SUBJECT, { role: "build-tokens" }));
  const session = () => { const [found] = row().confirmed!.snapshot!.pullRequests[0]!.sessions; return [found?.counts?.output, found?.gap]; };
  await fire(5);
  assert.deepEqual([asked, session()], [[2], [undefined, "machine-off"]]);
  answer = () => Promise.resolve([{ state: "counted", newInput: 1, cachedInput: 2, output: 3, lastWrittenAt: MERGED_AT, partial: true }]);
  await fire(10);
  assert.deepEqual([asked, session()], [[2, 2], [3, "partial"]], "the machine is back");
  const { sequence } = row().latest;
  await fire(15);
  assert.deepEqual([asked.length, row().latest.sequence], [2, sequence], "nothing is due and nothing changed, so nothing is written");
  answer = () => new Promise(() => {});
  await fire(75);
  const before = reviews.tokens.asked.length + reviews.asked.length;
  await reviews.answer(reviews.rounds(1));
  await fire(80);
  assert.deepEqual([asked.length, session(), reviews.tokens.asked.length + reviews.asked.length > before], [3, [3, "partial"], true]);
  await run.refresher.stop();
});

void test("a stop while the pull requests to ask for are listed sends no request and stores nothing", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  run.link("done", [cairnPr(1)]);
  const started = run.refresher.start();
  await run.refresher.stop();
  await started;
  await nextTick();
  assert.deepEqual([reviews.asked, run.store.readObservation(REVIEWS_SUBJECT, { role: "reviews" })], [[], { outcome: "unread" }]);
});

void test("an open pull request stays in the review read while its ticket is ready, started and finished, and an old finished ticket's unread one is left out", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, status: statusGithub().status, linkedKeel: KEEL_SOURCE, readReviewHistory: reviews.read });
  run.failing.add("trig-point");
  run.link("1", [cairnPr(1)], X, "unstarted");
  run.link("2", [cairnPr(2)]);
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }]);
  await run.refresher.start();
  run.fireDue(2);
  await run.refresher.idle();
  for (const [minute, category] of [[5, "started"], [10, "completed"], [15, "completed"]] as const) {
    run.fireDue(minute);
    await nextTick();
    await run.refresher.idle();
    await reviews.answer(reviews.rounds(1));
    run.members[0]!.category = category;
    await run.poll(minute + 1);
  }
  assert.deepEqual(reviews.asked, [[1], [1], [1]]);
  await run.refresher.stop();
});

void test("an open pull request of an archived repository leaves the review read", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  await run.refresher.start();
  await nextTick();
  await reviews.answer(reviews.rounds());
  // A status read from while it was open, and before the archiving.
  const stored = run.store.beginRefresh({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }, NOW.toISOString());
  assert.ok(stored.kind === "begun");
  run.store.commitRefresh(stored.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null,
    snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "open", draft: false, checks: "passed", headOid: "a".repeat(40) } });
  run.states.set(cairnPr(1), "archived");
  run.link("done", [cairnPr(1), cairnPr(2)]);
  await run.poll(6);
  run.fireDue(10);
  await nextTick();
  assert.deepEqual(reviews.asked, [[], [2]]);
  await run.refresher.stop();
  await reviews.answer(reviews.rounds(2));
});

void test("the review read also asks for the tickets of recorded steps and their closed pull requests, only with a board setting, and the limit of 1,000 cuts those first", async () => {
  const reviews = heldReviews();
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  const github = (number: number) => ({ connectionId: "github-work", externalId: cairnPr(number) });
  const commit = (subject: ExternalRef, scope: Parameters<TrackedWorkStore["beginRefresh"]>[1], snapshot: object) => {
    const begun = run.store.beginRefresh(subject, scope, NOW.toISOString());
    assert.ok(begun.kind === "begun");
    assert.equal(run.store.commitRefresh(begun.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null, snapshot } as never).kind, "accepted");
  };
  const links = (id: string, ...numbers: number[]) => commit({ connectionId: "linear-work", externalId: id }, { role: "open-links" }, { links: numbers.map((number) => ({ prRef: github(number) })) });
  const judgment = (id: string) => { run.link(id, [], X, "started"); run.members.at(-1)!.classLabels = ["judgment"]; };
  judgment("1");
  links("1", 1);
  for (const number of [2001, 2002]) {
    run.link(`step-${number}`, [], X, "canceled");
    links(`step-${number}`, number);
    commit(github(number), { role: "pr-status" }, { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "closed", draft: false, checks: "passed", headOid: "a".repeat(40) });
  }
  assert.deepEqual(run.store.saveBoardPass({ atMs: NOW.getTime(), recorded: null, rulesVersion: 1, setting: 1, ended: [], cleared: [], answers: [2001, 2002].map((number) => ({
    subject: { kind: "ticket", ref: { connectionId: "linear-work", externalId: `step-${number}` } }, ticketKey: `STEP-${number}`, projects: [projectRef()], firstSeenMs: NOW.getTime(),
    answer: { kind: "step", step: "clean-up", target: {}, notJudged: [], oldestReadMs: null } })) }), { kind: "saved" });
  await run.refresher.start();
  const ask = async (minute: number) => {
    run.fireDue(minute);
    await nextTick();
    await reviews.answer(reviews.rounds());
    return [reviews.tickets.at(-1)!, reviews.asked.at(-1)!] as const;
  };
  assert.deepEqual(await ask(5), [["CAI-1"], [1]]);
  assert.equal(run.store.changeBoardSetting({ projects: [run.itemId] }, { kind: "host-command" }).kind, "saved");
  assert.deepEqual(await ask(10), [["CAI-1", "STEP-2001", "STEP-2002"], [1, 2001, 2002]]);
  for (let index = 2; index < 1_000; index += 1) judgment(String(index));
  links("1", ...Array.from({ length: 999 }, (_, index) => index + 1));
  await run.poll(11);
  const [tickets, pullRequests] = await ask(15);
  assert.deepEqual([tickets.length, tickets.at(-2), tickets.at(-1)], [1_000, "CAI-999", "STEP-2001"]);
  assert.deepEqual([pullRequests.length, pullRequests.at(-2), pullRequests.at(-1)], [1_000, 999, 2001]);
  await run.refresher.stop();
});

void test("a failed review read keeps the last good answer with its time, and both are there after the store is opened again", async () => {
  const reviews = heldReviews();
  const path = storePath();
  const run = mergeSetup({ path, intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  run.link("done", [cairnPr(1)]);
  await run.refresher.start();
  run.fireDue(5);
  await nextTick();
  await reviews.answer(reviews.rounds(1));
  run.fireDue(10);
  await nextTick();
  await reviews.answer({ outcome: "unavailable", reason: "data-host-unavailable" });
  await run.refresher.stop();
  const row = stored(openStore(path).readObservation(REVIEWS_SUBJECT, { role: "reviews" }));
  assert.deepEqual([row.latest.outcome, row.latest.failure, row.lastGood?.readAt], ["failed", "data-host-unavailable", new Date(NOW.getTime() + 5 * MINUTE).toISOString()]);
  assert.deepEqual(row.lastGood?.snapshot.pullRequests.map(({ number, round }) => [number, round?.result]), [[1, "SHIP"]]);
});

void test("a stored review round keeps its worst open finding and what the findings touch, and a row from before they were read says not recorded for both", async () => {
  const reviews = heldReviews();
  const path = storePath();
  const run = mergeSetup({ path, intervalMs: 600 * MINUTE, readReviewHistory: reviews.read });
  run.link("done", [cairnPr(1)]);
  await run.refresher.start();
  run.fireDue(5);
  await nextTick();
  await reviews.answer(reviews.rounds(1));
  await run.refresher.stop();
  const reopened = () => {
    const { confirmed, lastGood } = stored(openStore(path).readObservation(REVIEWS_SUBJECT, { role: "reviews" }));
    return [confirmed?.snapshot, lastGood?.snapshot].map((snapshot) => snapshot?.pullRequests.map(({ round }) => [round?.result, round?.worst, round?.touches]));
  };
  assert.deepEqual(reopened(), Array(2).fill([["SHIP", "critical", ["security"]]]));
  const database = new DatabaseSync(path);
  openedHolders.push(database);
  const [worst, touches] = ["$.pullRequests[0].round.worst", "$.pullRequests[0].round.touches"];
  const changed = database.prepare(`UPDATE observations SET confirmed_snapshot = json_remove(confirmed_snapshot, ?, ?),
    good_snapshot = json_remove(good_snapshot, ?, ?) WHERE role = 'reviews'`).run(worst, touches, worst, touches);
  assert.equal(Number(changed.changes), 1);
  assert.deepEqual(reopened(), Array(2).fill([["SHIP", "not-recorded", ["not-recorded"]]]));
});

void test("discovery and status due at minute ten both run without an idle turn", async () => {
  let rollup = "PENDING";
  const run = mergeSetup({ caps: { pointsSharePercent: 100 }, status: () => Promise.resolve(statusReply(rollup)) });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.quota.coolDown(9 * 60);
  for (const minute of [2, 4, 5, 6, 8]) {
    run.fireDue(minute);
    await run.refresher.idle();
  }
  rollup = "SUCCESS";
  run.fireDue(10);
  await run.refresher.idle();
  const row = stored(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }));
  assert.deepEqual([run.linksAsked.length, row.confirmed?.snapshot?.checks], [2, "passed"]);
  await run.refresher.stop();
});

void test("a known check change still runs on its next tick when membership is busy", async () => {
  let rollup = "PENDING";
  const run = mergeSetup({ status: () => Promise.resolve(statusReply(rollup)) });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  await run.refresher.idle();
  run.fireDue(2);
  await run.refresher.idle();
  const membership = Promise.withResolvers<void>();
  run.membership.wait = membership.promise;
  const pass = run.poll(4);
  rollup = "SUCCESS";
  run.fireDue(4);
  membership.resolve();
  await pass;
  await run.refresher.idle();
  const row = stored(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }));
  assert.equal(row.confirmed?.snapshot?.checks, "passed");
  await run.refresher.stop();
});

void test("the timer does not repeat a membership pass's immediate link read", async () => {
  const run = mergeSetup({ status: () => Promise.resolve(statusReply("PENDING")) });
  run.link("older", [], X, "started");
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  run.fireDue(4);
  await run.refresher.idle();
  run.link("new", [], X, "started");
  await run.poll(4.9);
  run.fireDue(5);
  await run.refresher.idle();
  run.linkFailure.reason = "unreachable";
  run.fireDue(6);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked.flat(), ["older", "new", "older"]);
  assert.ok(run.diagnostics.includes("Tracked work: open links of older: unreachable."));
  await run.refresher.stop();
});

void test("a successful membership follow-up immediately discovers the started member's links", async () => {
  const run = mergeSetup({ intervalMs: 16 * MINUTE, status: () => Promise.resolve(statusReply("PENDING")) });
  run.membership.fail = true;
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.membership.fail = false;
  run.fireDue(2);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked, [["active"]]);
  await run.refresher.stop();
});

void test("closed PR failures back off across one-minute membership passes", async () => {
  let sends = 0;
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 }, status: () => Promise.resolve(++sends === 1
    ? statusReply("NONE", false, undefined, "CLOSED") : new Response(null, { status: 503 })) });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  for (const minute of [3, 4, 5, 6]) await run.poll(minute);
  assert.equal(sends, 2, "the three intervening membership passes must wait out retry backoff");
  await run.poll(7);
  assert.equal(sends, 3);
  await run.refresher.stop();
});

void test("a pass reads an open pull request again once its ticket left the started and ready ones, until it is merged", async () => {
  let state = "OPEN";
  let sends = 0;
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 }, status: () => { sends++; return Promise.resolve(statusReply("SUCCESS", false, undefined, state)); } });
  const seen = () => stored(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" })).confirmed?.snapshot?.state;
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  run.members[0]!.category = "canceled";
  await run.poll(3);
  assert.deepEqual([sends, seen()], [1, "open"], "a fresh read is not repeated");
  state = "MERGED";
  await run.poll(13);
  assert.deepEqual([sends, seen()], [2, "merged"]);
  await run.poll(30);
  assert.equal(sends, 2, "a merged one is final");
  await run.refresher.stop();
});

void test("a pass reads a pull request that was never read when its ticket left the started and ready ones, once", async () => {
  let sends = 0;
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 }, status: () => { sends++; return Promise.resolve(statusReply("SUCCESS", false, undefined, "MERGED")); } });
  const row = () => run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  assert.deepEqual([sends, row()], [0, { outcome: "unread" }], "the links are known and no tick has come");
  run.members[0]!.category = "canceled";
  await run.poll(1);
  assert.deepEqual([sends, stored(row()).confirmed?.snapshot?.state], [1, "merged"]);
  await run.poll(30);
  assert.equal(sends, 1);
  await run.refresher.stop();
});

void test("started links and checks follow separate clocks and yield to completion", async () => {
  const replyDelays = [300, 100];
  const run = mergeSetup({ status: (): Promise<Response> => {
    run.delayReply(replyDelays.shift() ?? 0);
    return Promise.resolve(statusReply("FAILURE"));
  } });
  const prRef = { connectionId: "github-work", externalId: cairnPr(1) };
  const status = () => run.store.readObservation(prRef, { role: "pr-status" });
  const checks = () => stored(status()).confirmed?.snapshot?.checks;
  run.link("active", [], X, "started");
  run.link("cancelled", [cairnPr(2)], X, "canceled");
  await run.poll(0);
  assert.deepEqual(run.linksAsked, [["active"]]);
  assert.deepEqual(status(), { outcome: "unread" });
  run.fireDue(2);
  await run.refresher.idle();
  await run.poll(3);
  assert.deepEqual(run.linksAsked, [["active"]], "membership passes do not repeat discovery");
  run.fireDue(4);
  await run.refresher.idle();
  run.members[0]!.prs = [cairnPr(1)];
  run.fireDue(6 + 100 / MINUTE);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked, [["active"], ["active"]]);
  assert.equal(checks(), "pending");
  run.fireDue(8);
  await run.refresher.idle();
  assert.equal(stored(status()).latest.readAt, new Date(NOW.getTime() + 8 * MINUTE + 100).toISOString(), "the next status tick sends despite prior start-time skew");
  assert.equal(checks(), "failed", "the second ready failure, one tick later");
  run.quota.coolDown(600);
  run.fireDue(10);
  await run.refresher.idle();
  assert.equal(stored(status()).latest.readAt, new Date(NOW.getTime() + 8 * MINUTE + 100).toISOString(), "the sub-cap refuses a third send with no attempt");
  run.fireDue(12);
  await run.refresher.idle();
  assert.equal(run.linksAsked.length, 2);
  run.members[0]!.category = "completed";
  run.states.set(cairnPr(1), "merged");
  await run.poll(13);
  assert.equal(run.state().state, "done");
  assert.ok(!run.pending.some(({ delayMs }) => delayMs === 2 * MINUTE));
  await run.refresher.stop();
});

void test("a queued or running status tick cannot overlap, and a hold, a removal and a stop that leave no active project abort it", async () => {
  for (const action of ["hold", "remove", "stop"]) {
    const sent = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    let requests = 0;
    const run = mergeSetup({ status: (_url, init) => {
      requests++;
      sent.resolve();
      return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
        aborted.resolve();
        reject(new Error("Status read aborted"));
      }, { once: true }));
    } });
    run.link("active", [cairnPr(1)], X, "started");
    await run.poll(0);
    run.tick(2, 2);
    await sent.promise;
    run.tick(4, 2);
    if (action === "hold") await run.refresher.hold("linear-work");
    else if (action === "remove") removeLikeTheRoute(run.store, run.refresher, run.itemId);
    else await run.refresher.stop();
    await aborted.promise;
    await run.refresher.idle();
    assert.equal(requests, 1);
    assert.deepEqual(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }), { outcome: "unread" });
    await run.refresher.stop();
    assert.equal(run.pending.length, 0);
  }
});

void test("removing an idle started item clears its status timer immediately", async () => {
  const run = mergeSetup({ status: () => Promise.resolve(statusReply("PENDING")) });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  assert.ok(run.pending.some(({ delayMs }) => delayMs === 2 * MINUTE));
  removeLikeTheRoute(run.store, run.refresher, run.itemId);
  assert.ok(!run.pending.some(({ delayMs }) => delayMs === 2 * MINUTE), "the removed item has no status timer");
  await run.refresher.stop();
});

void test("a delayed status callback leaves the next tick on schedule", async () => {
  let sends = 0;
  const run = mergeSetup({ status: () => { sends++; return Promise.resolve(statusReply("PENDING")); } });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.tick(2 + 5_000 / MINUTE, 2);
  await run.refresher.idle();
  assert.ok(run.pending.some(({ delayMs }) => delayMs === 115_000), "the next callback stays on the original two-minute schedule");
  assert.equal(sends, 1, "the callback five seconds late reads status");
  run.fireDue(4 + 45_000 / MINUTE);
  await run.refresher.idle();
  assert.equal(sends, 2, "the callback 45 seconds late also reads status");
  assert.ok(run.pending.some(({ delayMs }) => delayMs === 75_000));
  await run.refresher.stop();
});

void test("a second ready failure one tick later confirms it, however late the first reply came", async () => {
  for (const delaySeconds of [0, 110, 120]) {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();
    let sends = 0;
    const run = mergeSetup({ caps: { pointsSharePercent: 100 }, status: () => {
      if (++sends === 1) { sent.resolve(); return reply.promise; }
      return Promise.resolve(statusReply("FAILURE"));
    } });
    const prRef = { connectionId: "github-work", externalId: cairnPr(1) };
    const checks = () => stored(run.store.readObservation(prRef, { role: "pr-status" })).confirmed?.snapshot?.checks;
    run.link("active", [cairnPr(1)], X, "started");
    await run.poll(0);
    run.fireDue(2);
    await sent.promise;
    if (delaySeconds === 120) run.fireDue(4);
    else run.delayReply(delaySeconds * 1_000);
    reply.resolve(statusReply("FAILURE"));
    await run.refresher.idle();
    if (delaySeconds < 120) {
      assert.deepEqual([sends, checks()], [1, "pending"]);
      run.fireDue(4);
      await run.refresher.idle();
    }
    assert.deepEqual([sends, checks()], [2, "failed"], `first reply delayed ${delaySeconds} seconds`);
    await run.refresher.stop();
  }
});

void test("a pull request two projects link is read once a tick, and a draft between two ready failures starts the wait again", async () => {
  const drafts = [false, true, false, false];
  const run = mergeSetup({ caps: { pointsSharePercent: 100 }, status: () => Promise.resolve(statusReply("FAILURE", drafts.shift())) });
  run.addProject("project-2");
  run.link("first", [cairnPr(1)], X, "started");
  run.link("second", [cairnPr(1)], X, "started", "project-2");
  await run.poll(0);
  const checksAt = async (minute: number) => {
    run.fireDue(minute);
    await run.refresher.idle();
    return stored(run.store.readObservation({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" })).confirmed?.snapshot?.checks;
  };
  assert.deepEqual([await checksAt(2), drafts.length], ["pending", 3], "one read serves both projects");
  assert.deepEqual([await checksAt(4), drafts.length], ["pending", 2], "the draft");
  assert.deepEqual([await checksAt(6), drafts.length], ["pending", 1], "the first ready failure after the draft");
  assert.deepEqual([await checksAt(8), drafts.length], ["failed", 0]);
  await run.refresher.stop();
});

const statusRow = (run: ReturnType<typeof mergeSetup>, externalId: string) => run.store.readObservation({ connectionId: "github-work", externalId }, { role: "pr-status" });

/** GitHub answering every pull request a status call asks for, one point a call; `answer` replaces a reply, or one pull request's state. */
function statusGithub(answer: (asked: readonly string[], sends: number) => Response | Promise<Response> | ReadonlyMap<string, "CLOSED" | "unreadable"> = () => new Map()) {
  const sent: string[][] = [];
  const status: typeof fetch = async (_url, init) => {
    const { variables } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { variables: Record<string, unknown> };
    const aliases = Object.keys(variables).filter((key) => key.startsWith("name")).map((key) => key.slice(4));
    const asked = aliases.map((alias) => `${String(variables.owner)}/${String(variables[`name${alias}`])}#${String(variables[`number${alias}`])}`);
    sent.push(asked.toSorted());
    const answered = await answer(asked, sent.length);
    if (answered instanceof Response) return answered;
    const entries = asked.map((externalId, index) => [`pr${aliases[index]}`, answered.get(externalId) === "unreadable" ? null : { nameWithOwner: externalId.split("#")[0],
      pullRequest: { number: Number(externalId.split("#")[1]), state: answered.get(externalId) ?? "OPEN", isDraft: false, headRefOid: "a".repeat(40),
        commits: { nodes: [{ commit: { oid: "a".repeat(40), statusCheckRollup: rollupOf("SUCCESS") } }] } } }] as const);
    return Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-05T13:00:00Z" }, ...Object.fromEntries(entries) } });
  };
  return { sent, status };
}

const planOf = (run: ReturnType<typeof mergeSetup>, rows: Parameters<typeof tasksFile>[0]) => { run.keel.reply = () => Response.json(keelReply(blob(tasksFile(rows)))); };

/** Takes a sweep's requests from the shared Linear hour, each at 2,000 points, and fails once the hour refuses one. */
function spendLinear(quota: LinearQuota, requests: number): void {
  for (let request = 0; request < requests; request += 1) {
    const admitted = quota.admit("poll");
    assert.ok("spend" in admitted, JSON.stringify(admitted));
    quota.settle(admitted.spend, 2_000);
  }
}

/** Ready tickets are asked every half hour, so the sweeps between pay for the started ones alone. */
const sweepRequests = (minute: number, all: number, started: number): number => minute % 30 === 0 ? all : started;

void test("thirteen projects of one owner keep their check status for an hour on at most sixty points, however their Linear answers arrive", async () => {
  const github = statusGithub();
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status, linkedKeel: KEEL_SOURCE });
  const items = [run.itemId, ...Array.from({ length: 12 }, (_, index) => run.addProject(`project-${index + 2}`))];
  for (const index of items.keys()) run.link(`t${index}`, [cairnPr(index + 1)], X, "started", `project-${index + 1}`);
  // The ready tickets of the thirteen largest plans on Dec 23, each plan's first one with an open pull request.
  const ready = [55, 24, 11, 9, 9, 8, 6, 5, 4, 2, 1, 1, 1].map((count, plan) => Array.from({ length: count }, (_, index) => String(1_000 * (plan + 1) + index)));
  for (const [plan, ids] of ready.entries()) for (const id of ids) run.link(id, id === ids[0] ? [cairnPr(Number(id))] : [], X, "unstarted", `project-${plan + 1}`);
  planOf(run, ready.flat().map((id, index) => ({ task: `1.${index + 1}`, ticket: `CAI-${id}` })));
  await run.poll(0);
  const requests = run.linksAsked.length;
  assert.equal(requests, 15, "one request per twenty-five tickets of a project, the started one included");
  // Three ready tickets stay for the hour, since every read is a disk write; each sweep still pays for all of them.
  const kept = ready.slice(0, 3).map((ids) => ids[0]!);
  for (const member of run.members) if (member.category === "unstarted" && !kept.includes(member.id)) member.category = "canceled";
  await run.poll(1);
  const arrivals: (() => void)[] = [];
  run.linkWait.current = () => new Promise((resolve) => arrivals.push(resolve));
  for (let minute = 2; minute < 60; minute += 2) {
    // Every link sweep finds one new pull request, in another project each time.
    if (minute % 6 === 0) run.members[minute / 6]!.prs.push(cairnPr(100 + minute));
    if (minute % 6 === 0) spendLinear(run.quota, sweepRequests(minute, requests, items.length));
    run.fireDue(minute);
    if (minute % 6 === 0) await until(() => arrivals.length === items.length);
    for (const arrive of arrivals.splice(0)) {
      run.delayReply(1_000);
      arrive();
      await drain();
    }
    await run.refresher.idle();
    const checks = items.flatMap((item) => {
      const { selection } = run.page(item);
      return selection.kind === "project" ? (selection.detail.members ?? []).flatMap((member) => (member.pullRequests ?? []).map((pull) => pull.checks)) : [];
    });
    assert.deepEqual([checks.length, new Set(checks)], [13 + Math.floor(minute / 6), new Set(["passed"])], `minute ${minute}`);
    assert.ok(kept.every((id) => Date.parse(stored(statusRow(run, cairnPr(Number(id)))).latest.readAt) >= NOW.getTime() + minute * MINUTE), `ready tickets at minute ${minute}`);
  }
  assert.ok(github.sent.length <= 60, `${github.sent.length} points`);
  await run.refresher.stop();
});

void test("a project with only ready tickets has its links read every half hour, a waiting ticket is not read, and a ticket that stops being ready stops", async () => {
  const github = statusGithub();
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status, linkedKeel: KEEL_SOURCE });
  run.link("1", [cairnPr(1)], X, "unstarted");
  run.link("2", [cairnPr(2)], X, "unstarted");
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }]);
  await run.poll(0);
  const linkReads = [];
  for (const minute of [2, 6, 28, 30]) {
    run.fireDue(minute);
    await run.refresher.idle();
    linkReads.push(run.linksAsked.length);
  }
  assert.deepEqual([linkReads, new Set(run.linksAsked.flat()), new Set(github.sent.flat())], [[1, 1, 1, 2], new Set(["1"]), new Set([cairnPr(1)])]);
  const checksSent = github.sent.length;
  const { selection } = run.page();
  assert.deepEqual(selection.kind === "project" && selection.detail.members?.map(({ pullRequests }) => pullRequests), [undefined, undefined], "the page does not show them yet");
  planOf(run, [{ task: "1.1", ticket: "CAI-1", waitsFor: "The vendor answers." }, { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] }]);
  await run.poll(31);
  assert.ok(!run.pending.some(({ delayMs }) => delayMs <= 2 * MINUTE), "no status timer is left");
  assert.deepEqual([run.linksAsked.length, github.sent.length], [2, checksSent]);
  await run.refresher.stop();
});

void test("a ready ticket that starts keeps its link and status reads on the same ticks, with none missed or repeated", async () => {
  const github = statusGithub();
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status, linkedKeel: KEEL_SOURCE });
  run.link("1", [cairnPr(1)], X, "unstarted");
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }]);
  await run.poll(0);
  const reads = [];
  for (const minute of [2, 4, 6, 8, 10, 12]) {
    run.fireDue(minute);
    await run.refresher.idle();
    reads.push([run.linksAsked.length, github.sent.length]);
    if (minute !== 4) continue;
    run.members[0]!.category = "started";
    await run.poll(5);
  }
  assert.deepEqual(reads, [[1, 1], [1, 2], [2, 3], [2, 4], [2, 5], [3, 6]]);
  await run.refresher.stop();
});

void test("a pull request that a link sweep finds on a ready ticket ends its wait before the project is polled again", async () => {
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: statusGithub().status, linkedKeel: KEEL_SOURCE, fleet: () => ({ roster: [], stamping: new Set(["host"]), notReporting: new Map() }) });
  run.link("1", [], X, "unstarted");
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }]);
  await run.poll(0);
  const issueRef = { connectionId: "linear-work", externalId: "1" };
  assert.deepEqual(run.store.readyWaits(run.itemId), [{ issueRef, since: NOW.toISOString(), cover: null, planKey: "CAI-1" }]);
  run.members[0]!.prs.push(cairnPr(1));
  run.fireDue(30);
  await run.refresher.idle();
  assert.deepEqual(run.store.readyWaits(run.itemId), [{ issueRef, since: null, cover: { kind: "pull-request", id: cairnPr(1) }, planKey: "CAI-1" }]);
  await run.refresher.stop();
});

void test("a ready ticket's reads tell no pull request apart from unread, refused, failed and old", async () => {
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: statusGithub().status, linkedKeel: KEEL_SOURCE });
  const at = (minute: number) => new Date(NOW.getTime() + minute * MINUTE).toISOString();
  const answer = () => ticketPrReads(run.store, { connectionId: "linear-work", externalId: "1" });
  run.link("1", [], X, "unstarted");
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }]);
  assert.deepEqual(answer(), { latest: "unread", confirmed: null });
  run.quota.coolDown(60);
  await run.poll(0);
  assert.deepEqual([answer(), run.linksAsked], [{ latest: "refused", confirmed: null }, []]);
  await run.poll(1.5);
  assert.deepEqual([answer(), run.linksAsked], [{ latest: "read", confirmed: { readAt: at(1.5), pullRequests: [] } }, [["1"]]], "a refusal does not delay the next read");
  run.fireDue(2);
  await run.refresher.idle();
  // The second limit in a row doubles the wait.
  run.quota.coolDown(16 * 60);
  run.fireDue(32);
  await run.refresher.idle();
  assert.deepEqual(answer(), { latest: "refused", confirmed: { readAt: at(1.5), pullRequests: [] } });
  run.linkFailure.reason = "unreachable";
  run.fireDue(36);
  await run.refresher.idle();
  assert.deepEqual(answer(), { latest: "failed", confirmed: { readAt: at(1.5), pullRequests: [] } });
  await run.refresher.stop();
});

void test("a Linear read that hangs delays no project's status", async () => {
  const github = statusGithub();
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status });
  run.addProject("project-2");
  run.link("hangs", [cairnPr(1)], X, "started");
  run.link("answers", [cairnPr(2)], X, "started", "project-2");
  await run.poll(0);
  const hang = Promise.withResolvers<void>();
  run.linkWait.current = (ids) => ids.includes("hangs") ? hang.promise : Promise.resolve();
  for (const [minute, sends] of [[2, 1], [4, 2], [6, 3], [8, 4], [10, 5]] as const) {
    run.fireDue(minute);
    await until(() => github.sent.length >= sends && [1, 2].every((number) => {
      const row = statusRow(run, cairnPr(number));
      return "latest" in row && Date.parse(row.latest.readAt) === NOW.getTime() + minute * MINUTE;
    }));
  }
  hang.resolve();
  await run.refresher.idle();
  assert.deepEqual(github.sent, Array.from({ length: 5 }, () => [cairnPr(1), cairnPr(2)]));
  await run.refresher.stop();
});

void test("a project busy on the tick has its links read when its pass ends, and only the pull request they bring is asked again in that slot", async () => {
  const github = statusGithub();
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  for (const minute of [2, 4]) {
    run.fireDue(minute);
    await run.refresher.idle();
  }
  const membership = Promise.withResolvers<void>();
  run.membership.wait = membership.promise;
  const pass = run.poll(6);
  run.members[0]!.prs.push(cairnPr(2));
  run.fireDue(6);
  await until(() => github.sent.length === 3);
  assert.equal(run.linksAsked.length, 1, "the link read waits for the pass");
  membership.resolve();
  await pass;
  await run.refresher.idle();
  assert.deepEqual([run.linksAsked.length, github.sent.slice(2)], [2, [[cairnPr(1)], [cairnPr(2)]]]);
  await run.refresher.stop();
});

void test("a project that joins between two ticks has its links and a reopened pull request read by the grid's ticks", async () => {
  const states = new Map<string, "CLOSED">([[cairnPr(1), "CLOSED"]]);
  const github = statusGithub(() => states);
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status });
  run.link("first", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.addProject("project-2");
  run.link("joins", [cairnPr(2)], X, "started", "project-2");
  await run.poll(1.9);
  run.fireDue(2);
  await run.refresher.idle();
  states.clear();
  await run.poll(3);
  const before = github.sent.length;
  run.fireDue(4);
  await run.refresher.idle();
  assert.deepEqual(github.sent.slice(before), [[cairnPr(1), cairnPr(2)]], "the pull request the pass found open again is due at once");
  run.fireDue(6);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked.slice(2).flat().sort(), ["first", "joins"]);
  await run.refresher.stop();
});

void test("an answer is stored under a project that still links the pull request, and with none left it changes nothing", async (context) => {
  for (const leaves of [["project-1"], ["project-2"], ["project-1", "project-2"]]) {
    for (const how of ["removed", "stopped"]) {
      await context.test(`${leaves.join(" and ")} ${how}`, async () => {
        const reply = Promise.withResolvers<Response>();
        const github = statusGithub((_asked, sends) => sends === 1 ? reply.promise : new Map());
        const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status });
        const items = new Map([["project-1", run.itemId], ["project-2", run.addProject("project-2")]]);
        run.addProject("project-3");
        for (const project of items.keys()) run.link(`of ${project}`, [cairnPr(1)], X, "started", project);
        run.link("stays", [], X, "started", "project-3");
        await run.poll(0);
        run.fireDue(2);
        await until(() => github.sent.length === 1);
        for (const project of leaves) {
          if (how === "removed") removeLikeTheRoute(run.store, run.refresher, items.get(project)!);
          else {
            run.members.find((member) => member.project === project)!.category = "canceled";
            await run.refresher.refreshItem(items.get(project)!);
          }
        }
        reply.resolve(new Response(null, { status: 503 }));
        await run.refresher.idle();
        const row = statusRow(run, cairnPr(1));
        assert.equal("latest" in row ? row.latest.failure : row.outcome, leaves.length === 1 ? "http-503" : "unread");
        // Another project links it: an answer that was not stored has started no backoff.
        run.link("later", [cairnPr(1)], X, "started", "project-3");
        await run.refresher.refreshItem(run.store.listItems().find((item) => item.projectRef.externalId === "project-3")!.itemId);
        run.fireDue(4);
        await run.refresher.idle();
        assert.equal(github.sent.length, leaves.length === 1 ? 1 : 2);
        await run.refresher.stop();
      });
    }
  }
});

void test("a failed call keeps the confirmed checks and backs a pull request two projects link off once, and it then goes last among more than fifty", async () => {
  const github = statusGithub((_asked, sends) => sends === 2 ? new Response(null, { status: 503 }) : new Map());
  const run = mergeSetup({ intervalMs: 60 * MINUTE, status: github.status });
  run.addProject("project-2");
  run.link("first", [cairnPr(1)], X, "started");
  run.link("second", [cairnPr(1)], X, "started", "project-2");
  await run.poll(0);
  for (const minute of [2, 4]) {
    run.fireDue(minute);
    await run.refresher.idle();
  }
  const failed = stored(statusRow(run, cairnPr(1)));
  assert.deepEqual([failed.latest.failure, failed.confirmed?.snapshot?.checks], ["http-503", "passed"]);
  run.link("many", Array.from({ length: 59 }, (_, index) => cairnPr(index + 2)), X, "started", "project-2");
  await run.poll(5);
  run.fireDue(6);
  await run.refresher.idle();
  assert.deepEqual(github.sent.slice(2).map((asked) => asked.length), [50, 9], "still waiting at minute 6");
  run.fireDue(8);
  await run.refresher.idle();
  assert.deepEqual(github.sent.slice(4).map((asked) => [asked.length, asked.includes(cairnPr(1))]), [[50, false], [10, true]]);
  await run.refresher.stop();
});

void test("each owner has its own calls and sends, so an unreadable pull request of one leaves four others read", async () => {
  const owners = ["acme", "contoso", "example", "fabrikam", "northwind"];
  const github = statusGithub(() => new Map([["acme/app#1", "unreadable"]]));
  const run = mergeSetup({ status: github.status, readyOwners: owners });
  run.link("active", owners.map((owner) => `${owner}/app#1`), X, "started");
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  assert.deepEqual(owners.map((owner) => stored(statusRow(run, `${owner}/app#1`)).latest.outcome), ["failed", "read", "read", "read", "read"]);
  assert.ok(github.sent.every((asked) => asked.length === 1), "no call carries two owners");
  await run.refresher.stop();
});

void test("after a restart the first passes ask nothing about open pull requests, and the first tick asks once for all of them", async () => {
  const path = storePath();
  for (const start of ["first", "restarted"]) {
    const github = statusGithub();
    const run = mergeSetup({ path, status: github.status });
    run.addProject("project-2");
    run.link("one", [cairnPr(1)], X, "started");
    run.link("two", [cairnPr(2)], X, "started", "project-2");
    await run.poll(0);
    run.fireDue(2);
    await run.refresher.idle();
    assert.deepEqual(github.sent, [[cairnPr(1), cairnPr(2)]], start);
    await run.refresher.stop();
  }
});

void test("a post-open pass catches up stored links and pull requests without webhooks", async () => {
  const states = new Map<string, "CLOSED">();
  const github = statusGithub(() => states);
  const run = mergeSetup({ catchUpOnStart: true, status: github.status });
  run.link("active", [cairnPr(1)], X, "started");
  run.link("finished", [cairnPr(2)]);
  await run.poll(0);
  const prior = run.store.beginRefresh({ connectionId: "github-work", externalId: cairnPr(1) }, { role: "pr-status" }, NOW.toISOString());
  assert.equal(prior.kind, "begun");
  if (prior.kind !== "begun") return;
  run.store.commitRefresh(prior.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null,
    snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "open", draft: false, checks: "passed", headOid: "a".repeat(40) } });
  const earlierLinks = run.linksAsked.length;
  states.set(cairnPr(1), "CLOSED");
  run.members[0]!.prs.push(cairnPr(3));
  run.members[1]!.prs.push(cairnPr(4));
  await run.refresher.start();
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked.slice(earlierLinks).flat().sort(), ["active", "finished"]);
  assert.deepEqual(github.sent.flat().sort(), [cairnPr(1), cairnPr(2), cairnPr(3), cairnPr(4)]);
  assert.equal(stored(statusRow(run, cairnPr(1))).confirmed?.snapshot?.state, "closed");
  assert.ok(run.calls.some((call) => call.numbers.includes(4)), "the completed ticket's new PR is read");
  await run.refresher.stop();
});

void test("post-open catch-up waits for a connection discovered by reconcile", async () => {
  const run = mergeSetup({ catchUpOnStart: true });
  run.link("finished", [cairnPr(1)]);
  await run.poll(0);
  run.refresher.reconcile(new TrackerDriverRegistry(new Map()), new Map());
  const earlierLinks = run.linksAsked.length;
  run.members[0]!.prs.push(cairnPr(2));
  await run.refresher.start();
  run.refresher.reconcile(new TrackerDriverRegistry(new Map([["linear-work", run.driver]])), NO_POLICIES);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked.slice(earlierLinks), [["finished"]]);
  assert.ok(run.calls.some((call) => call.numbers.includes(2)));
  await run.refresher.stop();
});

void test("post-open catch-up reads a completed PR with a fresh GitHub reader", async () => {
  const path = storePath();
  const prior = mergeSetup({ path });
  prior.link("finished", [cairnPr(7)]);
  await prior.poll(0);
  await prior.refresher.stop();
  const restarted = mergeSetup({ path, catchUpOnStart: true, status: statusGithub().status });
  restarted.link("finished", [cairnPr(7)]);
  await restarted.refresher.start();
  assert.ok(restarted.calls.some((call) => call.numbers.includes(7)));
  await restarted.refresher.stop();
});

void test("post-open catch-up leaves a final merged PR alone", async () => {
  const path = storePath();
  const prior = mergeSetup({ path });
  prior.states.set(cairnPr(10), "merged");
  prior.link("finished", [cairnPr(10)]);
  await prior.poll(0);
  await prior.refresher.stop();
  const github = statusGithub();
  const restarted = mergeSetup({ path, catchUpOnStart: true, status: github.status });
  restarted.link("finished", [cairnPr(10)]);
  await restarted.refresher.start();
  assert.deepEqual([restarted.calls, github.sent], [[], []]);
  await restarted.refresher.stop();
});

void test("post-open catch-up retries a completed PR after GitHub cooldown", async () => {
  const path = storePath();
  const prior = mergeSetup({ path });
  prior.link("finished", [cairnPr(8)]);
  await prior.poll(0);
  await prior.refresher.stop();
  const github = statusGithub((_asked, sends) => sends === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "2400" } }) : new Map());
  const restarted = mergeSetup({ path, catchUpOnStart: true, status: github.status });
  restarted.link("finished", [cairnPr(8)]);
  await restarted.refresher.start();
  assert.equal(github.sent.length, 1);
  await restarted.poll(41);
  assert.equal(github.sent.length, 2);
  await restarted.refresher.stop();
});

void test("post-open catch-up includes projects discovered by an initiative", async () => {
  const github = statusGithub();
  const run = mergeSetup({ catchUpOnStart: true, status: github.status });
  assert.equal(run.store.registerInitiative({ initiativeRef: projectRef("linear-work", "a1b2c3d4e5f6"), tier: "now" }).kind, "registered");
  let slugId = "bbbbbbbbbbbb";
  Object.assign(run.driver, { readInitiative: () => Promise.resolve({ outcome: "read", name: "Setup", cost: NO_COST,
    projects: [{ slugId, id: slugId === "bbbbbbbbbbbb" ? PROJECT_UUID : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", finished: false }] }) });
  run.link("active", [cairnPr(9)], X, "started", "bbbbbbbbbbbb");
  await run.refresher.start();
  assert.deepEqual(github.sent, [[cairnPr(9)]]);
  slugId = "cccccccccccc";
  run.link("new", [cairnPr(10)], X, "started", slugId);
  run.refresher.refreshInitiative(run.store.listInitiatives()[0]!.initiativeId);
  await run.refresher.idle();
  assert.deepEqual(github.sent, [[cairnPr(9)], [cairnPr(10)]]);
  await run.refresher.stop();
});

void test("starting after a connection is reconciled keeps one polling timer", async () => {
  const run = mergeSetup();
  run.link("finished", [cairnPr(11)]);
  run.refresher.reconcile(new TrackerDriverRegistry(new Map()), new Map());
  run.refresher.reconcile(new TrackerDriverRegistry(new Map([["linear-work", run.driver]])), NO_POLICIES);
  await run.refresher.idle();
  assert.equal(run.pending.filter((timer) => timer.delayMs === 15 * MINUTE / SWEEP_TICKS_PER_INTERVAL).length, 1);
  await run.refresher.start();
  assert.equal(run.pending.filter((timer) => timer.delayMs === 15 * MINUTE / SWEEP_TICKS_PER_INTERVAL).length, 1);
  assert.equal(run.pending.filter((timer) => timer.delayMs === 15 * MINUTE).length, 1);
  await run.refresher.stop();
  assert.equal(run.pending.length, 0);
});

void test("terminal GitHub refusal settles catch-up without repeating links", async () => {
  const github = statusGithub();
  const run = mergeSetup({ catchUpOnStart: true, status: github.status });
  run.link("finished", [cairnPr(1)]);
  run.owners.set("trig-point", { kind: "no-access", reason: "denied" });
  await run.refresher.start();
  const reads = run.linksAsked.length;
  await run.poll(1);
  assert.deepEqual([run.linksAsked.length, run.calls.length, github.sent.length], [reads, 0, 0]);
  await run.refresher.stop();
  const temporary = statusGithub((_asked, sends) => sends === 1 ? new Response("offline", { status: 500 }) : new Map());
  const retry = mergeSetup({ catchUpOnStart: true, status: temporary.status });
  retry.link("active", [cairnPr(2)], X, "started");
  await retry.refresher.start();
  await retry.poll(1);
  assert.equal(temporary.sent.length, 2);
  await retry.refresher.stop();
});

void test("an absent project settles catch-up", async () => {
  const run = mergeSetup({ catchUpOnStart: true, status: statusGithub().status });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  const original = run.driver.readMembership;
  const absent = { outcome: "absent", readAt: NOW.toISOString(), sourceChangedAt: null } as const;
  Object.assign(run.driver, { readMembership: () => Promise.resolve({ project: absent, membership: absent, cost: NO_COST }) });
  await run.refresher.start();
  Object.assign(run.driver, { readMembership: original });
  const reads = run.linksAsked.length;
  await run.poll(1);
  assert.equal(run.linksAsked.length, reads);
  await run.refresher.stop();
});

void test("a read already running cannot clear catch-up added at startup", async () => {
  const run = mergeSetup({ catchUpOnStart: true });
  run.link("finished", [cairnPr(1)]);
  await run.poll(0);
  const release = Promise.withResolvers<void>();
  run.membership.wait = release.promise;
  const reading = run.poll(1), starting = run.refresher.start();
  release.resolve();
  await Promise.all([reading, starting]);
  const reads = run.linksAsked.length;
  await run.poll(2);
  assert.equal(run.linksAsked.length, reads + 1);
  await run.refresher.stop();
});

void test("catch-up advances past PRs already read when the request budget is one", async () => {
  const run = mergeSetup({ catchUpOnStart: true, intervalMs: 30_000, caps: { aliasesPerCall: 1 }, status: statusGithub().status });
  run.link("finished", [cairnPr(1), cairnPr(2)]);
  await run.refresher.start();
  await run.poll(1);
  assert.deepEqual(run.calls.flatMap((call) => call.numbers).filter(Number.isFinite), [1, 2]);
  await run.refresher.stop();
});

void test("catch-up retries a status dropped by a busy store", async () => {
  let sends = 0;
  const run = mergeSetup({ busy: true, catchUpOnStart: true, status: () => {
    sends++;
    if (sends === 1) run.holder!.exec("BEGIN IMMEDIATE");
    return Promise.resolve(statusReply("SUCCESS"));
  } });
  run.link("active", [cairnPr(1)], X, "started");
  await run.refresher.start();
  run.holder!.exec("ROLLBACK");
  await run.poll(1);
  assert.equal(sends, 2);
  assert.equal(stored(statusRow(run, cairnPr(1))).confirmed?.outcome, "read");
  await run.refresher.stop();
});

void test("post-open status reads ask for a closed linked PR only once", async () => {
  const github = statusGithub(() => new Map([[cairnPr(1), "CLOSED"]]));
  const run = mergeSetup({ catchUpOnStart: true, status: github.status });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  const ref = { connectionId: "github-work", externalId: cairnPr(1) };
  const begun = run.store.beginRefresh(ref, { role: "pr-status" }, NOW.toISOString());
  assert.equal(begun.kind, "begun");
  if (begun.kind !== "begun") return;
  run.store.commitRefresh(begun.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null,
    snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "closed", draft: false, checks: "passed", headOid: "a".repeat(40) } });
  await run.refresher.start();
  assert.deepEqual(github.sent, [[cairnPr(1)]]);
  await run.refresher.stop();
});

void test("draft and head changes reset failure confirmation and closed PRs wait for a membership pass", async () => {
  let draft = true;
  let oid = "a".repeat(40);
  let state = "OPEN";
  let sends = 0;
  const run = mergeSetup({ caps: { pointsSharePercent: 100 }, status: () => {
    sends++;
    return Promise.resolve(statusReply("FAILURE", draft, oid, state));
  } });
  const prRef = { connectionId: "github-work", externalId: cairnPr(1) };
  const observation = () => run.store.readObservation(prRef, { role: "pr-status" });
  const tick = async (minute: number) => {
    run.tick(minute, 2);
    await run.refresher.idle();
  };
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.owners.set("trig-point", { kind: "unchecked" });
  await tick(2);
  assert.deepEqual(observation(), { outcome: "unread" });
  assert.equal(sends, 0);
  run.owners.delete("trig-point");
  await tick(4);
  assert.equal(stored(observation()).confirmed?.snapshot?.draft, true);
  draft = false;
  await tick(6);
  assert.equal(stored(observation()).confirmed?.snapshot?.checks, "pending");
  const first = stored(observation());
  assert.equal(first.confirmed?.outcome, "read");
  const repeated = { outcome: "read", readAt: new Date(NOW.getTime() + 8 * MINUTE).toISOString(), sourceChangedAt: null,
    snapshot: { ...first.confirmed.snapshot, checks: "failed" } } as const;
  for (const scheduledAt of [6 * MINUTE, 8 * MINUTE - 1]) {
    const early = confirmFailure(repeated, first, NOW.getTime() + scheduledAt);
    assert.equal(early.outcome === "read" && early.snapshot.checks, "pending", "the same tick or a short tick interval cannot confirm failure");
  }
  await tick(8);
  assert.equal(stored(observation()).confirmed?.snapshot?.checks, "failed");
  oid = "b".repeat(40);
  await tick(10);
  assert.equal(stored(observation()).confirmed?.snapshot?.checks, "pending");
  state = "CLOSED";
  await tick(12);
  assert.equal(stored(observation()).confirmed?.snapshot?.state, "closed");
  await tick(14);
  assert.equal(sends, 5, "closed PRs leave the status polling path");
  state = "MERGED";
  await run.poll(15);
  assert.equal(stored(observation()).confirmed?.snapshot?.state, "merged");
  await run.poll(30);
  assert.equal(sends, 6);
  await run.refresher.stop();
});

void test("a completed member's merged PR moves the item to Done, an open one keeps it In review, and PRs all closed unmerged leave it In progress", async () => {
  for (const [prState, outcome] of [["merged", "done"], ["open", "in-review"], ["closed", "in-progress"]] as const) {
    const { link, states, poll, state, page } = mergeSetup();
    states.set(cairnPr(1), prState);
    link("a", [cairnPr(1)]);
    link("z", [cairnPr(9)], X, "canceled");
    assert.deepEqual((await poll(0)).map((call) => call.numbers), [[1]], "the canceled member contributes no PR");
    assert.equal(state().state, outcome);
    const detail = page().selection;
    assert.ok(detail.kind === "project");
    assert.equal(detail.detail.pullRequests[0]?.title, "PR 1");
  }
});

void test("each scope of a shared PR gets its own ticket before the send, so a reply never overwrites a newer read of that scope", async () => {
  const pullRef: ExternalRef = { connectionId: "github-work", externalId: cairnPr(1) };
  const open = { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null, snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "open" } } as const;
  const { link, poll, rows, states } = mergeSetup({ onSend: (store) => {
    // While the send is in flight, a newer read of member a's scope commits.
    const members = stored(membershipOf(store)).confirmed?.snapshot?.members ?? [];
    const member = members.find((entry) => entry.presence === "present" && entry.issueRef.externalId === "a");
    assert.ok(member?.presence === "present" && member.completion !== null);
    const links = stored(store.readObservation(member.issueRef, { role: "links", completion: member.completion }));
    const scope = { role: "merge", memberRef: member.issueRef, completion: member.completion, linkGeneration: links.confirmed?.snapshot?.links[0]?.linkGeneration ?? 0 } as const;
    const newer = store.beginRefresh(pullRef, scope, NOW.toISOString());
    assert.ok(newer.kind === "begun");
    store.commitRefresh(newer.ticket, open);
  } });
  states.set(cairnPr(1), "merged");
  link("a", [cairnPr(1)]);
  link("b", [cairnPr(1)], Y);
  assert.deepEqual((await poll(0)).map((call) => call.numbers), [[1]], "one read serves both scopes");
  assert.deepEqual(rows(cairnPr(1)).map((row) => [row.scope.memberRef.externalId, row.confirmed?.snapshot?.state]).sort(), [["a", "open"], ["b", "merged"]]);
});

void test("open and absent PRs are read again on the link sweep, a merged or closed one never, and a newly linked PR at once", async () => {
  const { link, poll, states, rows } = mergeSetup();
  states.set(cairnPr(1), "open");
  states.set(cairnPr(2), "merged");
  states.set(cairnPr(3), "missing");
  states.set(cairnPr(4), "closed");
  link("a", [cairnPr(1), cairnPr(2), cairnPr(3), cairnPr(4)]);
  const asked = async (minutes: number) => (await poll(minutes)).flatMap((call) => call.numbers);
  assert.deepEqual(await asked(0), [1, 2, 3, 4]);
  assert.deepEqual([await asked(15), await asked(30), await asked(45)], [[], [], []]);
  assert.deepEqual(await asked(60), [1, 3]);
  link("b", [cairnPr(5)], Y);
  assert.deepEqual([await asked(75), await asked(120)], [[5], [1, 3]]);
  assert.equal(rows(cairnPr(3))[0]?.confirmed?.outcome, "absent");
});

void test("a failed read waits longer after each failure, and a group that fails is skipped past", async () => {
  const { link, poll, states, failing, limited, rows } = mergeSetup();
  states.set("acme/tool#1", "open");
  link("a", [cairnPr(1), "acme/tool#1"]);
  failing.add("trig-point");
  const asked = async (minutes: number) => (await poll(minutes)).map((call) => `${call.owner}:${call.numbers.join()}`);
  assert.deepEqual(await asked(0), ["trig-point:1", "acme:1"]);
  assert.equal(rows(cairnPr(1))[0]?.latest.failure, "http-500");
  assert.equal(rows("acme/tool#1")[0]?.latest.outcome, "read");
  assert.deepEqual([await asked(15), await asked(30), await asked(45), await asked(60)], [[], ["trig-point:1"], [], ["acme:1"]]);
  failing.clear();
  assert.deepEqual([await asked(75), await asked(120)], [[], ["acme:1", "trig-point:1"]]);
  assert.equal(rows(cairnPr(1))[0]?.latest.outcome, "read");
  // A 429 with Retry-After 40 minutes: the retry due during the cooldown is deferred without a write, so it runs once the cooldown ends.
  limited.add("trig-point");
  assert.deepEqual(await asked(180), ["trig-point:1", "acme:1"]);
  limited.clear();
  assert.deepEqual([await asked(210), await asked(225)], [[], ["trig-point:1"]]);
});

void test("a missing or denied owner makes no GitHub call and shows one no-access line, and only a change to that owner's row reads it again", async () => {
  const { link, addProject, poll, owners, rows, page } = mergeSetup();
  owners.set("contoso", { kind: "no-access", reason: "denied" });
  link("a", ["contoso/app#3", "contoso/app#4"]);
  assert.deepEqual(await poll(0), []);
  assert.equal(rows("contoso/app#3")[0]?.latest.failure, "no-access");
  const selection = page().selection;
  assert.ok(selection.kind === "project");
  assert.deepEqual(selection.detail.noAccess, ["contoso"]);
  const before = rows("contoso/app#3")[0]?.latest.sequence;
  owners.set("trig-point", { kind: "no-access", reason: "missing" });
  assert.deepEqual([await poll(15), await poll(30)], [[], []]);
  assert.equal(rows("contoso/app#3")[0]?.latest.sequence, before, "no new read began");
  owners.set("contoso", READY);
  assert.deepEqual((await poll(45)).map((call) => call.owner), ["contoso"]);
  assert.equal(rows("contoso/app#3")[0]?.confirmed?.outcome, "read");
  // A removal reaches every project whose rows the owner covers, not only the first one read.
  const second = addProject("project-2");
  link("b", ["contoso/web#5"], X, "completed", "project-2");
  assert.deepEqual((await poll(46)).map((call) => call.numbers), [[5]]);
  owners.set("contoso", { kind: "no-access", reason: "missing" });
  assert.deepEqual(await poll(106), []);
  assert.deepEqual([page(), page(second)].map(({ selection }) => selection.kind === "project" ? selection.detail.noAccess : null), [["contoso"], ["contoso"]]);
  // An unchecked row is temporary: no send and no write, so the saved read and its rank hold until the row recovers.
  link("c", ["acme/tool#7"]);
  assert.deepEqual((await poll(107)).map((call) => call.numbers), [[7]]);
  const saved = rows("acme/tool#7")[0]?.latest;
  owners.set("acme", { kind: "unchecked" });
  link("d", ["acme/tool#8"], Y);
  assert.deepEqual(await poll(170), []);
  assert.deepEqual([rows("acme/tool#7")[0]?.latest, rows("acme/tool#8")], [saved, []]);
  owners.set("acme", READY);
  assert.deepEqual((await poll(171)).map((call) => call.numbers), [[7, 8]], "the due open PR goes before the never-read one");
});

void test("after GitHub rejects a credential, its cached refusal sends nothing and leaves the attempt time and sequence unchanged", async () => {
  const { link, poll, unauthorized, rows } = mergeSetup();
  link("a", [cairnPr(1)]);
  unauthorized.add("trig-point");
  assert.equal((await poll(0)).length, 1);
  const refused = rows(cairnPr(1))[0]?.latest;
  assert.equal(refused?.failure, "no-access");
  assert.deepEqual([(await poll(15)).length, (await poll(30)).length], [0, 0]);
  assert.deepEqual(rows(cairnPr(1))[0]?.latest, refused);
});

void test("a Settings removal reaches a later-due PR of the same owner, not only the first one due", async () => {
  const { link, poll, owners, rows } = mergeSetup();
  link("a", [cairnPr(1)]);
  await poll(0);
  link("b", [cairnPr(2)], Y);
  assert.deepEqual((await poll(20)).map((call) => call.numbers), [[2]]);
  owners.set("trig-point", { kind: "no-access", reason: "missing" });
  assert.deepEqual(await poll(60), []);
  assert.deepEqual([cairnPr(1), cairnPr(2)].map((pr) => rows(pr)[0]?.latest.failure), ["no-access", "no-access"]);
});

void test("open PRs are served first when the reader's sends run out, newest completion first among the rest", async () => {
  const { link, poll, states } = mergeSetup({ intervalMs: 30_000, caps: { aliasesPerCall: 1 } });
  for (const number of [1, 2, 3, 4]) states.set(cairnPr(number), "open");
  link("a", [cairnPr(1)], X);
  link("b", [cairnPr(2)], Y);
  const served = async (minutes: number) => (await poll(minutes)).flatMap((call) => call.numbers);
  assert.deepEqual(await served(0), [2], "unread, newest completion first");
  assert.deepEqual(await served(1), [1], "the deferred one is read next");
  link("c", [cairnPr(3)], "2026-12-04T00:00:00.000Z");
  assert.deepEqual(await served(61), [2], "an open PR that is due goes before the unread one");
  assert.deepEqual(await served(62), [1], "a due open PR the budget deferred keeps its rank over the unread one");
});

void test("a first fill reads one call per fifty PRs: two reads at a 600 s interval, one at 3,600 s (scaled to 1 alias per call)", async () => {
  for (const [intervalMs, reads] of [[600_000, [20, 4]], [3_600_000, [24]]] as const) {
    const { link, poll } = mergeSetup({ intervalMs, caps: { aliasesPerCall: 1 } });
    for (let index = 0; index < 24; index += 1) link(`m${index}`, [cairnPr(index + 1)]);
    const sizes: number[] = [];
    for (let index = 0; index < reads.length; index += 1) sizes.push((await poll(index * (intervalMs / MINUTE))).length);
    assert.deepEqual(sizes, reads);
  }
});

/** What the route does: the store removes the item, then the item's read in flight is cancelled in the same tick. */
const removeLikeTheRoute = (store: TrackedWorkStore, refresher: TrackedWorkRefresher, itemId: string) => {
  store.remove(itemId);
  refresher.cancelItem(itemId);
};

void test("removing a waiting item clears its post-open catch-up", async () => {
  const opened = openFastStore(storePath(), { newItemId: () => "same-item" });
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return;
  const store = opened.store;
  openedStores.push(store);
  const itemId = register(store);
  const waiting = new TrackedWorkRefresher({ store, registry: new TrackerDriverRegistry(new Map()), policies: NO_POLICIES,
    awaitingConnections: true, catchUpOnStart: true, now: () => NOW, schedule: steppedSchedule().schedule });
  await waiting.start();
  removeLikeTheRoute(store, waiting, itemId);
  assert.equal(register(store), itemId);
  const seeded = linearRefresher(store, completedSource([[issue("a", "completed", { completedAt: X }), { attachments: [pr(1)] }]]));
  await seeded.refresher.start();
  await seeded.refresher.stop();
  seeded.calls.length = 0;
  waiting.reconcile(new TrackerDriverRegistry(new Map([["linear-work", seeded.driver]])), NO_POLICIES);
  await waiting.idle();
  assert.deepEqual(askedIds(seeded.calls, "IssueLinks"), []);
  await waiting.stop();
});

void test("CAI-5522: a project removed while the reader awaits the vault sends no GitHub request and leaves a surviving project's retry wait alone", async () => {
  let lookups = 0;
  let removeNow = () => {};
  const { link, poll, failing, calls, addProject, refresher, store, itemId } = mergeSetup({ onAccess: () => { lookups += 1; if (lookups === 2) removeNow(); } });
  removeNow = () => removeLikeTheRoute(store, refresher, itemId);
  failing.add("trig-point");
  addProject("project-2");
  link("a", [cairnPr(1)]);
  link("b", [cairnPr(1)], X, "completed", "project-2");
  assert.deepEqual((await poll(0)).map((call) => call.numbers), [[1]], "only the surviving project sends, once");
  assert.equal(store.item(itemId), undefined);
  // One failed read of the shared PR doubles the wait to 30 minutes; a second counted failure would make it 60.
  assert.deepEqual([(await poll(15)).length, (await poll(30)).length], [0, 1]);
  assert.equal(calls.length, 2);
});

void test("CAI-5522: a project removed during a multi-page Linear read asks Linear for nothing more", async () => {
  const store = openStore();
  const itemId = register(store);
  let removeNow = () => {};
  const { refresher, calls } = linearRefresher(store, { issues: [issue("a"), issue("b"), issue("c")], respond: (call) => { if (call.name === "ProjectIssues" && call.variables.after == null) removeNow(); return undefined; } });
  removeNow = () => removeLikeTheRoute(store, refresher, itemId);
  await refresher.refreshItem(itemId);
  assert.equal(calls.filter((call) => call.variables.after === "2" || call.name === "IssueDetails").length, 0, "no second page and no detail read");
  assert.equal(store.item(itemId), undefined);
  assert.equal(store.listObservations("membership", projectRef()).length, 0);
});

void test("CAI-5492: a refresh whose begin finds the store busy logs the subject and role, and keeps the stored row", async () => {
  const { store, holder, read } = busyStoreSetup(storePath(), BUSY_READ, OPENED);
  const itemId = register(store);
  let reads = 0;
  const driver: TrackerDriver = { refreshIntervalMs: 60_000, readMembership: () => { reads += 1; return Promise.resolve(read()); }, readLinks: () => Promise.resolve(linkReads()) };
  const diagnostics: unknown[] = [];
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
    schedule: steppedSchedule().schedule, diagnostics: (message) => diagnostics.push(message) });
  await refresher.refreshItem(itemId);
  const before = membershipOf(store);
  diagnostics.length = 0;
  holder.exec("BEGIN IMMEDIATE");
  await refresher.refreshItem(itemId);
  holder.exec("ROLLBACK");
  assert.deepEqual(diagnostics, [
    "Tracked work: linear-work/project-1 project: the store was busy at begin, so the read was skipped.",
    "Tracked work: linear-work/project-1 membership: the store was busy at begin, so the read was skipped.",
  ]);
  assert.equal(reads, 1, "no Linear read when the begin was busy");
  assert.deepEqual(membershipOf(store), before);
});

void test("CAI-5492: a completed read whose commit finds the store busy logs the subject and role, and the stored row stays unread", async () => {
  const { store, holder, read } = busyStoreSetup(storePath(), BUSY_READ, OPENED);
  const itemId = register(store);
  const driver: TrackerDriver = { refreshIntervalMs: 60_000, readLinks: () => Promise.resolve(linkReads()),
    readMembership: () => { holder.exec("BEGIN IMMEDIATE"); return Promise.resolve(read()); } };
  const diagnostics: unknown[] = [];
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
    schedule: steppedSchedule().schedule, diagnostics: (message) => diagnostics.push(message) });
  await refresher.refreshItem(itemId);
  holder.exec("ROLLBACK");
  assert.deepEqual(diagnostics.filter((message) => String(message).includes("busy")), [
    "Tracked work: linear-work/project-1 project: the store was busy at commit, so the read was dropped.",
    "Tracked work: linear-work/project-1 membership: the store was busy at commit, so the read was dropped.",
  ]);
  assert.deepEqual(membershipOf(store), { outcome: "unread" });
});

void test("CAI-5527: a read the store supersedes at commit logs superseded, not read, and starts no link read", async () => {
  const store = openStore();
  const itemId = register(store);
  let linkCalls = 0;
  const membership: RefreshResult<"membership"> = { outcome: "read", snapshot: { members: [] }, readAt: NOW.toISOString(), sourceChangedAt: null };
  const driver: TrackerDriver = { refreshIntervalMs: 60_000, readLinks: () => { linkCalls += 1; return Promise.resolve(linkReads()); },
    readMembership: () => {
      // A newer read of the same scope commits while this one is in flight.
      const newer = store.beginRefresh(projectRef(), { role: "membership" }, NOW.toISOString(), itemId);
      assert.ok(newer.kind === "begun");
      assert.equal(store.commitRefresh(newer.ticket, membership).kind, "accepted");
      return Promise.resolve({
        project: { outcome: "read", snapshot: { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" }, readAt: NOW.toISOString(), sourceChangedAt: null },
        membership,
        cost: NO_COST,
      });
    } };
  const diagnostics: unknown[] = [];
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
    schedule: steppedSchedule().schedule, diagnostics: (message) => diagnostics.push(message) });
  await refresher.refreshItem(itemId);
  assert.deepEqual(diagnostics, ["Tracked work: read linear-work/project-1: superseded, 0 requests, 0 points."]);
  assert.equal(linkCalls, 0);
});

/** The source statuses the summary route sends for this store, decoded, with the route's clock pinned at `now`. */
function routeSources(store: TrackedWorkStore, now: Date) {
  const routes = createTrackedWorkDispositions({ store: () => store, connections: [{ connectionId: "linear-work" }], mergeReader: true,
    policyFor: () => connectionPolicy({ refreshIntervalSeconds: 900, reviewStates: {} }), refreshItem: () => {}, cancelItem: () => {} }, { now: () => now.getTime() });
  const route = routes["tracked-work.summary.get"];
  if (route.kind !== "handler") return assert.fail("no handler");
  const sent: { type: string; summary?: string }[] = [];
  const message = { type: "tracked-work.summary.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) };
  void (route.handle as (message: unknown, context: unknown) => void)(message, { operatorAccess: TEST_OPERATOR_ACCESS, send: (reply: { type: string; summary?: string }) => sent.push(reply) });
  const decoded = decodeTrackedWorkSummary(sent[0]?.summary ?? assert.fail(JSON.stringify(sent)));
  return decoded.ok ? decoded.value.sources : assert.fail(decoded.detail);
}

/** One item on a busy-capable store; `reader.hold` takes a read transaction inside the Linear read, so only its commits are busy. */
function lostReadSetup() {
  const { store, holder, read } = busyStoreSetup(storePath(), BUSY_READ, OPENED);
  const itemId = register(store);
  const reader = { hold: false };
  const driver: TrackerDriver = { refreshIntervalMs: 15 * MINUTE, readLinks: () => Promise.resolve(linkReads()),
    readMembership: () => { if (reader.hold) holdReadTransaction(holder); return Promise.resolve(read()); } };
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
    schedule: steppedSchedule().schedule, diagnostics: () => {} });
  return { store, holder, reader, refresh: () => refresher.refreshItem(itemId) };
}
const CONNECTED = { state: "connected", oldestConfirmedAt: NOW.toISOString(), lastReadAt: NOW.toISOString(), failedOrUnread: 0 } as const;
const LOST = { ...CONNECTED, state: "partial", failedOrUnread: 2 } as const;

void test("CAI-5691: Linear reads lost to a busy begin count as failed attempts on the page, after the lock too, until a read is accepted", async () => {
  const { store, holder, refresh } = lostReadSetup();
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, CONNECTED);
  const before = membershipOf(store);
  holder.exec("BEGIN IMMEDIATE");
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, LOST);
  assert.deepEqual(routeSources(store, new Date(NOW.getTime() + 1_125_001)).linear, { ...LOST, state: "stale" }, "past the Linear limit the lost reads stay counted");
  holder.exec("ROLLBACK");
  assert.deepEqual(routeSources(store, NOW).linear, LOST);
  assert.deepEqual(membershipOf(store), before, "the stored row is unchanged");
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, CONNECTED);
});

void test("CAI-5691: Linear reads lost at commit to an open read transaction count as failed attempts, and a later busy begin keeps them counted", async () => {
  const { store, holder, reader, refresh } = lostReadSetup();
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, CONNECTED);
  reader.hold = true;
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, LOST, "counted while the reader still holds its transaction");
  holder.exec("ROLLBACK");
  reader.hold = false;
  assert.deepEqual(routeSources(store, NOW).linear, LOST);
  holder.exec("BEGIN IMMEDIATE");
  await refresh();
  holder.exec("ROLLBACK");
  assert.deepEqual(routeSources(store, NOW).linear, LOST);
  await refresh();
  assert.deepEqual(routeSources(store, NOW).linear, CONNECTED);
});

void test("CAI-5691: a first Linear read lost to a busy store leaves the source not read yet", async () => {
  const { store, holder, refresh } = lostReadSetup();
  holder.exec("BEGIN IMMEDIATE");
  await refresh();
  holder.exec("ROLLBACK");
  assert.deepEqual(routeSources(store, NOW).linear, { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 2 });
});

void test("CAI-5691: an open PR's merge read lost at commit counts as a failed GitHub attempt on the page", async () => {
  const reader = { hold: false };
  const setup = mergeSetup({ busy: true, onSend: () => { if (reader.hold && setup.holder?.isTransaction === false) holdReadTransaction(setup.holder); } });
  const { link, poll, store, holder } = setup;
  link("a", [cairnPr(1)]);
  await poll(0);
  assert.deepEqual(routeSources(store, NOW).github, CONNECTED);
  reader.hold = true;
  await poll(60);
  holder?.exec("ROLLBACK");
  const later = new Date(NOW.getTime() + 60 * MINUTE);
  assert.deepEqual(routeSources(store, later), { linear: { ...CONNECTED, oldestConfirmedAt: later.toISOString(), lastReadAt: later.toISOString() }, github: { ...CONNECTED, state: "partial", failedOrUnread: 1 } });
});

const linearSources = (store: TrackedWorkStore, itemId: string, evaluatedAt: Date) => buildTrackedWorkPage({
  request: { directors: { scope: "all" }, project: null }, evaluatedAt: evaluatedAt.getTime(), mergeReader: true,
  items: [{ item: store.item(itemId)!, evidence: loadItemEvidence(store, store.item(itemId)!) }], neglectWindowMs: new Map(), claims: [],
  policyFor: () => connectionPolicy({ refreshIntervalSeconds: 900, reviewStates: {} }),
}).sources.linear;

void test("removing the last GitHub token hides the last-read time of a stored merged pull request", async () => {
  const statePath = join(directory, "removed-github-token.json");
  const run = mergeSetup({ path: trackedWorkStorePath(statePath) });
  const pr = cairnPr(1);
  run.link("a", [pr]);
  run.states.set(pr, "merged");
  await run.poll(0);
  openedStores.splice(openedStores.indexOf(run.store), 1);
  run.store.close();

  const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
  let saved = JSON.stringify([{ owner: "trig-point", token, generation: randomUUID(), expiresAt: null, status: "readable" }]);
  const vault = { ...vaultOf(() => Promise.resolve(saved)), write: (value: string) => { saved = value; return Promise.resolve(); } };
  const github = new GitHubMergeReader({ access: () => Promise.resolve(READY), readyOwners: () => readReadyOwners(vault), refreshIntervalMs: REQUEST_TIMEOUT_MS });
  const config = { sidecar: { linear: { connections: {} } } } as CairnConfig;
  const started = await startTrackedWork({ config, statePath, quota: new LinearQuota(() => NOW), github, diagnostics: () => {}, afterOpen: () => {} });
  try {
    const route = createTrackedWorkDispositions(started.access, { now: () => NOW.getTime() })["tracked-work.summary.get"];
    assert.equal(route.kind, "handler");
    const source = async () => {
      const sent: { type: string; summary?: string }[] = [];
      const message = { type: "tracked-work.summary.get", requestId: "r1", version: "1", request: JSON.stringify({ directors: { scope: "all" }, project: null }) } as const;
      await route.handle(message, { operatorAccess: TEST_OPERATOR_ACCESS, send: (reply: { type: string; summary?: string }) => sent.push(reply) } as Parameters<typeof route.handle>[1], 0);
      const decoded = decodeTrackedWorkSummary(sent[0]?.summary ?? assert.fail(JSON.stringify(sent)));
      return decoded.ok ? decoded.value.sources.github : assert.fail(decoded.detail);
    };
    assert.deepEqual(await source(), CONNECTED);
    await vault.write("[]");
    assert.deepEqual(await source(), { ...CONNECTED, lastReadAt: null });
  } finally {
    await started.stop();
  }
});

void test("CAI-5528: membership is stale only once its accepted read is older than the poll interval plus one sweep tick", async () => {
  const store = openStore();
  const itemId = register(store);
  await linearRefresher(store, { issues: [issue("a")] }).refresher.refreshItem(itemId);
  assert.deepEqual([1_125_000, 1_125_001].map((ms) => linearSources(store, itemId, new Date(NOW.getTime() + ms)).state), ["connected", "stale"]);
});

void test("a membership read the shared quota refuses records a failed attempt the page counts, and keeps the last good members", async () => {
  const store = openStore();
  const itemId = register(store);
  let clock = NOW;
  const quota = new LinearQuota(() => clock);
  const { refresher, calls } = linearRefresher(store, { issues: [issue("a"), issue("b")] }, undefined, () => clock, quota);
  quota.coolDown(120);
  await refresher.refreshItem(itemId);
  const unread = stored(membershipOf(store));
  assert.deepEqual([unread.latest.outcome, unread.latest.failure, calls.length], ["failed", "rate-limited", 0]);
  assert.deepEqual(linearSources(store, itemId, clock), { state: "partial", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 2 });
  clock = new Date(NOW.getTime() + 120_000);
  await refresher.refreshItem(itemId);
  assert.equal(stored(membershipOf(store)).latest.outcome, "read");
  const confirmedAt = clock.toISOString();
  clock = new Date(clock.getTime() + MINUTE);
  quota.coolDown(120);
  const sent = calls.length;
  await refresher.refreshItem(itemId);
  const refused = stored(membershipOf(store));
  assert.deepEqual([refused.latest.outcome, refused.latest.failure, calls.length - sent], ["failed", "rate-limited", 0]);
  assert.deepEqual([memberIds(refused.lastGood?.snapshot), memberIds(refused.confirmed?.snapshot ?? undefined)], [["a", "b"], ["a", "b"]]);
  assert.deepEqual(linearSources(store, itemId, clock), { state: "partial", oldestConfirmedAt: confirmedAt, lastReadAt: confirmedAt, failedOrUnread: 2 });
});

void test("a shared Linear budget refusal leaves the last-read time unchanged as coverage goes stale", async () => {
  const store = openStore();
  const itemId = register(store);
  let clock = NOW;
  const quota = new LinearQuota(() => clock);
  const { refresher, calls } = linearRefresher(store, completedSource([]), undefined, () => clock, quota);
  await refresher.refreshItem(itemId);
  const before = linearSources(store, itemId, clock);
  assert.equal(before.lastReadAt, NOW.toISOString());
  clock = new Date(NOW.getTime() + 20 * MINUTE);
  for (let count = 0; count < HOURLY_REQUEST_BUDGET; count += 1) {
    const admission = quota.admit();
    if ("spend" in admission) quota.settle(admission.spend, 1);
  }
  const sent = calls.length;
  await refresher.refreshItem(itemId);
  assert.equal(calls.length, sent);
  assert.equal(stored(store.readObservation(projectRef(), { role: "project" })).latest.failure, "hourly-request-budget");
  assert.equal(stored(membershipOf(store)).latest.failure, "hourly-request-budget");
  assert.deepEqual(linearSources(store, itemId, clock), { ...before, state: "stale", failedOrUnread: 2 });
});

void test("a link sweep the shared quota refuses records a failed attempt the page counts, and keeps the last good links", async () => {
  const store = openStore();
  const itemId = register(store);
  let clock = NOW;
  const quota = new LinearQuota(() => clock);
  const fake = fakeLinear(completedSource([done("c", X, [pr(2641)])]));
  const real = new LinearDriver({
    connectionId: "linear-work",
    connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: keyFileSource(tokenPath),
    fetchRequest: fake.fetchRequest,
    now: () => clock,
    quota,
  });
  let coolBeforeLinks = false;
  const driver: TrackerDriver = { refreshIntervalMs: real.refreshIntervalMs, readMembership: (...args) => real.readMembership(...args),
    readLinks: (...args) => {
      if (coolBeforeLinks) quota.coolDown(120);
      return real.readLinks(...args);
    } };
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => clock, schedule: steppedSchedule().schedule });
  await refresher.refreshItem(itemId);
  const [first] = linkRows(store, "c");
  assert.equal(first?.latest.outcome, "read");
  clock = new Date(NOW.getTime() + 65 * 60_000);
  coolBeforeLinks = true;
  const sent = fake.calls.length;
  await refresher.refreshItem(itemId);
  const [refused] = linkRows(store, "c");
  assert.deepEqual([refused?.latest.outcome, refused?.latest.failure], ["failed", "rate-limited"]);
  assert.deepEqual(fake.calls.slice(sent).map((call) => call.name).includes("IssueLinks"), false);
  assert.deepEqual(refused?.lastGood?.snapshot?.links.map((link) => link.prRef.externalId), ["trig-point/cairn#2641"]);
  assert.deepEqual(linearSources(store, itemId, clock), { state: "partial", oldestConfirmedAt: NOW.toISOString(), lastReadAt: clock.toISOString(), failedOrUnread: 1 });
  const at = (ms: number) => linearSources(store, itemId, new Date(NOW.getTime() + ms));
  assert.deepEqual([at(4_725_000).state, at(4_725_001)], ["partial", { state: "stale", oldestConfirmedAt: NOW.toISOString(), lastReadAt: clock.toISOString(), failedOrUnread: 1 }]);
});

void test("CAI-5426: a keel source is read on each membership interval, a failed read keeps the accepted keel, and a keel 404 leaves the merge reads running", async () => {
  const { link, poll, keel, store, itemId, page, addProject } = mergeSetup({ keelSource: KEEL_SOURCE });
  link("a", [cairnPr(1)]);
  addProject("project-2");
  const stored = () => store.readObservation(projectRef(), { role: "keel", ...KEEL_SOURCE });
  assert.deepEqual((await poll(0)).map((call) => call.numbers), [[1]]);
  assert.deepEqual(keel.asked, [KEEL_EXPRESSION], "only the item with a keel source asks");
  const accepted = stored();
  assert.ok("confirmed" in accepted);
  assert.deepEqual(accepted.confirmed?.snapshot, KEEL_SNAPSHOT);
  const shown = () => { const { selection } = page(itemId); return selection.kind === "project" ? selection.detail.keel?.tasks.length : undefined; };
  assert.equal(shown(), KEEL_SNAPSHOT.tasks.length);
  keel.reply = () => new Response("gone", { status: 404 });
  assert.deepEqual((await poll(60)).map((call) => call.numbers), [[1]], "the open PR is read again beside the failing keel");
  keel.reply = () => Response.json(keelReply(blob("# Tasks", true)));
  await poll(75);
  assert.equal(keel.asked.length, 3);
  const failedKeel = stored();
  assert.ok("latest" in failedKeel);
  assert.deepEqual([failedKeel.latest.failure, failedKeel.confirmed?.snapshot, shown()], ["keel-truncated", KEEL_SNAPSHOT, KEEL_SNAPSHOT.tasks.length]);
  assert.equal(page(itemId).sources.github.state, "partial");
});

void test("workflow refresh keeps its confirmed file when the next file is invalid", async () => {
  const run = mergeSetup({ keelSource: KEEL_SOURCE });
  const workflow = { version: 1, postMerge: { statuses: ["Awaiting deploy"], onMerge: "Awaiting deploy", onDeploy: "Done", onVerify: "Done" } };
  const reply = (text: string) => {
    const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
    Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob(text) });
    return Response.json(response);
  };
  Object.assign(run.driver, { readWorkflowTeams: () => Promise.resolve({ result: { outcome: "read", snapshot: { teams: [{ id: "team", name: "Team", states: ["Awaiting deploy", "Done"] }] },
    readAt: NOW.toISOString(), sourceChangedAt: null }, cost: { requests: 1, points: 1 } }) });
  run.keel.reply = () => reply(JSON.stringify(workflow));
  await run.poll(0);
  run.keel.reply = () => reply("{");
  await run.poll(15);
  const storedWorkflow = stored(run.store.readObservation(projectRef(), { role: "workflow", repository: KEEL_SOURCE.repository }));
  assert.equal(storedWorkflow.latest.failure, "workflow-not-json");
  assert.deepEqual(storedWorkflow.confirmed?.snapshot, workflow);
  const { selection } = run.page();
  assert.deepEqual(selection.kind === "project" && selection.detail.workflow, { statuses: ["Awaiting deploy", "Done"],
    problems: [{ kind: "read", text: ".cairn/workflow.json not read: not valid JSON" }, { kind: "status", text: ".cairn/workflow.json: onDeploy has no deploySource" }] });
});

void test("a deferred chosen workflow in the plan repository reports its read without changing the plan", async () => {
  const run = mergeSetup({ keelSource: KEEL_SOURCE, caps: { pointsSharePercent: 0.0001 } });
  run.store.setWorkflowOverride(run.itemId, { kind: "repository", repository: KEEL_SOURCE.repository });
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob('{"version":1,"postMerge":{"onMerge":"Done"}}') });
  run.keel.reply = () => Response.json(response);
  await run.poll(0);
  const before = stored(run.store.readObservation(projectRef(), { role: "keel", ...KEEL_SOURCE }));
  await run.poll(15);
  const workflow = stored(run.store.readObservation(projectRef(), { role: "workflow", repository: KEEL_SOURCE.repository }));
  const plan = stored(run.store.readObservation(projectRef(), { role: "keel", ...KEEL_SOURCE }));
  assert.deepEqual([workflow.latest.failure, workflow.confirmed?.outcome, plan.latest.sequence], ["points-budget", "read", before.latest.sequence]);
  const selection = run.page().selection;
  assert.ok(selection.kind === "project" && selection.detail.workflow?.problems.some(({ text }) => text.includes(KEEL_SOURCE.repository) && text.includes("not read")));
});

void test("a merge-only workflow checks its transition against project teams", async () => {
  const run = mergeSetup({ keelSource: KEEL_SOURCE });
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob('{"version":1,"postMerge":{"onMerge":"Done"}}') });
  run.keel.reply = () => Response.json(response);
  let reads = 0;
  Object.assign(run.driver, { readWorkflowTeams: () => {
    reads += 1;
    return Promise.resolve({ result: { outcome: "read", snapshot: { teams: [{ id: "team", name: "Team", states: [] }] }, readAt: NOW.toISOString(), sourceChangedAt: null }, cost: { requests: 1, points: 1 } });
  } });
  await run.poll(0);
  assert.equal(reads, 1);
  assert.ok(run.diagnostics.some((line) => String(line).includes("1 requests, 1 points")));
  const { selection } = run.page();
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.problems : null, [{ kind: "status", text: '.cairn/workflow.json: no status "Done" in the team' }]);
});

void test("a project without a plan uses its known repository and reports multiple repositories", async () => {
  const ambiguous = mergeSetup();
  ambiguous.link("one", ["sample/first#1"]);
  ambiguous.link("two", ["sample/second#2"]);
  await ambiguous.poll(0);
  const firstPage = ambiguous.page().selection;
  assert.equal(firstPage.kind === "project" ? firstPage.detail.workflow : null, undefined);
  const run = mergeSetup();
  run.workflow.text = '{"version":1,"postMerge":{"statuses":["Waiting"],"onMerge":"Done"}}';
  run.link("one", ["sample/first#1"]);
  await run.poll(0);
  assert.deepEqual(run.workflow.asked, ["sample/first"]);
  assert.equal(stored(run.store.readObservation(projectRef(), { role: "workflow", repository: "sample/first" })).latest.outcome, "read");
  run.link("two", ["sample/second#2"]);
  await run.poll(15);
  const problem = stored(run.store.readObservation(projectRef(), { role: "workflow", repository: null }));
  assert.equal(problem.latest.failure, "workflow-multiple-repositories");
  const { selection } = run.page();
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.problems : null, [{ kind: "read", text: ".cairn/workflow.json: pull requests in several repositories" }, { kind: "read", text: ".cairn/workflow.json: team statuses not read" }]);
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.statuses : null, ["Waiting", "Done"]);
});

void test("losing the only pull request keeps the last readable repository workflow", async () => {
  const run = mergeSetup();
  run.workflow.text = '{"version":1,"postMerge":{"onMerge":"Queued for rollout","onDeploy":"Shipped"}}';
  run.link("one", ["sample/first#1"]);
  await run.poll(0);
  run.members[0]!.prs = [];
  run.members[0]!.completedAt = new Date(NOW.getTime() + MINUTE).toISOString();
  await run.poll(15);
  const { selection } = run.page();
  assert.equal(selection.kind, "project");
  assert.deepEqual(selection.detail.workflow?.statuses, ["Queued for rollout", "Shipped"]);
  assert.ok(!run.store.listObservations("workflow", projectRef()).some(({ latest }) => latest.failure === "workflow-multiple-repositories"));

  const chosen = { kind: "repository", repository: "sample/first" } as const;
  assert.equal(run.store.setWorkflowOverride(run.itemId, chosen).kind, "saved");
  await run.poll(30);
  assert.equal(run.store.setWorkflowOverride(run.itemId, null).kind, "saved");
  assert.deepEqual(run.store.workflowSetting(run.itemId), { current: null, previous: chosen });
  await run.poll(45);
  const cleared = run.page().selection;
  assert.equal(cleared.kind, "project");
  assert.equal(cleared.detail.workflow, undefined);
  assert.equal(stored(run.store.readObservation(projectRef(), { role: "workflow", repository: chosen.repository })).confirmed?.outcome, "read");
});

void test("a moved plan link uses the workflow of the new repository", async () => {
  const run = mergeSetup({ linkedKeel: KEEL_SOURCE });
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob('{"version":1,"postMerge":{"statuses":["First"],"onMerge":"Done"}}') });
  run.keel.reply = () => Response.json(response);
  await run.poll(0);
  run.linked.current = { ...KEEL_SOURCE, repository: "sample/second" };
  Object.assign(response.data.repository, { nameWithOwner: "sample/second", workflow: blob('{"version":1,"postMerge":{"statuses":["Second"],"onMerge":"Done"}}') });
  await run.poll(15);
  const selection = run.page().selection;
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.statuses : null, ["Second", "Done"]);
});

void test("a chosen repository supplies the file and team check when the plan is elsewhere", async () => {
  const run = mergeSetup({ keelSource: KEEL_SOURCE });
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob('{"version":1,"postMerge":{"statuses":["Plan"],"onMerge":"Plan"}}') });
  run.keel.reply = () => Response.json(response);
  run.workflow.text = '{"version":1,"postMerge":{"statuses":["Chosen"],"onMerge":"Done"}}';
  const chosen = { kind: "repository", repository: "sample/chosen" } as const;
  assert.equal(run.store.setWorkflowOverride(run.itemId, chosen).kind, "saved");
  Object.assign(run.driver, { readWorkflowTeams: () => Promise.resolve({ result: { outcome: "read", snapshot: { teams: [{ id: "team", name: "Team", states: ["Chosen", "Done"] }] },
    readAt: NOW.toISOString(), sourceChangedAt: null }, cost: { requests: 1, points: 1 } }) });
  await run.poll(0);
  assert.deepEqual(run.workflow.asked, ["sample/chosen"]);
  const selection = run.page().selection;
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow : null, { statuses: ["Chosen", "Done"], problems: [], source: chosen });
  assert.equal(run.store.setWorkflowOverride(run.itemId, null).kind, "saved");
  const restored = run.page().selection;
  assert.deepEqual(restored.kind === "project" ? restored.detail.workflow?.statuses : null, ["Plan"]);
});

void test("clearing a repository choice restores a previously read pull request repository", async () => {
  const run = mergeSetup();
  run.link("one", ["sample/default#1"]);
  run.workflow.text = '{"version":1,"postMerge":{"statuses":["Default"],"onMerge":"Done"}}';
  await run.poll(0);
  const original = run.page().selection;
  assert.deepEqual(original.kind === "project" ? original.detail.workflow?.statuses : null, ["Default", "Done"]);
  assert.equal(run.store.setWorkflowOverride(run.itemId, { kind: "repository", repository: "sample/chosen" }).kind, "saved");
  run.workflow.text = '{"version":1,"postMerge":{"statuses":["Chosen"],"onMerge":"Done"}}';
  await run.poll(15);
  const chosen = run.page().selection;
  assert.deepEqual(chosen.kind === "project" ? chosen.detail.workflow?.statuses : null, ["Chosen", "Done"]);
  assert.equal(run.store.setWorkflowOverride(run.itemId, null).kind, "saved");
  const selection = run.page().selection;
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.statuses : null, ["Default", "Done"]);
});

void test("clearing a repository choice with several pull request repositories excludes an unrelated file", async () => {
  const path = storePath();
  const run = mergeSetup({ path });
  run.link("one", ["sample/first#1", "sample/second#2"]);
  run.workflow.text = '{"version":1,"postMerge":{"onMerge":"Chosen"}}';
  run.store.setWorkflowOverride(run.itemId, { kind: "repository", repository: "sample/chosen" });
  await run.poll(0);
  const chosen = run.page().selection;
  assert.deepEqual(chosen.kind === "project" ? chosen.detail.workflow?.statuses : null, ["Chosen"]);
  run.store.setWorkflowOverride(run.itemId, null);
  let teamReads = 0;
  Object.assign(run.driver, { readWorkflowTeams: () => { teamReads += 1; return Promise.resolve({ result: { outcome: "read", snapshot: { teams: [] }, readAt: NOW.toISOString(), sourceChangedAt: null }, cost: NO_COST }); } });
  await run.poll(15);
  assert.equal(teamReads, 0);
  const selection = run.page().selection;
  assert.deepEqual(selection.kind === "project" ? selection.detail.workflow?.statuses ?? [] : null, []);
  const reopened = openStore(path);
  const item = reopened.item(run.itemId)!;
  const page = buildTrackedWorkPage({ request: { directors: { scope: "all" }, project: null }, evaluatedAt: NOW.getTime(), items: [{ item, evidence: loadItemEvidence(reopened, item) }],
    startedPrReads: loadStartedPrReads(reopened, [item.projectRef]), policyFor: () => ({ derive: { refreshIntervalMs: { project: MINUTE, membership: MINUTE }, reviewStates: new Map() }, staleAfterMs: null }), neglectWindowMs: new Map(), claims: [] });
  assert.deepEqual(page.selection.kind === "project" ? page.selection.detail.workflow?.statuses ?? [] : null, []);
});

void test("a deferred chosen workflow read reports its repository before and after a successful read", async () => {
  const run = mergeSetup({ caps: { pointsSharePercent: 0.0001 } });
  run.store.setWorkflowOverride(run.itemId, { kind: "repository", repository: "sample/chosen" });
  const problems = () => { const selection = run.page().selection; return selection.kind === "project" ? selection.detail.workflow?.problems : undefined; };
  assert.ok(problems()?.some(({ text }) => text.includes("sample/chosen") && text.includes("not read")));
  run.workflow.text = '{"version":1,"postMerge":{"onMerge":"Chosen"}}';
  await run.poll(0);
  await run.poll(15);
  const read = stored(run.store.readObservation(projectRef(), { role: "workflow", repository: "sample/chosen" }));
  assert.deepEqual([read.latest.failure, read.confirmed?.outcome], ["points-budget", "read"]);
  assert.ok(problems()?.some(({ text }) => text.includes("sample/chosen") && text.includes("not read")));
});

/** A plan whose first task names a ticket no tracked project holds, and whose second waits for it. */
const OUTSIDE_PLAN = [{ task: "1.1", ticket: "PER-1" }, { task: "1.2", ticket: "CAI-1", dependsOn: ["1.1"] }];

void test("a pass asks once for the plans' tickets outside the board, again after half an hour, and an answer that changes moves the next task's link reads", async () => {
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE, status: statusGithub().status });
  run.addProject("project-2");
  run.link("1", [], X, "unstarted");
  planOf(run, [...OUTSIDE_PLAN, { task: "1.3", ticket: "NOBODY-9" }]);
  run.outside.tickets.set("PER-1", "unstarted");
  await run.pass(0);
  assert.deepEqual([run.outside.asked, planStates(run)], [[["PER-1"], ["NOBODY-9"]], ["ready", "waiting", "not-found"]], "two plans name the key; a key of no team is asked alone and last, for it may be a renamed team's");
  assert.ok(run.diagnostics.includes("Tracked work: asked linear-work for 2 plan and blocker tickets outside every tracked project: 2 answered, 0 refused, 0 failed, 2 requests, 2 points."));
  await run.pass(15);
  assert.equal(run.outside.asked.length, 2);
  run.outside.tickets.set("PER-1", "completed");
  await run.pass(30);
  assert.deepEqual([run.outside.asked.length, planStates(run), run.linksAsked], [4, ["done", "ready", "not-found"], [["1"], ["uuid-PER-1"]]], "the open outside ticket was ready");
  const asked = run.linksAsked.length;
  run.fireDue(32);
  await run.refresher.idle();
  assert.deepEqual(run.linksAsked.slice(asked), [["1"]], "the finished outside ticket is not read again");
  await run.pass(60);
  assert.equal(run.outside.asked.length, 6, "a finished one is asked again too");
  planOf(run, OUTSIDE_PLAN.slice(1).map((row) => ({ ...row, dependsOn: [] })));
  await run.pass(61);
  assert.equal(run.store.outsideTickets("linear-work").size, 0, "an entry no plan names goes");
  await run.refresher.stop();
});

void test("CAI-8033 polish: an open blocker in an untracked project, named by no plan, is asked, stored with its project, and shown on the page", async () => {
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  run.addProject("project-2");
  run.members.push({ id: "1", completedAt: X, category: "unstarted", prs: [], project: "project-1", blockers: [
    { externalId: "uuid-PER-9", identifier: "PER-9", category: "unstarted" },
    { externalId: "2", identifier: "CAI-2", category: "unstarted" },
    { externalId: "uuid-PER-8", identifier: "PER-8", category: "completed" },
  ] });
  run.members.push({ id: "2", completedAt: X, category: "unstarted", prs: [], project: "project-2" });
  planOf(run, [{ task: "1.1", ticket: "CAI-1" }]);
  run.outside.tickets.set("PER-9", "unstarted");
  run.outside.projects.set("PER-9", { projectName: "Side quest", projectUrl: "https://linear.app/cairn/project/side-quest" });
  await run.pass(0);
  const asked = run.outside.asked.flat();
  assert.ok(asked.includes("PER-9"), "the untracked blocker is asked although no plan names it");
  assert.ok(!asked.includes("PER-8") && !asked.includes("CAI-2"), "a closed blocker and a tracked project's ticket are not asked");
  const entry = run.store.outsideTickets("linear-work").get("PER-9");
  assert.deepEqual([entry?.answer?.ticket?.key, entry?.answer?.ticket?.projectName, entry?.answer?.ticket?.projectUrl],
    ["PER-9", "Side quest", "https://linear.app/cairn/project/side-quest"], "the answer is stored with its project");
  const roundTripped = decodeOutsideEntries(encodeOutsideEntries(run.store.outsideTickets("linear-work")));
  assert.deepEqual([roundTripped.get("PER-9")?.answer?.ticket?.projectName, roundTripped.get("PER-9")?.answer?.ticket?.projectUrl],
    ["Side quest", "https://linear.app/cairn/project/side-quest"], "the stored project survives a round trip");
  const built = run.page();
  assert.equal(encodeTrackedWorkPage(built).ok, true);
  const { selection } = built;
  assert.equal(selection.kind, "project");
  if (selection.kind !== "project") return;
  assert.deepEqual(selection.detail.members?.find(({ identifier }) => identifier === "CAI-1")?.blockedBy, [
    { issueRef: { connectionId: "linear-work", externalId: "uuid-PER-9" }, identifier: "PER-9", category: "unstarted", title: null, projectName: "Side quest",
      url: "https://localhost/issue/PER-9", projectUrl: "https://linear.app/cairn/project/side-quest" },
    { issueRef: { connectionId: "linear-work", externalId: "2" }, identifier: "CAI-2", category: "unstarted", title: null, projectName: null, url: null },
  ], "the page names the blocker's untracked project");
  await run.refresher.stop();
});

void test("each outside answer is stored with the start of its own request", async () => {
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  run.link("1", [], X, "unstarted");
  planOf(run, [...OUTSIDE_PLAN, { task: "1.3", ticket: "PER-2" }]);
  const later = new Date(NOW.getTime() + 5_000).toISOString();
  run.outside.askedAt.set("PER-1", NOW.toISOString()).set("PER-2", later);
  await run.pass(0);
  assert.deepEqual(["PER-1", "PER-2"].map((key) => run.store.outsideTickets("linear-work").get(key)?.answer?.readAt), [NOW.toISOString(), later]);
  await run.refresher.stop();
});

void test("a key no plan names any more hands its newer answer to the key that stays", async (context) => {
  const answered = (minutes: number, category: "unstarted" | "completed") => ({ failure: null, answer: { readAt: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
    ticket: { issueId: "uuid-9", key: "PER-9", url: "https://localhost/issue/PER-9", statusName: category, category, blockedBy: [], descriptionWait: null } } });
  // With no team list nothing is asked, so one key goes, one is filled, and the number of entries stays.
  const rows = [["with a request in that pass", ["PER-9", "PER-1"], [["PER-1"]], true], ["with no request in that pass", ["PER-9"], [], false]] as const;
  for (const [name, plan, asked, teams] of rows) await context.test(name, async () => {
    const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
    run.link("1", [], X, "unstarted");
    planOf(run, plan.map((ticket, index) => ({ ...OUTSIDE_PLAN[0]!, task: `1.${index + 1}`, ticket, dependsOn: [] })));
    if (!teams) run.outside.readTeams = () => Promise.resolve({ kind: "failed", reason: "unreachable" });
    run.store.saveOutsideTickets("linear-work", new Map([["OLD-9", answered(0, "completed")], ...teams ? [["PER-9", answered(-1, "unstarted")] as const] : []]));
    await run.pass(0);
    const entries = run.store.outsideTickets("linear-work");
    assert.deepEqual([run.outside.asked, entries.get("PER-9")?.answer?.ticket?.category, entries.has("OLD-9")], [asked, "completed", false]);
    await run.refresher.stop();
  });
});

void test("an answer keeps its own failure, never another name's", async (context) => {
  const entry = (minutes: number, failed: boolean) => ({ failure: failed ? { at: NOW.toISOString(), reason: "unreachable" } : null, answer: { readAt: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
    ticket: { issueId: "uuid-9", key: "NEW-1", url: "https://localhost/issue/NEW-1", statusName: "unstarted", category: "unstarted" as const, blockedBy: [], descriptionWait: null } } });
  const rows = [
    ["a failed older name is asked again and fails", entry(-1, true), entry(0, false), true, [null]],
    ["a failed older name with nothing asked", entry(-1, true), entry(0, false), false, [null]],
    ["the newest answer's own try failed", entry(-1, false), entry(0, true), false, ["unreachable", "unreachable"]],
  ] as const;
  for (const [title, older, newer, asks, failures] of rows) await context.test(title, async () => {
    const run = mergeSetup({ teams: ["CAI", "OLD", "NEW"], linkedKeel: KEEL_SOURCE });
    run.link("1", [], X, "unstarted");
    planOf(run, ["OLD-1", "NEW-1"].map((ticket, index) => ({ ...OUTSIDE_PLAN[0]!, task: `1.${index + 1}`, ticket, dependsOn: [] })));
    if (asks) run.outside.tickets.set("OLD-1", { reason: "unreachable" });
    else run.outside.readTeams = () => Promise.resolve({ kind: "failed", reason: "unreachable" });
    run.store.saveOutsideTickets("linear-work", new Map([["OLD-1", older], ["NEW-1", newer]]));
    for (const minutes of [0, 15]) {
      await run.pass(minutes);
      const entries = run.store.outsideTickets("linear-work");
      const read = (failures.length === 1 ? ["NEW-1"] : ["OLD-1", "NEW-1"]).map((key) => entries.get(key));
      assert.deepEqual(read.map((found) => [found?.answer?.readAt, found?.failure?.reason ?? null]), failures.map((failure) => [newer.answer.readAt, failure]));
    }
    await run.refresher.stop();
  });
});

void test("a refused or failed outside read keeps the last answer over a restart, is asked first on the next pass, and fails no project's read", async () => {
  const path = storePath();
  const first = mergeSetup({ path, teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  first.link("1", [], X, "unstarted");
  const plan = [...OUTSIDE_PLAN, { task: "1.3", ticket: "PER-0" }];
  planOf(first, plan);
  first.outside.tickets.set("PER-1", "completed").set("PER-0", "completed");
  await first.pass(0);
  first.outside.tickets.set("PER-0", { reason: "rate-limited" });
  await first.pass(30);
  assert.equal(stored(membershipOf(first.store)).latest.outcome, "read");
  await first.refresher.stop();
  openedStores.splice(openedStores.indexOf(first.store), 1);
  first.store.close();
  const next = mergeSetup({ path, teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  next.link("1", [], X, "unstarted");
  planOf(next, plan);
  const entry = next.store.outsideTickets("linear-work").get("PER-0");
  assert.deepEqual([entry?.answer?.readAt, entry?.failure?.reason, planStates(next)], [NOW.toISOString(), "rate-limited", ["done", "ready", "done"]]);
  next.outside.tickets.set("PER-1", "completed").set("PER-0", "completed");
  await next.pass(45);
  await next.pass(60);
  assert.deepEqual(next.outside.asked, [["PER-0"], ["PER-1"]], "only the refused key is due at once");
  next.outside.tickets.set("PER-0", { reason: "unreachable" });
  await next.pass(90);
  await next.pass(120);
  assert.deepEqual(next.outside.asked.slice(2), [["PER-1", "PER-0"], ["PER-0", "PER-1"]], "with both due, the failed one is asked first");
  await next.refresher.stop();
});

void test("a plan whose members were never read asks nothing and waits for no team list, and a project just added has its plan's outside tickets asked without a pass", async () => {
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  planOf(run, OUTSIDE_PLAN);
  run.membership.fail = true;
  const teams = Promise.withResolvers<void>();
  run.outside.teamsWait = teams.promise;
  let ended = false;
  const first = run.pass(0).then(() => { ended = true; });
  await until(() => ended).finally(teams.resolve);
  await first;
  assert.ok("confirmed" in run.store.readObservation(projectRef(), { role: "keel", ...KEEL_SOURCE }), "the plan itself is read");
  assert.deepEqual(run.outside.asked, []);
  run.membership.fail = false;
  run.refresher.refreshAdded(run.itemId);
  await run.refresher.idle();
  assert.deepEqual(run.outside.asked, [["PER-1", "CAI-1"]]);
  await run.refresher.stop();
});

void test("a Linear key that never comes ends the pass's wait for the team list, and the next pass still reads the projects", async (context) => {
  let newest: AbortController | undefined;
  context.mock.method(AbortSignal, "timeout", () => { newest = new AbortController(); return newest.signal; });
  // Each read of the key makes its limit just before it asks, so the newest one belongs to it.
  const keyLimits: (AbortController | undefined)[] = [];
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
  planOf(run, OUTSIDE_PLAN);
  const real = new LinearDriver({ connectionId: "linear-work", connection: { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 },
    keySource: () => { keyLimits.push(newest); return new Promise(() => {}); }, fetchRequest: () => assert.fail("nothing is sent without a key"), now: () => NOW, quota: new LinearQuota(() => NOW) });
  run.outside.readTeams = (signal) => real.readTeamKeys(signal);
  let ended = 0;
  for (const minutes of [0, 15]) {
    void run.pass(minutes).then(() => { ended += 1; });
    await until(() => { keyLimits.splice(0).forEach((limit) => limit?.abort()); return ended === minutes / 15 + 1; }).catch(() => undefined);
  }
  const projects = run.store.readObservation(projectRef(), { role: "membership" });
  assert.deepEqual([ended, "latest" in projects && projects.latest.readAt, run.outside.asked], [2, new Date(NOW.getTime() + 15 * MINUTE).toISOString(), []]);
  await run.refresher.stop();
});

void test("a hold or a stop ends an outside read with nothing stored, and a removed connection's answers go", async () => {
  for (const end of ["hold", "stop"] as const) {
    const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE });
    planOf(run, OUTSIDE_PLAN);
    const answer = Promise.withResolvers<void>();
    run.outside.wait = answer.promise;
    const pass = run.pass(0);
    await until(() => run.outside.asked.length === 1);
    const ended = end === "hold" ? run.refresher.hold("linear-work") : run.refresher.stop();
    answer.resolve();
    await Promise.all([ended, pass]);
    assert.equal(run.store.outsideTickets("linear-work").size, 0, end);
    if (end === "stop") continue;
    run.refresher.release("linear-work");
    await run.pass(1);
    assert.equal(run.store.outsideTickets("linear-work").size, 2);
    run.refresher.reconcile(new TrackerDriverRegistry(new Map()), new Map());
    assert.equal(run.store.outsideTickets("linear-work").size, 0);
    await run.refresher.stop();
  }
});

void test("CAI-6069: a wait in tasks.md reaches the page through the store and a reopen, and goes with the next read that has none", async () => {
  const path = storePath();
  const file = (waitsFor?: string) => () => Response.json(keelReply(blob(tasksFile([{ task: "1.1", ticket: null, ...(waitsFor === undefined ? {} : { waitsFor }) }]))));
  const shown = ({ page }: Pick<ReturnType<typeof mergeSetup>, "page">) => {
    const { selection } = page();
    const [task] = (selection.kind === "project" ? selection.detail.keel?.tasks : undefined) ?? assert.fail("no keel on the page");
    return [task?.state, task?.waitsFor];
  };
  const first = mergeSetup({ path, linkedKeel: KEEL_SOURCE });
  first.keel.reply = file("three green nights");
  await first.poll(0);
  assert.deepEqual(shown(first), ["waiting", "three green nights"]);
  openedStores.splice(openedStores.indexOf(first.store), 1);
  first.store.close();
  const reopened = mergeSetup({ path, linkedKeel: KEEL_SOURCE });
  assert.deepEqual(shown(reopened), ["waiting", "three green nights"]);
  reopened.keel.reply = file();
  await reopened.poll(60);
  assert.deepEqual(shown(reopened), ["ready", undefined]);
});

void test("a project tracked with no typed source records the repository its read links, once and again when it changes", async () => {
  const reported: string[] = [];
  const { poll, linked } = mergeSetup({ linkedKeel: KEEL_SOURCE, onKeelSource: (repository) => reported.push(repository) });
  await poll(0);
  await poll(60);
  linked.current = undefined;
  await poll(120);
  assert.deepEqual(reported, [KEEL_SOURCE.repository]);
  linked.current = { ...KEEL_SOURCE, repository: "octo/moved" };
  await poll(180);
  assert.deepEqual(reported, [KEEL_SOURCE.repository, "octo/moved"]);
});

const FOLLOW_INTERVAL = 8 * MINUTE;
/** Lets work already queued on the event loop run, so any action that should not happen has a chance to run. */
async function drain(): Promise<void> {
  for (let turns = 0; turns < 20; turns += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Yields to the event loop until the condition holds; a condition that never does fails the test. */
async function until(condition: () => boolean): Promise<void> {
  for (let turns = 0; !condition(); turns += 1) {
    assert.ok(turns < 1_000, "the condition never held");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** One item behind a stub driver whose reads the test steers, a stepped scheduler and a clock; no read waits on real time. */
function followSetup(options: { quota?: boolean; busy?: boolean; members?: number } = {}) {
  const busy = options.busy === true ? busyStoreSetup(storePath(), BUSY_READ, OPENED) : undefined;
  const store = busy?.store ?? openStore();
  const itemId = register(store);
  const { pending, schedule } = steppedSchedule();
  const steer = { clock: NOW, failure: undefined as string | undefined, asked: 0, hold: undefined as Promise<void> | undefined };
  const members = Array.from({ length: options.members ?? 0 }, (_, index) => present({ id: `member-${index}`, completedAt: X, category: "completed", prs: [], project: "project-1" }));
  const driver: TrackerDriver = {
    refreshIntervalMs: FOLLOW_INTERVAL,
    readMembership: async () => {
      steer.asked += 1;
      await steer.hold;
      const readAt = steer.clock.toISOString();
      const failed = { outcome: "failed", failure: steer.failure ?? "", readAt } as const;
      return steer.failure !== undefined ? { project: failed, membership: failed, cost: NO_COST } : {
        project: { outcome: "read", snapshot: { name: "Board", url: "https://linear.app/cairn/project/board" }, readAt, sourceChangedAt: null },
        membership: { outcome: "read", snapshot: { members }, readAt, sourceChangedAt: null }, cost: NO_COST };
    },
    readLinks: () => Promise.resolve(linkReads()),
  };
  const derive = { refreshIntervalMs: { project: FOLLOW_INTERVAL, membership: FOLLOW_INTERVAL }, reviewStates: new Map() };
  const quota = options.quota === true ? new LinearQuota(() => steer.clock) : undefined;
  const refresher = new TrackedWorkRefresher({ store, policies: new Map([["linear-work", { derive, staleAfterMs: null }]]), registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])),
    now: () => steer.clock, schedule, ...quota === undefined ? {} : { quota } });
  /** Moves the clock, fires the timer armed for this delay, and waits for the work it started. */
  const fire = async (minutes: number, delayMs: number) => {
    steer.clock = new Date(NOW.getTime() + minutes * MINUTE);
    const index = pending.findLastIndex((entry) => entry.delayMs === delayMs);
    assert.notEqual(index, -1, `no timer is armed for ${delayMs} ms`);
    pending.splice(index, 1)[0]?.callback();
    await refresher.idle();
  };
  return { store, itemId, refresher, steer, quota, holder: busy?.holder, fire, delays: () => pending.map((entry) => entry.delayMs).sort((left, right) => left - right) };
}
const POLL = FOLLOW_INTERVAL;
const SWEEP = FOLLOW_INTERVAL / 4;

void test("a transient project failure is read again an eighth of an interval later, before the poll, and the poll then reads once more", async () => {
  const { refresher, store, steer, fire, delays } = followSetup();
  steer.failure = "unreachable";
  await refresher.start();
  assert.deepEqual(delays(), [60_000, SWEEP, POLL]);
  steer.failure = undefined;
  await fire(1, 60_000);
  assert.deepEqual([steer.asked, stored(membershipOf(store)).latest.outcome, stored(store.readObservation(projectRef(), { role: "project" })).latest.outcome], [2, "read", "read"]);
  assert.deepEqual(delays(), [SWEEP, POLL]);
  await fire(8, POLL);
  assert.equal(steer.asked, 3);
  await refresher.stop();
});

void test("a membership read skipped at begin leaves its row older than the interval, and the sweep alone finds it stale and reads it again", async () => {
  const { refresher, store, steer, holder, fire, delays } = followSetup({ busy: true });
  assert.ok(holder !== undefined);
  await refresher.start();
  holder.exec("BEGIN IMMEDIATE");
  await fire(7, POLL);
  holder.exec("ROLLBACK");
  assert.deepEqual([steer.asked, delays()], [1, [SWEEP, POLL]], "the skipped poll read nothing, and the row is not yet stale when it evaluates");
  await fire(9, SWEEP);
  assert.deepEqual([steer.asked, stored(membershipOf(store)).latest.readAt, delays()], [2, new Date(NOW.getTime() + 9 * MINUTE).toISOString(), [SWEEP, POLL]]);
  await refresher.stop();
});

void test("CAI-5691: after a poll lost to a busy store, the sweep reads again once the lock is gone and the page count clears", async () => {
  const { refresher, store, steer, holder, fire } = followSetup({ busy: true });
  assert.ok(holder !== undefined);
  await refresher.start();
  holder.exec("BEGIN IMMEDIATE");
  await fire(7, POLL);
  holder.exec("ROLLBACK");
  const counted = (minutes: number) => routeSources(store, new Date(NOW.getTime() + minutes * MINUTE)).linear.failedOrUnread;
  assert.equal(counted(7), 2);
  await fire(9, SWEEP);
  assert.deepEqual([steer.asked, counted(9)], [2, 0]);
  await refresher.stop();
});

void test("a sweep that fires mid-pass starts no follow-up for an item the pass has not reached, and the pass reads that item once", async () => {
  const { refresher, store, steer, fire, delays } = followSetup();
  register(store, projectRef("linear-work", "project-2"));
  steer.failure = "unreachable";
  await refresher.start();
  steer.failure = undefined;
  let release = () => {};
  steer.hold = new Promise<void>((resolve) => { release = resolve; });
  const polling = fire(8, POLL);
  await until(() => steer.asked === 3);
  const sweeping = fire(8, SWEEP);
  await until(() => delays().includes(SWEEP));
  await drain();
  assert.equal(steer.asked, 3, "the sweep started nothing");
  release();
  await Promise.all([polling, sweeping]);
  assert.deepEqual([steer.asked, delays()], [4, [SWEEP, POLL]]);
  await refresher.stop();
});

void test("a sweep that finds the poll overdue starts the poll once, which reads even a failure no follow-up would repeat", async () => {
  const { refresher, steer, fire, delays } = followSetup();
  steer.failure = "rate-limited";
  await refresher.start();
  await fire(9, SWEEP);
  assert.deepEqual([steer.asked, delays()], [2, [SWEEP, POLL]]);
  await refresher.stop();
});

void test("a failure the allowlist does not name waits for the poll", async () => {
  for (const failure of ["rate-limited", "hourly-request-budget", "hourly-points-budget", "request-budget", "points-budget-2000000", "http-401", "http-429", "credential-unreadable", "connection-unknown", "aborted", "a failure nobody listed"]) {
    const { refresher, steer, delays } = followSetup();
    steer.failure = failure;
    await refresher.start();
    assert.deepEqual([failure, steer.asked, delays()], [failure, 1, [SWEEP, POLL]]);
    await refresher.stop();
  }
});

void test("an item gets three follow-ups between polls at an eighth, a quarter and a half of the interval, and only a poll resets the count", async () => {
  const { refresher, steer, fire, delays } = followSetup();
  steer.failure = "http-503";
  await refresher.start();
  await fire(1, 60_000);
  assert.deepEqual(delays(), [120_000, 120_000, POLL], "the sweep and the second follow-up");
  await fire(3, 120_000);
  assert.deepEqual(delays(), [SWEEP, 240_000, POLL]);
  await fire(7, 240_000);
  assert.deepEqual([steer.asked, delays()], [4, [SWEEP, POLL]]);
  await fire(8, POLL);
  assert.deepEqual([steer.asked, delays().includes(240_000)], [5, true]);
  await refresher.stop();
});

void test("a follow-up read in flight makes the poll wait for it, then the poll reads", async () => {
  const { refresher, steer, fire, delays } = followSetup();
  steer.failure = "unreachable";
  await refresher.start();
  steer.failure = undefined;
  let release = () => {};
  steer.hold = new Promise<void>((resolve) => { release = resolve; });
  const following = fire(1, 60_000);
  await until(() => steer.asked === 2);
  const polling = fire(8, POLL);
  await until(() => delays().includes(POLL));
  assert.equal(steer.asked, 2, "the follow-up is reading and the poll has not read yet");
  release();
  await Promise.all([following, polling]);
  assert.equal(steer.asked, 3);
  await refresher.stop();
});

void test("an item removed during a follow-up read gets no write and leaves no timer", async () => {
  const { refresher, store, itemId, steer, fire, delays } = followSetup();
  steer.failure = "unreachable";
  await refresher.start();
  steer.failure = undefined;
  let release = () => {};
  steer.hold = new Promise<void>((resolve) => { release = resolve; });
  const following = fire(1, 60_000);
  await until(() => steer.asked === 2);
  removeLikeTheRoute(store, refresher, itemId);
  release();
  await following;
  assert.deepEqual([store.item(itemId), store.listObservations("membership", projectRef()).length, delays()], [undefined, 0, [SWEEP, POLL]]);
  await refresher.stop();
});

/** Spends the shared hour down to where a follow-up's reserve no longer fits. */
function exhaustHour(quota: LinearQuota | undefined): void {
  assert.ok(quota !== undefined);
  for (let sent = 0; sent < 1_001; sent += 1) {
    const admission = quota.admit();
    if ("spend" in admission) quota.settle(admission.spend, 1);
  }
}

void test("a follow-up the shared Linear hour has no room for is written failed with that limit on both rows and sends nothing", async () => {
  const { refresher, store, steer, quota, fire, delays } = followSetup({ quota: true });
  exhaustHour(quota);
  steer.failure = "unreachable";
  await refresher.start();
  await fire(1, 60_000);
  const rows = [store.readObservation(projectRef(), { role: "project" }), membershipOf(store)].map((row) => stored(row).latest.failure);
  assert.deepEqual([steer.asked, rows, delays()], [1, ["hourly-request-budget", "hourly-request-budget"], [SWEEP, POLL]]);
  await refresher.stop();
});

/** A stored webhook signal for one project, as the receiver writes it. */
function signalStore(now: () => Date) {
  const signals = WebhookStore.open(storePath());
  openedSignals.push(signals);
  const signal = (externalId = "project-1", forcedIssueIds: readonly string[] = [], connectionId = "linear-work") => {
    const id = randomUUID();
    assert.equal(signals.accept({ sender: "linear", eventKey: id, deliveryId: id, sentAt: now().getTime(), hints: [{ projectRef: projectRef(connectionId, externalId), forcedIssueIds }] }, now().getTime()), "accepted");
  };
  return { signals, signal, waiting: () => signals.pending().map(({ projectRef: { externalId } }) => externalId) };
}

/** Projects behind a stub driver that spends the real shared budget, with real stores and one clock that every timer steps. */
function signalSetup(options: { projects?: number; requests?: number } = {}) {
  const intervalMs = 10 * MINUTE;
  const requests = options.requests ?? 4;
  const steer = { clock: NOW, failure: undefined as string | undefined, wait: undefined as Promise<void> | undefined };
  const now = () => steer.clock;
  const store = openStore();
  for (let index = 1; index <= (options.projects ?? 1); index += 1) register(store, projectRef("linear-work", `project-${index}`));
  const quota = new LinearQuota(now);
  /** False when the hour refused one of the sends. */
  const spend = (sends: number) => Array.from({ length: sends }, () => {
    const admission = quota.admit();
    if ("spend" in admission) quota.settle(admission.spend, 1);
    return "spend" in admission;
  }).every(Boolean);
  const reads: string[] = [];
  const diagnostics: string[] = [];
  const driver: TrackerDriver = {
    refreshIntervalMs: intervalMs,
    readMembership: async (projectId) => {
      reads.push(`${projectId} at ${(steer.clock.getTime() - NOW.getTime()) / MINUTE}`);
      const failure = spend(requests) ? steer.failure : "hourly-request-budget";
      await steer.wait;
      const readAt = steer.clock.toISOString();
      const failed = { outcome: "failed", failure: failure ?? "", readAt } as const;
      return { cost: { requests, points: requests }, ...failure !== undefined ? { project: failed, membership: failed } : {
        project: { outcome: "read", snapshot: BUSY_READ.project, readAt, sourceChangedAt: null },
        membership: { outcome: "read", snapshot: { members: [] }, readAt, sourceChangedAt: null } } };
    },
    readLinks: () => Promise.resolve(linkReads()),
    readInitiative: () => assert.fail("no initiative is tracked"),
  };
  const derive = { refreshIntervalMs: { project: intervalMs, membership: intervalMs }, reviewStates: new Map() };
  const { pending, schedule } = steppedSchedule(() => steer.clock.getTime());
  const refresher = new TrackedWorkRefresher({ store, policies: new Map([["linear-work", { derive, staleAfterMs: null }]]), registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])),
    now, schedule, quota, diagnostics: (message) => diagnostics.push(String(message)) });
  const stored = signalStore(now);
  const tell = () => refresher.readSignals(stored.signals);
  /** Fires every timer due up to that minute in order, each at its own time, without waiting for a held read. */
  const runTo = async (minute: number, settled: () => Promise<void> = () => refresher.idle()) => {
    const until = NOW.getTime() + minute * MINUTE;
    for (let next = pending.toSorted((left, right) => left.dueAt - right.dueAt)[0]; next !== undefined && next.dueAt <= until; next = pending.toSorted((left, right) => left.dueAt - right.dueAt)[0]) {
      pending.splice(pending.indexOf(next), 1);
      steer.clock = new Date(Math.max(steer.clock.getTime(), next.dueAt));
      next.callback();
      await settled();
    }
    steer.clock = new Date(until);
  };
  /** The reads since the last call. */
  const taken = () => reads.splice(0);
  return { ...stored, store, steer, pending, spend, refresher, tell, runTo, taken, diagnostics, signal: (...named: Parameters<typeof stored.signal>) => { stored.signal(...named); tell(); } };
}

void test("a signal starts one read of its project alone, and one that arrives during that read gives exactly one more", async () => {
  const { refresher, steer, signal, waiting, runTo, taken, diagnostics } = signalSetup({ projects: 2 });
  await refresher.start();
  taken();
  const reply = Promise.withResolvers<void>();
  steer.wait = reply.promise;
  signal();
  await runTo(1, drain);
  signal();
  signal();
  await runTo(2, drain);
  assert.deepEqual([taken(), waiting()], [["project-1 at 0"], ["project-1"]]);
  reply.resolve();
  await refresher.idle();
  assert.deepEqual(waiting(), ["project-1"], "the accepted read began before the later signals");
  await runTo(9);
  assert.deepEqual([taken(), waiting()], [["project-1 at 3"], []]);
  assert.equal(diagnostics.filter((line) => line === "Tracked work: read linear-work/project-1: read, 4 requests, 4 points, started by a webhook signal.").length, 2);
  await refresher.stop();
});

void test("signalled projects are read one after the other, 15 seconds apart for each request, and one signalled again goes behind those that wait", async () => {
  const { refresher, steer, signal, waiting, runTo, taken } = signalSetup({ projects: 3 });
  await refresher.start();
  taken();
  const reply = Promise.withResolvers<void>();
  steer.wait = reply.promise;
  signal("project-3");
  signal("project-1");
  await runTo(0, drain);
  signal("project-2");
  signal("project-3");
  reply.resolve();
  await refresher.idle();
  await runTo(9);
  assert.deepEqual([taken(), waiting()], [["project-3 at 0", "project-1 at 1", "project-2 at 2", "project-3 at 3"], []]);
  await refresher.stop();
});

void test("with a signal always waiting for every project, on the measured load of 720 poll requests an hour, no poll is refused", async () => {
  const { refresher, store, signal, waiting, runTo, taken } = signalSetup({ projects: 3, requests: 40 });
  await refresher.start();
  taken();
  const refused: string[] = [];
  let reads = 0;
  for (let minute = 1; minute <= 75; minute += 1) {
    await runTo(minute);
    reads += taken().length;
    for (const { projectRef: ref } of store.listItems()) {
      if (stored(membershipOf(store, ref)).latest.failure !== null) refused.push(`${ref.externalId} at ${minute}`);
      if (!waiting().includes(ref.externalId)) signal(ref.externalId);
    }
  }
  assert.deepEqual(refused, []);
  const early = reads - 3 * 7;
  assert.ok(early >= 5 && early <= 8, `${early} early reads, one each ten minutes`);
  await refresher.stop();
});

void test("with no room in the shared hour a signal sends and writes nothing, and it is served once the hour has room", async () => {
  const { refresher, store, spend, signal, waiting, runTo, taken } = signalSetup({ requests: 1 });
  await refresher.start();
  spend(1_000);
  await runTo(51);
  taken();
  const before = stored(membershipOf(store)).latest;
  signal();
  await runTo(59);
  assert.deepEqual([taken(), waiting(), stored(membershipOf(store)).latest], [[], ["project-1"], before]);
  await runTo(69);
  assert.deepEqual([taken().length, waiting()], [1, []]);
  await refresher.stop();
});

void test("a failed read keeps its signal and is not asked again until a new signal or the next poll", async () => {
  const { refresher, steer, signal, waiting, runTo, taken } = signalSetup();
  await refresher.start();
  taken();
  steer.failure = "http-401";
  signal();
  await runTo(5);
  assert.deepEqual([taken(), waiting()], [["project-1 at 0"], ["project-1"]]);
  signal();
  await runTo(9);
  assert.deepEqual([taken(), waiting()], [["project-1 at 5"], ["project-1"]]);
  await runTo(19);
  assert.deepEqual([taken(), waiting()], [["project-1 at 10", "project-1 at 10"], ["project-1"]], "the failed poll allows one more");
  steer.failure = undefined;
  await runTo(29);
  assert.deepEqual([taken(), waiting()], [["project-1 at 20"], []], "the accepted poll serves the signal itself");
  await refresher.stop();
});

void test("a poll that is due runs before a waiting signal", async () => {
  const { refresher, steer, signal, waiting, runTo, taken, pending } = signalSetup({ projects: 2 });
  await refresher.start();
  taken();
  steer.clock = new Date(NOW.getTime() + 11 * MINUTE);
  signal("project-2");
  // The machine slept past the poll, and the timer armed last fires first.
  pending.pop()!.callback();
  await refresher.idle();
  await runTo(12);
  assert.deepEqual([taken().sort(), waiting()], [["project-1 at 11", "project-2 at 11"], []]);
  await refresher.stop();
});

void test("a hold and a stop end a signal's read and keep the signal, a held, untracked or unknown project starts none, and a restart reads what waits", async () => {
  const { refresher, store, steer, signals, signal, tell, waiting, runTo, taken } = signalSetup();
  signal();
  signal("project-untracked");
  register(store, projectRef("gone-work", "project-gone"));
  signal("project-gone", [], "gone-work");
  const left = ["project-untracked", "project-gone"];
  await refresher.start();
  await runTo(1);
  assert.deepEqual([taken(), waiting()], [["project-1 at 0"], left], "the startup poll serves what waited");
  const reply = Promise.withResolvers<void>();
  steer.wait = reply.promise;
  signal();
  await runTo(2, drain);
  const held = refresher.hold("linear-work");
  reply.resolve();
  await held;
  signal();
  await runTo(4);
  assert.deepEqual([taken(), waiting()], [["project-1 at 1"], [...left, "project-1"]]);
  refresher.release("linear-work");
  const last = Promise.withResolvers<void>();
  steer.wait = last.promise;
  await runTo(6, drain);
  assert.deepEqual(taken(), ["project-1 at 5"], "the sweep starts it after the release");
  refresher.readSignals(undefined);
  const stopped = refresher.stop();
  last.resolve();
  await stopped;
  tell();
  await runTo(30);
  assert.deepEqual([taken(), signals.pending().length], [[], 3]);
});

void test("a signal reads the links and blockers of the finished tickets it names, and of no other", async () => {
  const store = openStore();
  register(store);
  let clock = NOW;
  const { pending, schedule } = steppedSchedule(() => clock.getTime());
  const blocked = (id: string) => [issue(id, "completed", { completedAt: X }), { attachments: [pr(1)], relations: [{ type: "blocks", issue: { id: "outside", identifier: "CAI-9", state: { type: "started", name: "Started" } } }] }] as const;
  const { refresher, calls } = linearRefresher(store, completedSource([blocked("a"), blocked("b")]), schedule, () => clock);
  const { signals, signal, waiting } = signalStore(() => clock);
  await refresher.start();
  clock = new Date(NOW.getTime() + 5 * MINUTE);
  signal("project-1", ["b"]);
  const sent = calls.length;
  refresher.readSignals(signals);
  pending.pop()!.callback();
  await refresher.idle();
  assert.deepEqual([askedIds(calls.slice(sent), "IssueLinks"), askedIds(calls.slice(sent), "IssueBlockerPages"), waiting()], [["b"], ["b"], []]);
  await refresher.stop();
});

void test("a started ticket's new pull request link shows after a signal that names it, which reads no plan file, closed pull request or merge", async () => {
  let statuses = 0;
  const run = mergeSetup({ linkedKeel: KEEL_SOURCE, status: () => { statuses += 1; return Promise.resolve(statusReply("PENDING", false, "a".repeat(40), "CLOSED")); } });
  const { signals, signal, waiting } = signalStore(() => NOW);
  run.link("active", [cairnPr(1)], X, "started");
  run.link("finished", [cairnPr(2)]);
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  const spent = () => [run.keel.asked.length, run.calls.length, statuses];
  const before = spent();
  run.members[0]!.prs.push(cairnPr(3));
  signal("project-1", ["active"]);
  run.quota.coolDown(60);
  run.refresher.readSignals(signals);
  await run.refresher.idle();
  assert.deepEqual([run.linksAsked.length, waiting()], [2, ["project-1"]], "nothing is asked while Linear's limit holds");
  run.delayReply(MINUTE);
  run.refresher.readSignals(signals);
  run.fireDue(3);
  await run.refresher.idle();
  const links = stored(run.store.readObservation({ connectionId: "linear-work", externalId: "active" }, { role: "open-links" }));
  assert.deepEqual(links.confirmed?.snapshot?.links.map(({ prRef }) => prRef.externalId), [cairnPr(1), cairnPr(3)]);
  assert.deepEqual([run.linksAsked.at(-1), spent(), waiting()], [["active"], before, []]);
  await run.poll(15);
  assert.deepEqual(spent(), [before[0]! + 1, before[1]!, before[2]! + 1], "a poll asks the plan file and the closed pull request again");
  await run.refresher.stop();
});

void test("CAI-7389: a signalled read reads the plan too only when it would leave it more than the limit behind the tickets", async () => {
  const run = mergeSetup({ linkedKeel: KEEL_SOURCE, intervalMs: 60 * MINUTE, status: () => Promise.resolve(statusReply("PENDING", false, "a".repeat(40), "CLOSED")) });
  const { signals, signal, waiting } = signalStore(() => NOW);
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  const planReads = run.keel.asked.length;
  const signalledAt = async (minute: number) => {
    signal("project-1", ["active"]);
    run.fireDue(minute - 1);
    await run.refresher.idle();
    run.refresher.readSignals(signals);
    run.fireDue(minute);
    await run.refresher.idle();
    assert.deepEqual(waiting(), [], `the signal at minute ${minute} was served`);
    return run.keel.asked.length - planReads;
  };
  assert.equal(await signalledAt(15), 0, "the plan is young enough");
  assert.equal(await signalledAt(16), 1, "the plan would be too far behind");
  await run.refresher.stop();
});

void test("CAI-7389: a slow plan read after a signal does not hold up the next one", async () => {
  const run = mergeSetup({ linkedKeel: KEEL_SOURCE, intervalMs: 60 * MINUTE, status: () => Promise.resolve(statusReply("PENDING", false, "a".repeat(40), "CLOSED")) });
  const { signals, signal, waiting } = signalStore(() => NOW);
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  const planReads = run.keel.asked.length;
  const held = Promise.withResolvers<Response>();
  run.keel.reply = () => held.promise as unknown as Response;
  /** True once the signal is settled; the held plan read keeps the refresher from ever being idle. */
  const served = async (minute: number) => {
    signal("project-1", ["active"]);
    run.fireDue(minute - 1);
    run.refresher.readSignals(signals);
    // A timer armed while another one runs is due at once, so each turn fires again.
    for (let turn = 0; turn < 200 && waiting().length > 0; turn += 1) {
      run.fireDue(minute);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return waiting().length === 0;
  };
  assert.equal(await served(16), true, "the first signal");
  assert.equal(await served(20), true, "the next signal, while the plan is still being read");
  held.resolve(Response.json(keelReply(blob())));
  run.keel.reply = () => Response.json(keelReply(blob()));
  await run.refresher.idle();
  assert.equal(run.keel.asked.length - planReads, 1, "one plan read at a time");
  await run.refresher.stop();
});

void test("CAI-7389: a follow-up that reads the tickets again reads a plan they left behind", async () => {
  const run = mergeSetup({ linkedKeel: KEEL_SOURCE, intervalMs: 16 * MINUTE });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.membership.fail = true;
  run.keel.reply = () => new Response(null, { status: 503 });
  await run.poll(16);
  run.membership.fail = false;
  run.keel.reply = () => Response.json(keelReply(blob()));
  const planReads = run.keel.asked.length;
  run.fireDue(18);
  await run.refresher.idle();
  assert.equal(run.keel.asked.length - planReads, 1);
  await run.refresher.stop();
});

void test("a named ticket's links refused for budget keep the signal, and links Linear answered with an error do not", async () => {
  for (const [reason, left] of [["rate-limited", ["project-1"]], ["unreachable", []]] as const) {
    const run = mergeSetup({ status: () => Promise.resolve(statusReply("PENDING")) });
    const { signals, signal, waiting } = signalStore(() => NOW);
    run.link("active", [], X, "started");
    await run.poll(0);
    run.delayReply(1);
    run.linkFailure.reason = reason;
    signal("project-1", ["active"]);
    run.refresher.readSignals(signals);
    run.fireDue(1);
    await run.refresher.idle();
    assert.deepEqual([run.linksAsked, waiting()], [[["active"], ["active"]], left], reason);
    await run.refresher.stop();
  }
});

void test("an open PR refused for the send budget is written failed, keeps its confirmed read, and still ranks before a never-read PR", async () => {
  const { link, poll, rows, calls, refresher } = mergeSetup({ intervalMs: 30_000, caps: { aliasesPerCall: 1 } });
  link("a", [cairnPr(1)], "2026-12-03T00:00:00.000Z");
  link("b", [cairnPr(2)]);
  assert.deepEqual((await poll(0)).map((call) => call.numbers), [[1]]);
  assert.deepEqual([rows(cairnPr(2))[0]?.latest.failure, rows(cairnPr(2))[0]?.confirmed], ["request-budget", null]);
  assert.deepEqual((await poll(1)).map((call) => call.numbers), [[2]]);
  assert.deepEqual((await poll(61)).map((call) => call.numbers), [[1]]);
  const [refused] = rows(cairnPr(2));
  assert.deepEqual([refused?.latest.failure, refused?.confirmed?.outcome, refused?.lastGood === null], ["request-budget", "read", false]);
  link("c", [cairnPr(3)]);
  assert.deepEqual((await poll(62)).map((call) => call.numbers), [[2]], "the refused open PR still ranks before the never-read one");
  assert.equal(calls.length, 4);
  await refresher.stop();
});

/** Two members share a merged PR, then one member's scope is read as closed, so the evaluator asks for the PR again; `failedAfter` adds a failed attempt on that scope. */
async function disagreeingScopes(failedAfter = false) {
  const setup = mergeSetup();
  setup.link("a", [cairnPr(1)]);
  setup.link("b", [cairnPr(1)]);
  setup.states.set(cairnPr(1), "merged");
  await setup.poll(0);
  const second = setup.rows(cairnPr(1)).find((row) => row.scope.memberRef.externalId === "b");
  assert.ok(second !== undefined);
  const prRef = { connectionId: "github-work", externalId: cairnPr(1) };
  const begun = setup.store.beginRefresh(prRef, second.scope, NOW.toISOString());
  assert.equal(begun.kind, "begun");
  if (begun.kind === "begun") setup.store.commitRefresh(begun.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null,
    snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "closed-unmerged" } });
  const failedAttempt = failedAfter ? setup.store.beginRefresh(prRef, second.scope, NOW.toISOString()) : undefined;
  if (failedAttempt?.kind === "begun") setup.store.commitRefresh(failedAttempt.ticket, { outcome: "failed", failure: "http-500", readAt: NOW.toISOString() });
  await setup.refresher.refreshItem(setup.itemId);
  return setup;
}

void test("a merge stored without the PR's own last commit is never asked for again, whatever GitHub now answers under its number", async () => {
  // A repository made anew under its old name answers an old number with another pull request, or with none.
  for (const answer of ["merged", "missing"] as const) {
    const run = mergeSetup();
    run.link("a", [cairnPr(1)]);
    run.states.set(cairnPr(1), "merged");
    await run.poll(0);
    const [row] = run.rows(cairnPr(1));
    assert.ok(row !== undefined);
    const begun = run.store.beginRefresh({ connectionId: "github-work", externalId: cairnPr(1) }, row.scope, NOW.toISOString());
    assert.ok(begun.kind === "begun");
    run.store.commitRefresh(begun.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: MERGED_AT.replace("Z", ".000Z"),
      snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "merged", deliveredRevision: "b".repeat(40) } });
    const stored = JSON.stringify(run.rows(cairnPr(1)));
    const sent = run.calls.length;
    run.states.set(cairnPr(1), answer);
    await run.poll(120);
    await run.pass(121);
    run.fireDue(240);
    await run.refresher.idle();
    assert.deepEqual(run.calls.slice(sent).flatMap((call) => call.numbers), [], answer);
    assert.equal(JSON.stringify(run.rows(cairnPr(1))), stored, answer);
    await run.refresher.stop();
  }
});

void test("scopes that read a PR as merged and as closed are read again with one send for the PR, and the board settles", async () => {
  const { wake, state, pending, refresher } = await disagreeingScopes();
  assert.equal(state().state, "in-review");
  assert.deepEqual((await wake(2)).map((call) => call.numbers), [[1]]);
  assert.deepEqual([state().state, pending.length], ["done", 0]);
  await refresher.stop();
});

void test("a PR is never read again before the poll once its owner's points window has reset, since that send would be the probe", async () => {
  const { wake, state, pending, refresher } = await disagreeingScopes();
  assert.deepEqual((await wake(65)).map((call) => call.numbers), []);
  assert.deepEqual([state().state, pending.length], ["in-review", 0]);
  await refresher.stop();
});

void test("a healthy poll arms no follow-up, so it costs no request beyond its own from Linear or GitHub, even with a sweep mid-pass", async () => {
  const { refresher, store, steer, fire, delays } = followSetup();
  register(store, projectRef("linear-work", "project-2"));
  let release = () => {};
  steer.hold = new Promise<void>((resolve) => { release = resolve; });
  const passing = refresher.start();
  await until(() => steer.asked === 1);
  const sweeping = fire(1, SWEEP);
  await until(() => delays().includes(SWEEP));
  await drain();
  release();
  await Promise.all([passing, sweeping]);
  assert.deepEqual([steer.asked, delays()], [2, [SWEEP, POLL]]);
  await refresher.stop();
  const github = mergeSetup();
  github.states.set(cairnPr(1), "merged");
  github.link("a", [cairnPr(1)]);
  github.link("b", [cairnPr(2)]);
  assert.deepEqual([(await github.poll(0)).map((call) => call.numbers.toSorted()), github.pending.length], [[[1, 2]], 0]);
  await github.refresher.stop();
});

void test("a failed links read is read again before the poll, and the PR it names waits for the poll while no points window is known", async () => {
  const { link, poll, wake, linkFailure, store, calls, pending, refresher } = mergeSetup();
  link("a", [cairnPr(1)]);
  linkFailure.reason = "unreachable";
  await poll(0);
  assert.deepEqual([stored(linkRows(store, "a")[0]!).latest.outcome, pending.length], ["failed", 1]);
  linkFailure.reason = undefined;
  assert.deepEqual([(await wake(2)).length, linkRows(store, "a")[0]?.latest.outcome, pending.length], [0, "read", 1]);
  assert.deepEqual([(await wake(3)).length, pending.length, calls.length], [0, 0, 0]);
  assert.deepEqual((await poll(15)).map((call) => call.numbers), [[1]]);
  await refresher.stop();
});

void test("a links follow-up reads at most one batch of members, so it stays one budgeted read", async () => {
  const { link, poll, wake, linkFailure, store, refresher } = mergeSetup();
  const ids = Array.from({ length: 27 }, (_, index) => `member-${index}`);
  for (const id of ids) link(id, []);
  linkFailure.reason = "unreachable";
  await poll(0);
  linkFailure.reason = undefined;
  await wake(2);
  const outcomes = ids.map((id) => linkRows(store, id)[0]?.latest.outcome);
  assert.deepEqual([outcomes.filter((outcome) => outcome === "read").length, outcomes.filter((outcome) => outcome === "failed").length], [25, 2]);
  await refresher.stop();
});

void test("a refused links follow-up charges and writes twenty-five members at a time, so twenty-seven members are refused across two steps", async () => {
  const { refresher, store, steer, quota, fire, delays } = followSetup({ quota: true, members: 27 });
  exhaustHour(quota);
  await refresher.start();
  await fire(1, 60_000);
  await fire(1, 0);
  const failures = Array.from({ length: 27 }, (_, index) => stored(linkRows(store, `member-${index}`)[0]!).latest.failure);
  assert.deepEqual([steer.asked, failures, delays()], [1, Array.from({ length: 27 }, () => "hourly-request-budget"), [SWEEP, POLL]]);
  await refresher.stop();
});

void test("a PR refused for the send budget keeps its failed send as the last attempt", async () => {
  const { link, poll, failing, rows, refresher } = mergeSetup({ intervalMs: 30_000, caps: { aliasesPerCall: 1 } });
  link("a", [cairnPr(1)], "2026-12-03T00:00:00.000Z");
  link("b", [cairnPr(2)]);
  await poll(0);
  failing.add("trig-point");
  await poll(1);
  failing.delete("trig-point");
  assert.equal(rows(cairnPr(2))[0]?.latest.failure, "http-500");
  assert.deepEqual((await poll(61)).map((call) => call.numbers), [[1]]);
  assert.equal(rows(cairnPr(2))[0]?.latest.failure, "http-500", "the refusal did not replace the failed send");
  await refresher.stop();
});

void test("a sent rate limit stays a PR's last attempt through a cooldown refusal, so the PR does not outrank a newly linked one", async () => {
  const { link, poll, limited, rows, refresher } = mergeSetup({ intervalMs: 30_000, caps: { aliasesPerCall: 1 } });
  link("a", [cairnPr(1)], "2026-12-04T00:00:00.000Z");
  limited.add("trig-point");
  await poll(0);
  limited.delete("trig-point");
  link("b", [cairnPr(2)]);
  await poll(1);
  assert.equal(rows(cairnPr(1))[0]?.latest.failure, "rate-limited-sent");
  assert.deepEqual((await poll(41)).map((call) => call.numbers), [[2]]);
  await refresher.stop();
});

/** Two PRs of one owner and one send each: the newer is sent first, so the older is the one refused. */
async function refusedPr(options: Parameters<typeof mergeSetup>[0], rateLimited = false) {
  const { link, poll, limited, rows, refresher } = mergeSetup(options);
  link("a", [cairnPr(1)], "2026-12-04T00:00:00.000Z");
  link("b", [cairnPr(2)]);
  if (rateLimited) limited.add("trig-point");
  await poll(0);
  await refresher.stop();
  return rows(cairnPr(2))[0]?.latest.failure;
}

const mergeRetryCases: readonly (readonly [string, () => Promise<unknown>, unknown])[] = [
  ["a stored failure the list does not name arms no follow-up for a merge request", async () => {
    const { link, poll, failing, pending, refresher } = mergeSetup();
    link("a", [cairnPr(1)]);
    await poll(0);
    failing.add("trig-point");
    await poll(53);
    const armed = pending.length;
    await refresher.stop();
    return armed;
  }, 0],
  ["a failed scope of a PR the evaluator names is read with the PR", async () => {
    const { wake, state, refresher } = await disagreeingScopes(true);
    const sends = (await wake(2)).map((call) => call.numbers);
    await refresher.stop();
    return [sends, state().state];
  }, [[[1]], "done"]],
  ["a send refused for the request budget is written failed", () => refusedPr({ intervalMs: 30_000, caps: { aliasesPerCall: 1 } }), "request-budget"],
  ["a send refused for the points budget is written failed", () => refusedPr({ caps: { aliasesPerCall: 1, pointsSharePercent: 0.0001 } }), "points-budget"],
  ["a send refused for the cooldown is written failed", () => refusedPr({ caps: { aliasesPerCall: 1 } }, true), "rate-limited"],
];

void test("a merge request follows the retry list, a failed scope is read with its PR, and each refusal reason is written failed", async () => {
  for (const [name, run, expected] of mergeRetryCases) assert.deepEqual(await run(), expected, name);
});

void test("CAI-5729: the Keel link on the project read sets the keel source, a stored source overrides it, and no link reads no keel", async () => {
  const linked = mergeSetup({ linkedKeel: KEEL_SOURCE });
  linked.link("a", [cairnPr(1)]);
  await linked.poll(0);
  assert.deepEqual(linked.keel.asked, [KEEL_EXPRESSION], "the linked change is read with no stored source");
  const shown = (setup: typeof linked) => { const { selection } = setup.page(setup.itemId); return selection.kind === "project" ? selection.detail.keel?.tasks.length : undefined; };
  assert.equal(shown(linked), KEEL_SNAPSHOT.tasks.length);

  const overridden = mergeSetup({ linkedKeel: KEEL_SOURCE, keelSource: { repository: KEEL_SOURCE.repository, changeId: "another-change" } });
  overridden.link("a", [cairnPr(1)]);
  await overridden.poll(0);
  assert.deepEqual(overridden.keel.asked, ["HEAD:openspec/changes/another-change/tasks.md"], "the stored source wins over the link");

  const unlinked = mergeSetup();
  unlinked.link("a", [cairnPr(1)]);
  await unlinked.poll(0);
  assert.deepEqual([unlinked.keel.asked, shown(unlinked)], [[], undefined], "no link and no stored source reads no keel");
});

void test("CAI-5729: a project read that omits its links keeps the last confirmed Keel link, and a read that finds none clears it", async () => {
  const setup = mergeSetup({ linkedKeel: KEEL_SOURCE });
  setup.link("a", [cairnPr(1)]);
  await setup.poll(0);
  const linkedSource = () => { const observation = setup.store.readObservation(projectRef(), { role: "project" }); return "confirmed" in observation && observation.confirmed?.outcome === "read" ? observation.confirmed.snapshot.keelSource : "unread"; };
  assert.deepEqual(linkedSource(), KEEL_SOURCE);
  setup.linked.current = undefined;
  await setup.poll(60);
  assert.deepEqual([linkedSource(), setup.keel.asked.length], [KEEL_SOURCE, 2], "the omitted links keep the link and its keel read");
  setup.linked.current = null;
  await setup.poll(120);
  assert.deepEqual([linkedSource(), setup.keel.asked.length], [null, 2], "a read that finds no link clears it");
});

void test("CAI-5732: a project added to a tracked initiative is tracked and read on the next tick, one removed from it is dropped with its reads, and a failed initiative read changes nothing", async () => {
  const store = openStore();
  const registered = store.registerInitiative({ initiativeRef: projectRef("linear-work", "a1b2c3d4e5f6"), tier: "now" });
  const initiativeId = registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
  let source: Source = { issues: [issue("a")], initiative: { name: "Tare 1.0", projects: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"] } };
  const { pending, schedule } = steppedSchedule();
  const { refresher, diagnostics } = linearRefresher(store, () => source, schedule);
  const tracked = () => store.listItems().map((item) => item.projectRef.externalId).sort();
  const outcomeOf = (externalId: string) => stored(membershipOf(store, projectRef("linear-work", externalId))).latest.outcome;
  const tick = () => pending.find((entry) => entry.delayMs === 900_000)?.callback();

  refresher.refreshInitiative(initiativeId);
  await refresher.idle();
  assert.deepEqual([tracked(), outcomeOf("bbbbbbbbbbbb")], [["aaaaaaaaaaaa", "bbbbbbbbbbbb"], "read"], "registering reads the initiative at once");
  assert.deepEqual(store.listItems().map((item) => item.canonicalProjectId), [PROJECT_UUID, PROJECT_UUID], "CAI-5558: an initiative's projects get the same fill");
  await refresher.start();

  source = { ...source, initiative: { name: "Tare 1.0", projects: ["bbbbbbbbbbbb", "cccccccccccc"] } };
  tick();
  await refresher.idle();
  assert.deepEqual([tracked(), outcomeOf("cccccccccccc"), store.listObservations("project", projectRef("linear-work", "aaaaaaaaaaaa")).length], [["bbbbbbbbbbbb", "cccccccccccc"], "read", 0]);

  source = { ...source, initiative: { name: "Tare 1.0", projects: [] }, respond: (call) => (call.name === "InitiativeProjects" ? { errors: [{ message: "boom" }], data: null } : undefined) };
  tick();
  await refresher.idle();
  assert.deepEqual(tracked(), ["bbbbbbbbbbbb", "cccccccccccc"], "a failed initiative read drops nothing");
  assert.ok(diagnostics.some((message) => /read failed: source-error/u.test(String(message))), "the failure is logged");
  await refresher.stop();
});

const KEY = "lin_api_K+y/=9";
const KEY_FORMS = [KEY, Buffer.from(KEY).toString("base64"), encodeURIComponent(KEY)];
/** What the sidecar's console sink prints for a diagnostic, plus every cause and own property. */
const printedAs = (message: unknown) => format(message) + inspect(message, { showHidden: true, depth: null });
const leaked = (text: string) => KEY_FORMS.filter((form) => text.includes(form));
const vaultOf = (read: () => Promise<string | undefined>): CredentialVault => ({ label: "Linear", read, takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() });
const settingsRows = [{ name: "settings-work", workspace: "settings-ws", organizationId: randomUUID(), key: KEY, generation: randomUUID(), checkedAt: NOW.toISOString() }];
const failureOf = (observation: Observation<EvidenceRole>) => ("latest" in observation ? observation.latest.failure : undefined);

void test("a Settings connection's key reaches no diagnostic or store row when Linear's reply body or failure embeds it", async () => {
  const embedded = KEY_FORMS.join(" ");
  const replies = [
    ["http-500", () => Promise.resolve(new Response(`rejected ${embedded}`, { status: 500 }))],
    ["http-401", () => Promise.resolve(Response.json({ errors: [{ message: `bad key ${embedded}`, extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 401 }))],
    ["unreachable", () => Promise.reject(new Error(`connect failed ${embedded}`, { cause: { key: KEY } }))],
  ] as const;
  for (const [failure, reply] of replies) {
    const store = openStore();
    const ref = projectRef("settings-work");
    const printed: string[] = [];
    const sent: (string | null)[] = [];
    const fetchRequest = (_url: string, init: RequestInit) => { sent.push(new Headers(init.headers).get("authorization")); return reply(); };
    const { snapshot } = reconcileLinearConnections({ config: {}, settings: { vault: vaultOf(() => Promise.resolve(JSON.stringify(settingsRows))), rows: settingsRows },
      quota: new LinearQuota(() => NOW), tuning: { now: () => NOW, fetchRequest } });
    const refresher = new TrackedWorkRefresher({ store, policies: snapshot.policies, registry: snapshot.registry, now: () => NOW, schedule: steppedSchedule().schedule,
      diagnostics: (message) => printed.push(printedAs(message)) });
    await refresher.refreshItem(register(store, ref));
    await refresher.stop();
    const membership = membershipOf(store, ref);
    assert.deepEqual(leaked(printed.join("\n") + JSON.stringify([store.readObservation(ref, { role: "project" }), membership])), [], failure);
    assert.deepEqual([sent, failureOf(membership)], [[KEY], failure]);
  }
});

/**
 * Starts tracked work on one config connection whose key file is missing, with a stored item on it and one on
 * `gone-work`, which neither config nor the vault names. `logged` settles once a diagnostic starts with the prefix.
 */
async function startWith(name: string, vault: CredentialVault, options: Readonly<{ keelNotices?: Parameters<typeof startTrackedWork>[0]["keelNotices"]; ownerAccess?: (owner: string) => Promise<OwnerAccess>; schedule?: ReturnType<typeof steppedSchedule>["schedule"]; configWork?: boolean; hostMode?: CairnConfig["sidecar"]["hostMode"]; fetchRequest?: typeof fetch; configKeyPath?: string; configNamesNoWorkspace?: boolean; github?: GitHubMergeReader; linearWebhookVault?: CredentialVault }> = {}) {
  const statePath = join(directory, `${name}.json`);
  const seeded = TrackedWorkStore.open(trackedWorkStorePath(statePath));
  if (seeded.kind !== "opened") return assert.fail(seeded.kind);
  register(seeded.store, projectRef("config-work"));
  register(seeded.store, projectRef("gone-work"));
  seeded.store.close();
  const printed: string[] = [];
  const messages: string[] = [];
  const waiters: { prefix: string; settle: () => void }[] = [];
  const logged = (prefix: string) => (messages.some((message) => message.startsWith(prefix)) ? Promise.resolve() : new Promise<void>((settle) => { waiters.push({ prefix, settle }); }));
  const { configWork = true, configKeyPath = join(directory, "absent.key"), configNamesNoWorkspace = false, ownerAccess, ...startOptions } = options;
  const { hostMode, ...runtimeOptions } = startOptions;
  const github = ownerAccess === undefined ? undefined : new GitHubMergeReader({ access: ownerAccess, refreshIntervalMs: 3_600_000 });
  const connection = { tokenPath: configKeyPath, reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900, ...configNamesNoWorkspace ? {} : { workspace: "config-ws" } };
  // A webhook block with no port reads the webhook vault and opens no listener.
  const config = { sidecar: { linear: { connections: configWork ? { "config-work": connection } : {} }, ...options.linearWebhookVault === undefined ? {} : { webhooks: {} } } } as unknown as CairnConfig;
  const started = await startTrackedWork({ config: { ...config, sidecar: { ...config.sidecar, hostMode } }, statePath, quota: new LinearQuota(() => NOW), linearVault: vault, ...runtimeOptions, ...github === undefined ? {} : { github }, diagnostics: (message) => {
    const text = String(message);
    messages.push(text);
    printed.push(printedAs(message));
    for (const waiter of waiters) if (text.startsWith(waiter.prefix)) waiter.settle();
  } });
  return { started, access: started.access!, printed, messages, logged };
}

void test("a list of lanes reaches the waits until the stop, and a fleet read that throws never reaches the feed", async () => {
  const listeners = new Set<() => void>();
  const { started, logged } = await startWith("lane-lists", vaultOf(() => Promise.resolve(undefined)), { keelNotices: {
    reports: { submitNotice: () => {} }, director: () => undefined, fleet: () => { throw new Error("no feed"); },
    onLaneList: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } });
  assert.equal(listeners.size, 1);
  for (const listener of listeners) listener();
  await logged("Tracked work: the lanes of ready tickets were not read: no feed");
  await started.stop();
  assert.equal(listeners.size, 0);
});

const CONFIG_ONLY = [{ connectionId: "config-work", workspace: "config-ws" }];
const readOf = (connectionId: string) => `Tracked work: read ${connectionId}/`;

void test("startup keeps config connections reading when the Settings vault is corrupt or does not answer, asks the vault again on the next refresh, and prints the key nowhere", async () => {
  assert.throws(() => JSON.parse(KEY), (error: Error) => error.message.includes(KEY));
  const vaults = [
    ["corrupt", "Linear credential store unreadable", () => Promise.resolve(KEY)],
    ["unavailable", "Linear credential store unavailable", () => Promise.reject(new Error(`Keychain refused ${KEY_FORMS.join(" ")}`))],
  ] as const;
  for (const [name, reason, read] of vaults) {
    let reading: () => Promise<string | undefined> = read;
    const run = await startWith(`startup-${name}`, vaultOf(() => reading()));
    await Promise.all([run.logged(readOf("config-work")), run.logged("Linear connections from Settings are off")]);
    const waited = run.messages.filter((message) => message.startsWith(readOf("gone-work")));
    reading = () => Promise.resolve(undefined);
    const store = run.access.store()!;
    run.access.refreshItem(store.listItems().find((item) => item.projectRef.connectionId === "gone-work")!.itemId);
    await run.logged(readOf("gone-work"));
    const rows = store.listItems().map((item) => [item.projectRef.connectionId, store.readObservation(item.projectRef, { role: "project" }), store.readObservation(item.projectRef, { role: "membership" })] as const);
    await run.started.stop();
    assert.deepEqual(leaked(run.printed.join("\n") + JSON.stringify(rows)), [], name);
    assert.deepEqual(waited, [], `${name}: an item the vault may own waits until the vault answers`);
    assert.deepEqual(run.printed.filter((line) => line.includes("from Settings")), [printedAs(`Linear connections from Settings are off: ${reason}.`)], name);
    assert.deepEqual([run.access.connections, rows.map(([connectionId, , membership]) => [connectionId, failureOf(membership)]).sort()],
      [CONFIG_ONLY, [["config-work", "credential-unreadable"], ["gone-work", "connection-unknown"]]], name);
  }
});

void test("while the Settings vault read is held, the Merge column shows and config connections read, and an item the vault may own waits", async () => {
  const answer = Promise.withResolvers<string | undefined>();
  const run = await startWith("startup-merge-held", vaultOf(() => answer.promise), { ownerAccess: () => Promise.resolve({ kind: "no-access", reason: "missing" }) });
  const mergeColumn = run.access.mergeReader;
  assert.equal(mergeColumn, true);
  await run.logged(readOf("config-work"));
  assert.deepEqual(run.messages.filter((message) => message.startsWith(readOf("gone-work"))), []);
  answer.resolve(undefined);
  await run.logged(readOf("gone-work"));
  await run.started.stop();
});

void test("stop waits a bounded time for a Settings vault read that never answers, then closes the store", async () => {
  const stepped = steppedSchedule();
  const run = await startWith("startup-stop-held", vaultOf(() => new Promise<string | undefined>(() => {})), { schedule: stepped.schedule });
  const stopping = run.started.stop();
  // The bound is the Keychain call's own 5 s ceiling.
  const bound = stepped.pending.find((entry) => entry.delayMs === 5_000);
  assert.ok(bound, "stop schedules its bounded wait for the vault read");
  bound.callback();
  await stopping;
  assert.equal(run.access.store(), undefined);
});

void test("a start with only Settings connections builds the merge reader from the owner's GitHub access", async () => {
  let sent = 0;
  // Built to fit one call in a read; the interval Tracked Work hands it fits more.
  const github = new GitHubMergeReader({ access: () => Promise.resolve({ kind: "ready", token: "token", generation: "1" }), refreshIntervalMs: REQUEST_TIMEOUT_MS, caps: { aliasesPerCall: 1 }, now: () => NOW,
    fetchRequest: () => { sent++; return Promise.resolve(Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: new Date(NOW.getTime() + 3_600_000).toISOString() } } })); } });
  const run = await startWith("startup-vault-only", vaultOf(() => Promise.resolve(JSON.stringify(settingsRows))), { github, configWork: false });
  await run.logged(readOf("gone-work"));
  await github.readMerges([1, 2].map((number) => ({ connectionId: "github-work", externalId: `trig-point/cairn#${number}` })), new AbortController().signal);
  const adopted = [run.access.mergeReader, run.access.connections];
  await run.started.stop();
  assert.equal(sent, 2);
  assert.deepEqual(adopted, [true, [{ connectionId: "settings-work", workspace: "settings-ws" }]]);
});

void test("local Settings poll every five minutes and a GitHub backlog can finish in one read", async () => {
  const fetchRequest = githubFetch({ calls: [], states: new Map(), failing: new Set(), limited: new Set(), unauthorized: new Set(),
    onSend: () => {}, keel: { asked: [], reply: () => assert.fail("no keel was asked for") } });
  const github = new GitHubMergeReader({ access: () => Promise.resolve(READY), refreshIntervalMs: REQUEST_TIMEOUT_MS,
    caps: { aliasesPerCall: 1 }, now: () => NOW, fetchRequest });
  const answer = Promise.withResolvers<string | undefined>();
  const run = await startWith("startup-local", vaultOf(() => answer.promise), { github, configWork: false, hostMode: "local" });
  const refs = Array.from({ length: 11 }, (_, index) => ({ connectionId: "github-work", externalId: cairnPr(index + 1) }));
  const readBacklog = async () => {
    const { sends, reads } = await github.readMerges(refs, new AbortController().signal);
    assert.equal(sends.length, refs.length);
    assert.deepEqual([...reads.values()].map(({ result }) => result.outcome), refs.map(() => "read"));
  };
  try {
    await readBacklog();
    answer.resolve(JSON.stringify(settingsRows));
    await run.logged(readOf("gone-work"));
    const policy = run.access.policyFor("settings-work");
    assert.deepEqual(policy.derive.refreshIntervalMs, { project: 300_000, membership: 300_000 });
    assert.equal(policy.staleAfterMs, 375_000);
    await readBacklog();
  } finally {
    answer.resolve(undefined);
    await run.started.stop();
  }
});

void test("startup returns before the Settings vault answers, then adds the vault's connections to the config ones", async () => {
  const answer = Promise.withResolvers<string | undefined>();
  const run = await startWith("startup-held", vaultOf(() => answer.promise));
  const configOnly = run.access.connections;
  answer.resolve(JSON.stringify(settingsRows));
  await run.logged(readOf("gone-work"));
  const loaded = [run.access.connections, run.access.policyFor("settings-work").staleAfterMs];
  await run.started.stop();
  assert.deepEqual(configOnly, CONFIG_ONLY);
  assert.deepEqual(loaded, [[...CONFIG_ONLY, { connectionId: "settings-work", workspace: "settings-ws" }], 4_500_000]);
});

void test("CAI-5480: a start into a since-deleted state leaves the next read's history and still anchors, and the unchanged read after reuses the member with its retained history", async () => {
  const store = openStore();
  const itemId = register(store);
  const team = String((issue("x").team as { id: string }).id);
  const [startedAt, canceledAt] = ["2026-12-04T09:00:00.000Z", "2026-12-04T10:00:00.000Z"];
  const start = { ...move("h1", startedAt, "backlog", "started"), toStateId: "state-gone" };
  const cancel = { ...move("h2", canceledAt, "started", "canceled"), fromStateId: "state-gone", fromState: null };
  let source: Source = { issues: [issue("a", "started", { state: { id: "state-gone", type: "started", name: "Building" } }), issue("b")],
    details: { a: { history: [start] } }, teamStates: { [team]: ["state-backlog", "state-gone", "state-canceled"] } };
  let clock = NOW;
  const { refresher, calls } = linearRefresher(store, () => source, undefined, () => clock);
  const poll = (minutes: number) => { clock = new Date(NOW.getTime() + minutes * 60_000); return detailsAfterPoll(refresher, calls, itemId); };
  const memberA = () => {
    const found = stored(membershipOf(store)).confirmed?.snapshot?.members.find((member) => member.issueRef.externalId === "a");
    return found?.presence === "present" ? found : assert.fail("a is not present");
  };
  const anchor = () => {
    const item = store.item(itemId)!;
    const policy = { refreshIntervalMs: { project: 1, membership: 1 }, reviewStates: new Map() };
    return deriveAttention({ item, evidence: loadItemEvidence(store, item), evaluatedAt: clock.getTime(), policy, neglectWindowMs: new Map(), claims: [] }).staleness.anchorAt;
  };
  assert.deepEqual(await poll(0), ["a", "b"]);
  source = { ...source, issues: [issue("a", "canceled"), issue("b")], details: { a: { history: [{ ...start, toState: null }, cancel] } },
    teamStates: { [team]: ["state-backlog", "state-canceled"] } };
  assert.deepEqual(await poll(15), ["a"]);
  const dropped = memberA();
  assert.deepEqual([dropped.transitions.map((entry) => entry.changedAt), dropped.retainedHistory?.transitions.map((entry) => entry.changedAt)], [[canceledAt], [startedAt]]);
  assert.equal(anchor(), startedAt);
  assert.deepEqual(await poll(30), [], "the canceled member is unchanged, so it is reused");
  const reused = stored(membershipOf(store));
  assert.deepEqual([reused.latest.outcome, reused.confirmed?.sequence], ["read", reused.latest.sequence]);
  assert.equal(JSON.stringify(memberA().retainedHistory), JSON.stringify(dropped.retainedHistory));
  assert.equal(anchor(), startedAt);
});

const offline = (() => Promise.reject(new Error("offline"))) as typeof fetch;
const busy = () => Promise.reject(new Error("Keychain busy"));
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

void test("CAI-5821: a host with only Settings connections asks a vault that failed at startup again on its own schedule, with no refresh", async () => {
  const stepped = steppedSchedule();
  let reading: () => Promise<string | undefined> = busy;
  const run = await startWith("startup-retry", vaultOf(() => reading()), { schedule: stepped.schedule, configWork: false, fetchRequest: offline });
  await run.logged("Linear connections from Settings are off");
  register(run.access.store()!, projectRef("settings-work"));
  reading = () => Promise.resolve(JSON.stringify(settingsRows));
  const retry = stepped.pending.find((entry) => entry.delayMs === 60_000);
  assert.ok(retry, "a retry is armed while discovery is unresolved");
  retry.callback();
  await run.logged(readOf("settings-work"));
  const connections = run.access.connections;
  await run.started.stop();
  assert.deepEqual([connections, stepped.pending.filter((entry) => entry.delayMs === 60_000).length], [[{ connectionId: "settings-work", workspace: "settings-ws" }], 1]);
});

void test("CAI-5821: a Settings vault write that fails leaves vault discovery on", async () => {
  let reading: () => Promise<string | undefined> = busy;
  const run = await startWith("failed-write", vaultOf(() => reading()), { configWork: false, fetchRequest: offline });
  await run.logged("Linear connections from Settings are off");
  const itemId = register(run.access.store()!, projectRef("settings-work"));
  await assert.rejects(run.started.linear!.change([], settingsRows, () => Promise.reject(new Error("write failed"))));
  reading = () => Promise.resolve(JSON.stringify(settingsRows));
  run.access.refreshItem(itemId);
  await run.logged(readOf("settings-work"));
  await run.started.stop();
});

const unknownRead = `${readOf("settings-work")}project-1: connection-unknown`;

void test("CAI-5846: a vault write that rejects after erasing the row reads the vault again, the erased connection stops, and the page shows it not connected", async () => {
  let saved: string | undefined = JSON.stringify(settingsRows);
  let written = false;
  const reread = Promise.withResolvers<void>();
  const vault = vaultOf(() => {
    if (written) reread.resolve();
    return Promise.resolve(saved);
  });
  const run = await startWith("ambiguous-write", vault, { schedule: steppedSchedule().schedule, configWork: false, fetchRequest: fakeLinear({ issues: [issue("a")] }).fetchRequest });
  const store = run.access.store()!;
  const itemId = register(store, projectRef("settings-work"));
  run.access.refreshItem(itemId);
  await run.logged(readOf("settings-work"));
  const before = linearSources(store, itemId, new Date()).state;
  await assert.rejects(run.started.linear!.change(settingsRows, [], () => {
    written = true;
    saved = undefined;
    return Promise.reject(new Error("Linear Keychain readback failed"));
  }));
  await reread.promise;
  while (run.access.connections.length > 0) await nextTick();
  await run.logged(unknownRead);
  const after = linearSources(store, itemId, new Date());
  await run.started.stop();
  assert.deepEqual([before, after.state, after.failedOrUnread], ["connected", "partial", 2]);
});

void test("CAI-5846: a successful remove passes the removed connection exactly once", async () => {
  let saved: string | undefined = JSON.stringify(settingsRows);
  const vault = { ...vaultOf(() => Promise.resolve(saved)), write: (value: string) => { saved = value; return Promise.resolve(); } };
  const run = await startWith("successful-remove", vault, { schedule: steppedSchedule().schedule, configWork: false, fetchRequest: fakeLinear({ issues: [issue("a")] }).fetchRequest });
  run.access.refreshItem(register(run.access.store()!, projectRef("settings-work")));
  await run.logged(readOf("settings-work"));
  const readsTeam = () => run.access.readsTeam!("settings-work", "NOBODY");
  let during: boolean | undefined;
  await run.started.linear!.change(settingsRows, [], () => { during = readsTeam(); return vault.write(JSON.stringify([])); });
  const after = readsTeam();
  await run.started.stop();
  assert.deepEqual(run.messages.filter((message) => message.startsWith(unknownRead)).length, 1);
  assert.deepEqual([during, after], [true, false], "a removed connection reads no team, and until the write ends nobody knows");
});

void test("CAI-5821: a key replaced while a scheduled poll's read is held never sends the old key after the replace resolves", async () => {
  const NEW_KEY = "lin_api_N+w/=8";
  const stepped = steppedSchedule();
  let saved = JSON.stringify(settingsRows);
  const vault = { ...vaultOf(() => Promise.resolve(saved)), write: (value: string) => { saved = value; return Promise.resolve(); } };
  const source = fakeLinear({ issues: [issue("a")] });
  const sent: { key: string | null; afterReplace: boolean }[] = [];
  const flags = { hold: false, holding: false, replaced: false };
  const release = Promise.withResolvers<void>();
  const newKey = Promise.withResolvers<void>();
  const fetchRequest = (async (url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get("authorization");
    sent.push({ key, afterReplace: flags.replaced });
    if (key === NEW_KEY) newKey.resolve();
    if (flags.hold && typeof init.body === "string" && init.body.includes("ProjectIssues")) {
      flags.hold = false;
      flags.holding = true;
      await new Promise<void>((settle, reject) => {
        void release.promise.then(settle);
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return source.fetchRequest(url, init);
  }) as typeof fetch;
  const run = await startWith("replace-held", vault, { schedule: stepped.schedule, configWork: false, fetchRequest });
  run.access.refreshItem(register(run.access.store()!, projectRef("settings-work")));
  await run.logged(readOf("settings-work"));
  flags.hold = true;
  while (!flags.holding) {
    stepped.pending.find((entry) => entry.delayMs === 3_600_000)?.callback();
    await nextTick();
  }
  const next = [{ ...settingsRows[0]!, key: NEW_KEY, generation: randomUUID() }];
  await run.started.linear!.change(settingsRows, next, () => vault.write(JSON.stringify(next)));
  flags.replaced = true;
  release.resolve();
  await newKey.promise;
  await run.started.stop();
  assert.deepEqual(sent.filter((request) => request.afterReplace && request.key === KEY), []);
});

void test("CAI-5821: a Settings replace or remove holds its connection's initiative syncs, so no initiative read carries the old or removed key", async () => {
  const NEW_KEY = "lin_api_N+w/=8";
  const seeded = TrackedWorkStore.open(trackedWorkStorePath(join(directory, "held-initiative.json")));
  if (seeded.kind !== "opened") return assert.fail(seeded.kind);
  const registered = seeded.store.registerInitiative({ initiativeRef: projectRef("settings-work", "a1b2c3d4e5f6"), tier: "now" });
  const initiativeId = registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
  seeded.store.close();
  const stepped = steppedSchedule();
  let saved = JSON.stringify(settingsRows);
  const writeGate = Promise.withResolvers<void>();
  const writeStarted = Promise.withResolvers<void>();
  const source = fakeLinear({ issues: [], initiative: { name: "Tare 1.0", projects: [] } });
  const sent: { key: string | null; afterChange: boolean }[] = [];
  const unanswered = new Set<string | null>();
  const flags = { holdNext: false, changing: false };
  const answered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const newKey = Promise.withResolvers<void>();
  const fetchRequest = (async (url: string, init: RequestInit) => {
    if (typeof init.body !== "string" || !init.body.includes("InitiativeProjects")) return source.fetchRequest(url, init);
    const key = new Headers(init.headers).get("authorization");
    sent.push({ key, afterChange: flags.changing });
    if (key === NEW_KEY) newKey.resolve();
    unanswered.add(key);
    if (flags.holdNext) {
      flags.holdNext = false;
      held.resolve();
      await release.promise;
    }
    unanswered.delete(key);
    answered.resolve();
    return source.fetchRequest(url, init);
  }) as typeof fetch;
  const vault = { ...vaultOf(() => Promise.resolve(saved)), write: async (value: string) => {
    writeStarted.resolve();
    const inFlight = [...unanswered];
    await writeGate.promise;
    saved = value;
    return inFlight.length === 0 ? undefined : assert.fail(`the vault write began with an initiative read in flight on ${inFlight.join(", ")}`);
  } };
  const run = await startWith("held-initiative", vault, { schedule: stepped.schedule, configWork: false, fetchRequest });
  await answered.promise;

  flags.holdNext = true;
  run.access.refreshInitiative(initiativeId);
  await held.promise;
  const next = [{ ...settingsRows[0]!, key: NEW_KEY, generation: randomUUID() }];
  flags.changing = true;
  const replaced = run.started.linear!.change(settingsRows, next, () => vault.write(JSON.stringify(next)));
  // One turn lets a hold that skips the queued refresh reach the write while the old key's read is still held.
  await nextTick();
  release.resolve();
  await writeStarted.promise;
  stepped.pending.find((entry) => entry.delayMs === 3_600_000)?.callback();
  writeGate.resolve();
  await replaced;
  await newKey.promise;
  const afterReplace = sent.filter((request) => request.afterChange).map((request) => request.key);

  sent.length = 0;
  await run.started.linear!.change(next, [], () => Promise.resolve());
  const afterRemove = sent.length;
  await run.started.stop();
  assert.deepEqual([afterReplace, afterRemove], [[NEW_KEY], 0], "the first initiative read after the replace uses the new key, and none follows the remove");
});

void test("CAI-5821: a rejected initiative refresh does not stop the connection's next pass, and its error is still logged", async () => {
  const store = openStore();
  register(store);
  const registered = store.registerInitiative({ initiativeRef: projectRef("linear-work", "a1b2c3d4e5f6"), tier: "now" });
  const initiativeId = registered.kind === "registered" ? registered.initiativeId : assert.fail(registered.kind);
  const { pending, schedule } = steppedSchedule();
  const { refresher, calls, diagnostics } = linearRefresher(store, { issues: [issue("a")], initiative: { name: "Tare 1.0", projects: [] } }, schedule);
  const reads = () => calls.filter((call) => call.name === "ProjectIssues").length;
  const tick = () => pending.find((entry) => entry.delayMs === 900_000)?.callback();
  await refresher.start();
  const save = store.syncInitiative.bind(store);
  let failures = 1;
  store.syncInitiative = (...input) => (failures-- > 0 ? assert.fail("disk I/O error") : save(...input));
  const before = reads();
  refresher.refreshInitiative(initiativeId);
  tick();
  await refresher.idle();
  tick();
  await refresher.idle();
  const after = reads();
  await refresher.stop();
  assert.ok(diagnostics.some((message) => String(message).includes("disk I/O error")), "the rejected refresh is still logged");
  assert.ok(after > before, `the next pass reads the project (${before} reads before, ${after} after)`);
});

void test("CAI-5558: registration returns before the first read, and the project commit stores the read's Linear UUID once, failed membership or rejected snapshot included", async (context) => {
  const uuid = "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70";
  const at = NOW.toISOString();
  const projectRead = (name = "Tracked work board"): RefreshResult<"project"> => ({ outcome: "read", snapshot: { name, url: "https://linear.app/cairn/project/tracked-work" }, readAt: at, sourceChangedAt: null });
  const membershipRead: RefreshResult<"membership"> = { outcome: "read", snapshot: { members: [] }, readAt: at, sourceChangedAt: null };
  const failedRead = { outcome: "failed", failure: "source-error", readAt: at } as const;
  const absentRead = { outcome: "absent", readAt: at, sourceChangedAt: null } as const;
  const withId = { canonicalProjectId: uuid };
  const rows: readonly Readonly<{ name: string; reads: readonly MembershipRead[]; stored: readonly (string | null)[] }>[] = [
    { name: "a full read, then the same read again", reads: [{ project: projectRead(), membership: membershipRead, cost: NO_COST, ...withId }, { project: projectRead(), membership: membershipRead, cost: NO_COST, ...withId }], stored: [uuid, uuid] },
    { name: "a project read whose membership failed", reads: [{ project: projectRead(), membership: failedRead, cost: NO_COST, ...withId }], stored: [uuid] },
    { name: "a project snapshot the store rejects", reads: [{ project: projectRead("x".repeat(501)), membership: membershipRead, cost: NO_COST, ...withId }], stored: [uuid] },
    { name: "an unchanged read from before the ID, then two that carry it", reads: [{ project: projectRead(), membership: membershipRead, cost: NO_COST },
      { project: projectRead(), membership: membershipRead, cost: NO_COST, ...withId }, { project: projectRead(), membership: membershipRead, cost: NO_COST, ...withId }], stored: [null, uuid, uuid] },
    { name: "a failed read, then an absent one", reads: [{ project: failedRead, membership: failedRead, cost: NO_COST }, { project: absentRead, membership: absentRead, cost: NO_COST }], stored: [null, null] },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const store = openStore();
      const itemId = register(store);
      let asked: (answer: (read: MembershipRead) => void) => void = () => {};
      const driver: TrackerDriver = { refreshIntervalMs: 60_000, readLinks: () => Promise.resolve(linkReads()),
        readMembership: () => new Promise((resolve) => asked(resolve)) };
      const diagnostics: unknown[] = [];
      const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
        schedule: steppedSchedule().schedule, diagnostics: (message) => diagnostics.push(message) });
      const seen: (string | null | undefined)[] = [];
      for (const read of row.reads) {
        const pending = new Promise<(read: MembershipRead) => void>((settle) => { asked = settle; });
        const poll = refresher.refreshItem(itemId);
        const answer = await pending;
        assert.equal(store.item(itemId)?.canonicalProjectId, seen.at(-1) ?? null, "nothing is stored while the read is pending");
        answer(read);
        await poll;
        seen.push(store.item(itemId)?.canonicalProjectId);
      }
      assert.deepEqual(seen, row.stored);
      const fills = diagnostics.map(String).filter((line) => line.includes("Linear project ID"));
      assert.deepEqual(fills, row.stored.includes(uuid) ? [`Tracked work: linear-work/project-1 stored its Linear project ID ${uuid}.`] : []);
      assert.equal(store.item(itemId)?.version, 1, "a fill is not an input change");
    });
  }
});

void test("CAI-5558: a Linear read through the driver fills the stored project ID on the first poll and a busy commit leaves it empty for the next", async () => {
  const store = openStore();
  const itemId = register(store);
  const { refresher, diagnostics } = linearRefresher(store, { issues: [issue("a")] });
  await refresher.refreshItem(itemId);
  await refresher.refreshItem(itemId);
  assert.equal(store.item(itemId)?.canonicalProjectId, PROJECT_UUID);
  assert.equal(diagnostics.map(String).filter((line) => line.includes("Linear project ID")).length, 1);
  const busy = busyStoreSetup(storePath(), BUSY_READ, OPENED);
  const busyItem = register(busy.store);
  let hold = true;
  const driver: TrackerDriver = { refreshIntervalMs: 60_000, readLinks: () => Promise.resolve(linkReads()),
    readMembership: () => { if (hold) holdReadTransaction(busy.holder); return Promise.resolve({ ...busy.read(), canonicalProjectId: PROJECT_UUID }); } };
  const busyRefresher = new TrackedWorkRefresher({ store: busy.store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), now: () => NOW,
    schedule: steppedSchedule().schedule, diagnostics: () => {} });
  await busyRefresher.refreshItem(busyItem);
  busy.holder.exec("ROLLBACK");
  assert.equal(busy.store.item(busyItem)?.canonicalProjectId, null, "a busy commit drops the fill without throwing");
  hold = false;
  await busyRefresher.refreshItem(busyItem);
  assert.equal(busy.store.item(busyItem)?.canonicalProjectId, PROJECT_UUID, "the next read fills it");
});

/** Linear as each key sees it; `sources` is read at every send, so a test can change what a key answers. */
function linearByKey(sources: Record<string, Source>) {
  const sent: string[] = [];
  const fetchRequest = ((url: string, init: RequestInit) => {
    const key = (init.headers as Record<string, string>).authorization!;
    sent.push(`${key} ${/query (\w+)/u.exec(init.body as string)?.[1]}`);
    return fakeLinear(sources[key]!).fetchRequest(url, init);
  }) as typeof fetch;
  return { sent, fetchRequest };
}

const teamsOf = (urlKey: string, ...teams: string[]): Source => ({ issues: [], workspace: { urlKey, teams } });
const settingsRow = (name: string, key: string) => ({ name, workspace: `${name}-ws`, organizationId: randomUUID(), key, generation: randomUUID(), checkedAt: NOW.toISOString() });
const rowsVault = (rows: readonly unknown[]) => vaultOf(() => Promise.resolve(JSON.stringify(rows)));
const listed = (run: Awaited<ReturnType<typeof startWith>>) => ({
  teams: run.started.teamKeys().teams.map((team) => `${team.workspace}/${team.key}${team.shared ? " shared" : ""}`),
  incomplete: run.started.teamKeys().incomplete,
});
async function listedOnce(run: Awaited<ReturnType<typeof startWith>>, done: (list: ReturnType<typeof listed>) => boolean) {
  while (!done(listed(run))) await nextTick();
  return listed(run);
}

void test("connections give one team key list, shared only across workspaces, naming a config connection that has no workspace by Linear's address name", async () => {
  const { fetchRequest } = linearByKey({ lin_api_fixture: teamsOf("from-linear", "CAI", "OPS"), lin_api_b: teamsOf("other", "OPS", "WEB"), lin_api_c: teamsOf("other", "WEB") });
  const run = await startWith("team-keys-two", rowsVault([settingsRow("second", "lin_api_b"), settingsRow("third", "lin_api_c")]), { fetchRequest, configKeyPath: tokenPath, configNamesNoWorkspace: true });
  const list = await listedOnce(run, ({ incomplete }) => incomplete === null);
  const lacked = [await run.started.lacksTeam("WEB"), await run.started.lacksTeam("ABC")];
  await run.started.stop();
  assert.deepEqual(list, { teams: ["from-linear/CAI", "from-linear/OPS shared", "other/OPS shared", "other/WEB"], incomplete: null });
  assert.deepEqual(lacked, [false, true]);
});

void test("the team key list keeps the last keys after a failed read and stays incomplete while one connection has never been read", async () => {
  const stepped = steppedSchedule();
  const refused: Source = { issues: [], respond: () => ({ errors: [{ message: "refused" }], data: null }) };
  const sources = { lin_api_fixture: teamsOf("first", "CAI"), lin_api_b: refused };
  const { fetchRequest, sent } = linearByKey(sources);
  const run = await startWith("team-keys-failed", rowsVault([settingsRow("second", "lin_api_b")]), { fetchRequest, configKeyPath: tokenPath, schedule: stepped.schedule });
  await run.logged("Linear team keys of second could not be read");
  const unread = await listedOnce(run, ({ teams }) => teams.length > 0);
  // Only a list that was read can rule a team out.
  assert.deepEqual([["config-work", "CAI"], ["config-work", "OPS"], ["second", "OPS"]].map(([connection, team]) => run.access.readsTeam!(connection!, team!)), [true, false, true]);
  sources.lin_api_fixture = refused;
  const configReads = () => sent.filter((call) => call === "lin_api_fixture WorkspaceTeams").length;
  // A tick that finds the first pass still running only joins it, so the tick is repeated until one reads.
  while (configReads() < 2) {
    stepped.pending.find((entry) => entry.delayMs === 900_000)!.callback();
    await nextTick();
  }
  await run.logged("Linear team keys of config-work could not be read");
  const after = listed(run);
  await run.started.stop();
  assert.deepEqual([unread, after], [{ teams: ["first/CAI"], incomplete: "unread" }, { teams: ["first/CAI"], incomplete: "unread" }]);
});

void test("removing a connection or replacing its key drops its team keys before the change is written, and the new key's workspace replaces them", async () => {
  const { fetchRequest } = linearByKey({ lin_api_a: teamsOf("first", "CAI"), lin_api_b: teamsOf("second", "OPS"), lin_api_c: teamsOf("third", "WEB"),
    lin_api_d: { issues: [], respond: () => ({ errors: [{ message: "refused" }], data: null }) } });
  const [first, second] = [settingsRow("first", "lin_api_a"), settingsRow("second", "lin_api_b")];
  let held = [first, second];
  let nextRead: Promise<string> | undefined;
  const run = await startWith("team-keys-change", vaultOf(() => {
    const read = nextRead ?? Promise.resolve(JSON.stringify(held));
    nextRead = undefined;
    return read;
  }), { fetchRequest, configWork: false });
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  const replaced = [first, { ...second, key: "lin_api_c", generation: randomUUID() }];
  let during: ReturnType<typeof listed> | undefined;
  await run.started.linear!.change([first, second], replaced, () => { during = listed(run); held = replaced; return Promise.resolve(); });
  const reread = await listedOnce(run, ({ incomplete }) => incomplete === null);
  await run.started.linear!.change(replaced, [first], () => { held = [first]; return Promise.resolve(); });
  const removed = listed(run);
  await run.started.linear!.change([first], [first, second], () => { held = [first, second]; return Promise.resolve(); });
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  // The write rejects, and the reread that finds the row erased answers only after the held connection is read again.
  const reread2 = Promise.withResolvers<string>();
  await assert.rejects(run.started.linear!.change([first, second], [first], () => { nextRead = reread2.promise; return Promise.reject(new Error("write failed")); }));
  await listedOnce(run, ({ teams }) => teams.includes("second/OPS"));
  reread2.resolve(JSON.stringify([first]));
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  await run.started.linear!.change([first], [first, { ...second, key: "lin_api_d" }], () => { held = [first, { ...second, key: "lin_api_d" }]; return Promise.resolve(); });
  const addedAgain = listed(run);
  await run.started.stop();
  assert.deepEqual(addedAgain, { teams: ["first/CAI"], incomplete: "unread" });
  assert.deepEqual([during, reread, removed], [
    { teams: ["first/CAI"], incomplete: "unread" },
    { teams: ["first/CAI", "third/WEB"], incomplete: null },
    { teams: ["first/CAI"], incomplete: null },
  ]);
});

void test("a Settings write that fails reads the held connection's team keys again", async () => {
  const { fetchRequest, sent } = linearByKey({ lin_api_a: teamsOf("first", "CAI") });
  const row = settingsRow("first", "lin_api_a");
  const run = await startWith("team-keys-rejected", rowsVault([row]), { fetchRequest, configWork: false });
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  const teamReads = () => sent.filter((call) => call.endsWith("WorkspaceTeams")).length;
  const earlier = teamReads();
  await assert.rejects(run.started.linear!.change([row], [{ ...row, generation: randomUUID() }], () => Promise.reject(new Error("write failed"))));
  await nextTick();
  const later = teamReads();
  await run.started.stop();
  assert.equal(later - earlier, 1);
});

void test("the team key list is incomplete while the Settings vault has not answered, and when the tracked-work store cannot open", async () => {
  const answer = Promise.withResolvers<string | undefined>();
  const waiting = await startWith("team-keys-loading", vaultOf(() => answer.promise), { configWork: false });
  const loading = listed(waiting);
  const config = { sidecar: { linear: { connections: {} } } } as unknown as CairnConfig;
  // The first start still holds the store's lock.
  const blocked = await startTrackedWork({ config, statePath: join(directory, "team-keys-loading.json"), quota: new LinearQuota(() => NOW), diagnostics: () => {} });
  const unavailable = blocked.teamKeys();
  await blocked.stop();
  assert.deepEqual([loading, unavailable], [{ teams: [], incomplete: "loading" }, { teams: [], incomplete: "unavailable" }]);
  answer.resolve(undefined);
  await waiting.started.stop();
});

/** Linear for one connection whose ticket reads wait for `answer`, whatever their signal does. */
function linearWithHeldTickets() {
  const answer = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();
  const counts = { tickets: 0 };
  const { fetchRequest: teamKeys } = linearByKey({ lin_api_a: teamsOf("first", "CAI") });
  const fetchRequest = (async (url: string, init: RequestInit) => {
    if (!/query TicketByKey/u.test(init.body as string)) return teamKeys(url, init);
    counts.tickets += 1;
    sent.resolve();
    await answer.promise;
    return Response.json({ data: { issue: { identifier: "CAI-1", previousIdentifiers: [], title: "One", updatedAt: NOW.toISOString(), trashed: null, state: { name: "Todo", type: "unstarted" }, project: { id: PROJECT_UUID, slugId: "project-1", name: "Board" } } } });
  }) as typeof fetch;
  return { fetchRequest, answer, sent: sent.promise, counts };
}

void test("a connected workspace's ticket is answered, and a removed connection's kept answer is not", async () => {
  const linear = linearWithHeldTickets();
  linear.answer.resolve();
  const row = settingsRow("first", "lin_api_a");
  const run = await startWith("ticket-kept", rowsVault([row]), { fetchRequest: linear.fetchRequest, configWork: false });
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  const first = (await run.started.lookUpTicket("CAI-1"))();
  await run.started.linear!.change([row], [], () => Promise.resolve());
  const removed = (await run.started.lookUpTicket("CAI-1"))();
  await run.started.stop();
  assert.deepEqual([first.outcome, removed, linear.counts.tickets], ["read", { outcome: "refused", reason: "not-connected" }, 1]);
});

void test("removing a connection or replacing its key during a ticket read releases its callers at once and writes only when the read has ended", async () => {
  for (const [name, next] of [["removed", () => []], ["replaced", (row: ReturnType<typeof settingsRow>) => [{ ...row, generation: randomUUID() }]]] as const) {
    const linear = linearWithHeldTickets();
    const row = settingsRow("first", "lin_api_a");
    const run = await startWith(`ticket-${name}`, rowsVault([row]), { fetchRequest: linear.fetchRequest, configWork: false });
    await listedOnce(run, ({ incomplete }) => incomplete === null);
    const waiting = Promise.all([run.started.lookUpTicket("CAI-1"), run.started.lookUpTicket("CAI-1")]);
    await linear.sent;
    let written = false;
    const change = run.started.linear!.change([row], next(row), () => { written = true; return Promise.resolve(); });
    const settles = await waiting;
    const during = settles.map((settle) => settle());
    const writtenEarly = written;
    linear.answer.resolve();
    await change;
    await listedOnce(run, ({ incomplete }) => incomplete === null);
    const after = settles.map((settle) => settle());
    await run.started.stop();
    const refusals = (reason: string) => [{ outcome: "refused", reason }, { outcome: "refused", reason }];
    // The read was aborted, so a connection that is listed again still shows nothing of it.
    assert.deepEqual([during, after, writtenEarly, written, linear.counts.tickets],
      [refusals("not-ready"), refusals(name === "removed" ? "not-connected" : "failed"), false, true, 1], name);
  }
});

void test("removing a connection, replacing its key or stopping lookups ends a running may-start question at once", async () => {
  type Run = Awaited<ReturnType<typeof startWith>>;
  type Row = ReturnType<typeof settingsRow>;
  const change = (next: (row: Row) => Row[]) => (run: Run, row: Row) => run.started.linear!.change([row], next(row), () => Promise.resolve());
  for (const [name, end] of [
    ["removed", change(() => [])],
    ["replaced", change((row) => [{ ...row, generation: randomUUID() }])],
    ["stopped", (run: Run) => Promise.resolve(run.started.stopLookups())],
  ] as const) {
    const linear = linearWithHeldTickets();
    const row = settingsRow("first", "lin_api_a");
    const run = await startWith(`may-start-${name}`, rowsVault([row]), { fetchRequest: linear.fetchRequest, configWork: false });
    await listedOnce(run, ({ incomplete }) => incomplete === null);
    const asked = run.access.mayStart!("CAI-1", (work) => work());
    await linear.sent;
    const ended = end(run, row);
    assert.deepEqual(await asked, { kind: "not-read", reason: "Host stopped the read" }, name);
    linear.answer.resolve();
    await ended;
    await run.started.stop();
  }
});

void test("stopping lookups releases a waiting ticket request while Linear has not answered", async () => {
  const linear = linearWithHeldTickets();
  const run = await startWith("ticket-stop", rowsVault([settingsRow("first", "lin_api_a")]), { fetchRequest: linear.fetchRequest, configWork: false });
  await listedOnce(run, ({ incomplete }) => incomplete === null);
  let reply: unknown;
  const waiting = run.started.lookUpTicket("CAI-1").then((settle) => { reply = settle(); });
  await linear.sent;
  run.started.stopLookups();
  await nextTick();
  const released = reply;
  linear.answer.resolve();
  await waiting;
  await run.started.stop();
  assert.deepEqual(released, { outcome: "refused", reason: "unavailable" });
});

void test("each pass asks Linear once whether the connection's webhook is on, the poll never waits for the answer, and removing the connection clears its pause", async () => {
  const [config, settings] = [{ organizationId: randomUUID(), workspace: "config-ws" }, settingsRow("second", "lin_api_b")];
  const hook = ({ organizationId, workspace }: { organizationId: string; workspace: string }) => ({ organizationId, workspace, webhookId: randomUUID(), secret: "5e".repeat(32), createdAt: NOW.toISOString() });
  const stepped = steppedSchedule();
  let answer = Promise.withResolvers<Response>();
  const { fetchRequest, sent } = linearByKey({ lin_api_fixture: { issues: [] }, lin_api_b: { issues: [] } });
  const asked: string[] = [];
  const held = ((url: string, init: RequestInit) => {
    if (!(init.body as string).includes("query WebhookState")) return fetchRequest(url, init);
    asked.push((init.headers as Record<string, string>).authorization!);
    return asked.at(-1) === "lin_api_b" ? Promise.resolve(Response.json({ data: { webhook: { enabled: false, archivedAt: null } } })) : answer.promise;
  }) as typeof fetch;
  const run = await startWith("webhook-state", rowsVault([settings]), { fetchRequest: held, configKeyPath: tokenPath, schedule: stepped.schedule, linearWebhookVault: rowsVault([hook(config), hook(settings)]) });
  const configAsks = () => asked.filter((key) => key === "lin_api_fixture").length;
  const polls = () => sent.filter((call) => call === "lin_api_fixture ProjectIssues").length;
  const pollPast = async (count: number) => {
    while (polls() <= count) {
      stepped.pending.find((entry) => entry.delayMs === 900_000)!.callback();
      await nextTick();
    }
  };
  try {
    while (configAsks() === 0 || run.access.linearUpdatesPaused!().length === 0) await nextTick();
    await pollPast(polls() + 1);
    assert.deepEqual([configAsks(), run.access.linearUpdatesPaused!()], [1, ["second"]], "polls go on while one read waits, and none is stacked behind it");
    answer.resolve(Response.json({ data: { webhook: { enabled: false, archivedAt: null } } }));
    while (run.access.linearUpdatesPaused!().length < 2) await nextTick();
    answer = Promise.withResolvers<Response>();
    answer.resolve(Response.json({ data: { webhook: { enabled: true, archivedAt: null } } }));
    await pollPast(polls());
    while (run.access.linearUpdatesPaused!().length > 1) await nextTick();
    assert.deepEqual(run.access.linearUpdatesPaused!(), ["second"]);
    await run.started.linear!.change([settings], [], () => { assert.deepEqual(run.access.linearUpdatesPaused!(), []); return Promise.resolve(); });
    assert.deepEqual(run.access.linearUpdatesPaused!(), []);
  } finally {
    answer.resolve(Response.json({}));
    await run.started.stop();
  }
});

void test("a round over three projects with nothing changed reads the labels and states once, and logs the hour's use", async () => {
  const store = openStore();
  for (const project of ["project-1", "project-2", "project-3"]) register(store, projectRef("linear-work", project));
  const source: Source = { issues: [issue("a")], teamStates: { team: ["state-backlog"] } };
  await linearRefresher(store, source).refresher.start();
  const quota = new LinearQuota(() => NOW);
  const single = quota.admit("single"); assert.ok("spend" in single);
  quota.settle(single.spend, 7);
  const { refresher, calls, diagnostics } = linearRefresher(store, source, undefined, undefined, quota);
  await refresher.start();
  const asked = (name: string) => calls.filter((call) => call.name === name).length;
  assert.deepEqual([asked("ProjectIssues"), asked("ClassLabels"), asked("WorkspaceStates"), asked("IssueDetails")], [3, 1, 1, 0]);
  // Three project pages at 442 points; the labels, the states and three blocker batches at 100.
  assert.ok(diagnostics.includes("Tracked work: Linear used 8 requests for polls (1826 points) and 1 for single reads and writes (7 points) in the last hour."), inspect(diagnostics));
});

void test("sixty finished tickets due for their links make three link requests", async () => {
  const store = openStore();
  const itemId = register(store);
  const done = Array.from({ length: 60 }, (_, index) => issue(`done-${index}`, "completed", { completedAt: "2026-12-01T09:00:00.000Z" }));
  const { refresher, calls } = linearRefresher(store, { issues: done });
  await refresher.refreshItem(itemId);
  assert.equal(calls.filter((call) => call.name === "IssueLinks").length, 3);
  assert.equal(askedIds(calls, "IssueLinks").length, 60);
});

void test("a class label created after a round is seen by the next one, after a pass that ends well or throws", async () => {
  for (const throws of [false, true]) {
    const store = openStore();
    register(store);
    // The label edit leaves updatedAt alone, so only a fresh label list shows it.
    const ticket = issue("a", "backlog", { labelIds: [classLabel("judgment")], updatedAt: NOW.toISOString() });
    let created = false;
    const { refresher, diagnostics } = linearRefresher(store, () => ({ issues: [ticket], ...created ? {} : { labels: [] } }), undefined, undefined, new LinearQuota(() => NOW));
    const push = diagnostics.push.bind(diagnostics);
    diagnostics.push = (message) => {
      if (throws && !created && String(message).includes("Linear used")) throw new Error("log failed");
      return push(message);
    };
    await refresher.passConnection("linear-work");
    // A pass that throws is logged rather than rejected to its caller.
    assert.equal(diagnostics.some((message) => message instanceof Error && message.message === "log failed"), throws);
    created = true;
    await refresher.passConnection("linear-work");
    const confirmed = stored(membershipOf(store)).confirmed;
    assert.deepEqual(confirmed?.outcome === "read" && confirmed.snapshot.members.map((member) => member.presence === "present" && member.classLabels), [["judgment"]], `throws: ${throws}`);
  }
});

void test("a ready outside ticket's links are read on the ready schedule, and the next step goes from not read to that ticket", async () => {
  const stamping = { roster: [], stamping: new Set(["node"]), notReporting: new Map() };
  const run = mergeSetup({ teams: ["CAI", "PER"], linkedKeel: KEEL_SOURCE, status: statusGithub().status, fleet: () => stamping });
  planOf(run, OUTSIDE_PLAN.slice(0, 1));
  run.outside.tickets.set("PER-1", "unstarted");
  const waits = new ReadyWaits({ hasTeam: () => true, store: run.store, fleet: () => stamping, now: () => NOW.getTime() });
  const answer = () => {
    const { waits: waiting, cannotTell } = waits.answer(run.store.item(run.itemId)!, null);
    return [...waiting.map(({ issueRef }) => issueRef.externalId), ...cannotTell.map(({ reason }) => reason)];
  };
  await run.pass(0);
  assert.deepEqual([run.linksAsked, answer()], [[], ["pull-requests-not-read"]]);
  await run.pass(15);
  assert.deepEqual([run.linksAsked, answer()], [[["uuid-PER-1"]], ["uuid-PER-1"]]);
  await run.refresher.stop();
});

/** A review store that answers at once with each asked ticket's check: approved with one requirement of `runs`' run, or approved without any. */
function checkedReviews(runs: Map<string, string>) {
  const read: HostReviewRead = (operation) => {
    const { tickets } = operation.name === "host_reviews" ? operation.arguments : assert.fail(operation.name);
    const checks = tickets.map((ticket) => ({ ticket, check: { approved: 1, asked: 1, at: NOW.toISOString(), ...runs.has(ticket)
      ? { runId: runs.get(ticket)!, result: "approved-with-requirements", requirements: [{ seatId: "codex", count: 1 }] } : { runId: "clean", result: "approved" } } }));
    return Promise.resolve({ outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ tickets: checks, pullRequests: [] }) }] } });
  };
  return read;
}

void test("only an unstarted judgment ticket approved with requirements is described, again when it or its check changes", async () => {
  const runs = new Map([["CAI-1", "run-1"], ["CAI-3", "run-1"], ["CAI-4", "run-1"]]);
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: checkedReviews(runs) });
  for (const [id, category] of [["1", "unstarted"], ["2", "unstarted"], ["3", "started"], ["4", "unstarted"]] as const) {
    run.link(id, [], X, category);
    run.members.at(-1)!.classLabels = [id === "4" ? "standard" : "judgment"];
  }
  run.descriptions.texts.set("1", "## Approach requirements, run run-1\n- codex 1");
  await run.refresher.start();
  await until(() => run.store.ticketRequirements("linear-work").size > 0);
  const outcome = () => run.store.ticketRequirements("linear-work").get("1")?.answer?.verdict.outcome;
  assert.deepEqual([run.descriptions.asked, outcome()], [[["1"]], "in-ticket"]);
  await run.pass(6);
  assert.equal(run.descriptions.asked.length, 1, "an unchanged ticket is not read again");
  run.members[0]!.completedAt = new Date(NOW.getTime() + 7 * MINUTE).toISOString();
  run.descriptions.texts.set("1", "rewritten");
  await run.pass(8);
  assert.deepEqual([run.descriptions.asked.length, outcome()], [2, "not-in-ticket"]);
  runs.set("CAI-1", "run-2");
  run.fireDue(10);
  await until(() => run.descriptions.asked.length === 3);
  await run.refresher.idle();
  run.members[0]!.category = "started";
  await run.pass(11);
  assert.deepEqual([run.descriptions.asked.length, run.store.ticketRequirements("linear-work").size], [3, 0], "a ticket that leaves the set loses its answer");
  await run.refresher.stop();
});

void test("an unchanged ticket's description is read again once its answer has aged", async () => {
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: checkedReviews(new Map([["CAI-1", "run-1"]])) });
  run.link("1", [], X, "unstarted");
  run.members.at(-1)!.classLabels = ["judgment"];
  await run.refresher.start();
  run.fireDue(5);
  await until(() => run.store.ticketRequirements("linear-work").size === 1);
  await run.pass(10);
  assert.equal(run.descriptions.asked.length, 1);
  await run.pass(50);
  assert.deepEqual(run.descriptions.asked, [["1"], ["1"]]);
  await run.refresher.stop();
});

void test("one failed description read leaves the other answers and is asked again on the next pass", async () => {
  const run = mergeSetup({ intervalMs: 600 * MINUTE, readReviewHistory: checkedReviews(new Map([["CAI-1", "run-1"], ["CAI-2", "run-1"]])) });
  for (const id of ["1", "2"]) {
    run.link(id, [], X, "unstarted");
    run.members.at(-1)!.classLabels = ["judgment"];
  }
  run.descriptions.texts.set("2", { reason: "unreachable" });
  await run.refresher.start();
  await until(() => run.store.ticketRequirements("linear-work").size === 2);
  assert.ok(run.diagnostics.includes("Tracked work: asked linear-work for 2 ticket descriptions: 1 answered, 1 failed, 1 requests, 11 points."));
  await run.refresher.idle();
  assert.deepEqual(run.descriptions.asked[0], ["1", "2"]);
  const before = run.descriptions.asked.length;
  await run.pass(6);
  assert.deepEqual(run.descriptions.asked.slice(before), [["2"]]);
  assert.deepEqual([...run.store.ticketRequirements("linear-work")].map(([id, { answer, failure }]) => [id, answer?.verdict.outcome ?? null, failure?.reason ?? null]), [["1", "not-in-ticket", null], ["2", null, "unreachable"]]);
  run.refresher.reconcile(new TrackerDriverRegistry(new Map()), new Map());
  assert.equal(run.store.ticketRequirements("linear-work").size, 0, "a removed connection's answers go");
  await run.refresher.stop();
});

void test("CAI-7434: a pass reads what an open pull request's target branch requires, once an hour", async () => {
  let asked = 0, branchAsked = 0;
  const required = { repository: { nameWithOwner: "trig-point/cairn", pr0: { state: "OPEN", baseRefName: "main", baseRef: { rules: { totalCount: 0, nodes: [] } } } } };
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 }, status: () => Promise.resolve(statusReply("SUCCESS")),
    required: (url) => {
      if (!(url as string).includes("/branches/")) { asked++; return Promise.resolve(Response.json({ data: required })); }
      branchAsked++;
      return Promise.resolve(Response.json({ protection: { enabled: false } }));
    } });
  run.link("active", [cairnPr(1)], X, "started");
  await run.poll(0);
  run.fireDue(2);
  await run.refresher.idle();
  await run.pass(3);
  await run.pass(62);
  assert.equal(asked, 1);
  await run.pass(63);
  assert.deepEqual([asked, branchAsked], [2, 2]);
  assert.equal(run.store.requiredChecks("trig-point/cairn", "main").answer, "nothing-required");
  assert.deepEqual(run.diagnostics.filter((line) => String(line).includes("required checks")), ["Tracked work: required checks of trig-point/cairn at main: nothing is required."]);
  await run.refresher.stop();
});

const RENAMED_LINK = { githubId: 7, present: "new-owner/engine", first: "trig-point/cairn", names: ["trig-point/cairn", "new-owner/engine"] };
/** A review store that answers each read with the next reply; a read past the last one fails. */
function linkedReviews(...replies: (readonly (typeof RENAMED_LINK)[])[]) {
  const answered: number[] = [];
  const read: HostReviewRead = () => {
    const links = replies[answered.length];
    answered.push(answered.length);
    return Promise.resolve(links === undefined ? { outcome: "data-host-unreachable" } as unknown as Awaited<ReturnType<HostReviewRead>>
      : { outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ pullRequests: [], tickets: [], links }) }] } });
  };
  return { read, answered };
}

void test("the repository links are read at start, kept without the data host after a restart, and cleared with the last one, with nothing to ask for", async () => {
  const path = storePath();
  /** One host run over the same store file: starts, lets the first read end, stops and says which name the host then uses. */
  const run = async (reviews: ReturnType<typeof linkedReviews>) => {
    const store = openStore(path);
    const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map()), now: () => NOW, schedule: steppedSchedule().schedule, readReviewHistory: reviews.read, diagnostics: () => {} });
    await refresher.start();
    await nextTick();
    const present = storedRepositoryNames(store).present("trig-point/cairn");
    await refresher.stop();
    return [reviews.answered.length, present];
  };
  assert.deepEqual(await run(linkedReviews([RENAMED_LINK])), [1, "new-owner/engine"]);
  assert.deepEqual(await run(linkedReviews()), [1, "new-owner/engine"]);
  assert.deepEqual(await run(linkedReviews([])), [1, "trig-point/cairn"]);
});

void test("a reviews row stored before links were sent still reads, with no names", () => {
  const store = openStore();
  const begun = store.beginRefresh(REVIEWS_SUBJECT, { role: "reviews" }, NOW.toISOString());
  assert.ok(begun.kind === "begun");
  store.commitRefresh(begun.ticket, { outcome: "read", snapshot: { pullRequests: [], tickets: [] }, readAt: NOW.toISOString(), sourceChangedAt: null });
  const row = store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  assert.ok("latest" in row && row.confirmed?.outcome === "read");
  assert.equal(storedRepositoryNames(store).present("trig-point/cairn"), "trig-point/cairn");
});

/** Stores a reviews answer as an earlier read left it. */
function storeReviews(store: TrackedWorkStore, links: readonly (typeof RENAMED_LINK)[]): void {
  const begun = store.beginRefresh(REVIEWS_SUBJECT, { role: "reviews" }, NOW.toISOString());
  assert.ok(begun.kind === "begun");
  store.commitRefresh(begun.ticket, { outcome: "read", snapshot: { pullRequests: [], tickets: [], links: [...links] }, readAt: NOW.toISOString(), sourceChangedAt: null });
}

for (const [title, refused, expected] of [
  ["a repository moved to another owner is read with no access for the old owner", "trig-point", ["read", ["new-owner"]]],
  ["no access for a moved repository's new owner is recorded and named as that owner's", "new-owner", ["no-access", []]],
] as const) {
  void test(title, async () => {
    const run = mergeSetup();
    storeReviews(run.store, [RENAMED_LINK]);
    run.owners.set(refused, { kind: "none" } as never);
    run.link("done", ["new-owner/engine#1"]);
    await run.refresher.refreshItem(run.itemId);
    const [row] = run.rows("trig-point/cairn#1");
    assert.deepEqual([row?.latest.outcome === "read" ? "read" : row?.latest.failure, run.calls.map(({ owner }) => owner)], expected);
    const { selection } = run.page();
    assert.deepEqual(selection.kind === "project" ? selection.detail.noAccess : selection.kind, refused === "new-owner" ? ["new-owner"] : undefined);
    await run.refresher.stop();
  });
}

/** One refresher over `store` with no connection, after the read at start has ended. */
async function startedWith(store: TrackedWorkStore, reviews: ReturnType<typeof linkedReviews>): Promise<void> {
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map()), now: () => NOW, schedule: steppedSchedule().schedule, readReviewHistory: reviews.read, diagnostics: () => {} });
  await refresher.start();
  await nextTick();
  await refresher.stop();
}

void test("the maps are told of each stored review answer, with its links already readable", async () => {
  const store = openStore();
  const seen: string[] = [];
  const refresher = new TrackedWorkRefresher({ store, policies: NO_POLICIES, registry: new TrackerDriverRegistry(new Map()), now: () => NOW, schedule: steppedSchedule().schedule,
    readReviewHistory: linkedReviews([RENAMED_LINK]).read, diagnostics: () => {}, onReviewsStored: () => seen.push(storedRepositoryNames(store).present("trig-point/cairn")) });
  await refresher.start();
  await nextTick();
  await refresher.stop();
  assert.deepEqual(seen, ["new-owner/engine"]);
});

void test("a failed read at start is not stored, so the last answer stands", async () => {
  const store = openStore();
  storeReviews(store, [RENAMED_LINK]);
  const before = store.readObservation(REVIEWS_SUBJECT, { role: "reviews" });
  const offline = linkedReviews();
  await startedWith(store, offline);
  assert.deepEqual([offline.answered.length, store.readObservation(REVIEWS_SUBJECT, { role: "reviews" })], [1, before]);
});

void test("a name that leaves the links takes the pull request statuses filed under that link with it", async () => {
  const store = openStore();
  const chain = { ...RENAMED_LINK, names: [...RENAMED_LINK.names, "mid/app"] };
  storeReviews(store, [chain]);
  const prs = ["trig-point/cairn#1", "mid/app#2", "other/app#3"].map((externalId) => ({ connectionId: "github-work", externalId }));
  const put = <Scope extends Parameters<TrackedWorkStore["beginRefresh"]>[1]>(subject: ExternalRef, scope: Scope, snapshot: unknown) => {
    const begun = store.beginRefresh(subject, scope, NOW.toISOString());
    assert.ok(begun.kind === "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", readAt: NOW.toISOString(), sourceChangedAt: null, snapshot } as never).kind, "accepted");
  };
  for (const prRef of prs) {
    put(prRef, { role: "pr-status" }, { repositoryRef: { connectionId: "github-work", externalId: prRef.externalId.split("#")[0]! }, state: "merged", draft: false, checks: "passed", headOid: "a".repeat(40) });
  }
  const [mine, other] = ["1", "2"].map((externalId) => ({ connectionId: "linear-work", externalId }));
  put(mine!, { role: "open-links" }, { links: [{ prRef: prs[0]!, addresses: ["new-owner/engine#1"] }] });
  put(other!, { role: "open-links" }, { links: [{ prRef: prs[2]! }] });
  put(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { pullRequests: [], unnamedRounds: [] });
  const stored = () => [...prs.map((prRef) => "latest" in store.readObservation(prRef, { role: "pr-status" })),
    ...[mine!, other!].map((ticket) => "latest" in store.readObservation(ticket, { role: "open-links" })),
    "latest" in store.readObservation(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" })];
  await startedWith(store, linkedReviews([chain]));
  assert.deepEqual(stored(), [true, true, true, true, true, true]);
  await startedWith(store, linkedReviews([RENAMED_LINK]));
  assert.deepEqual(stored(), [true, false, true, true, true, false], "only the name that left the chain");
  put(REVIEW_TOKENS_SUBJECT, { role: "review-tokens" }, { pullRequests: [], unnamedRounds: [] });
  await startedWith(store, linkedReviews([]));
  assert.deepEqual(stored(), [false, false, true, false, true, false]);
});

void test("a kept token count of a renamed repository is returned under the name that was asked", async () => {
  const counts = (repository: string, number: number) => ({ repository, number, rounds: 1, counted: 0, uncounted: 1, withoutPool: 0, newInput: null, cachedInput: null, output: null });
  let batch = 0;
  const read: HostReviewRead = () => Promise.resolve(batch++ === 0
    ? { outcome: "tool-result", result: { content: [{ type: "text", text: JSON.stringify({ tokens: { pullRequests: [], unnamedRounds: [] } }) }] } }
    : { outcome: "data-host-unreachable" } as unknown as Awaited<ReturnType<HostReviewRead>>);
  const asked = { pullRequests: Array.from({ length: REVIEW_TOKENS_BATCH + 1 }, (_, index) => ({ repository: "trig-point/cairn", number: index + 1 })), since: NOW.toISOString() };
  const result = await readReviewTokens(read, asked, { pullRequests: [counts("new-owner/engine", REVIEW_TOKENS_BATCH + 1)], unnamedRounds: [] }, new AbortController().signal, () => NOW,
    (repository) => repository === "new-owner/engine" ? "trig-point/cairn" : repository);
  assert.deepEqual(result.outcome === "read" ? result.snapshot.pullRequests.map(({ repository }) => repository) : result.outcome, ["trig-point/cairn"]);
});

void test("an address removed before the ticket was completed again does not vouch for itself", async () => {
  const run = mergeSetup();
  const address = "trig-point/cairn#1";
  const read = async (minutes: number, prs: string[]) => {
    Object.assign(run.members[0]!, { prs, completedAt: new Date(NOW.getTime() + minutes * MINUTE).toISOString() });
    await run.pass(minutes);
    const links = run.store.listObservations("links", { connectionId: "linear-work", externalId: "done" })
      .flatMap(({ confirmed }) => confirmed?.outcome === "read" ? [confirmed] : []).sort((left, right) => Date.parse(right.readAt) - Date.parse(left.readAt));
    return links[0]!.snapshot.links.map(({ prRef }) => prRef.externalId);
  };
  run.link("done", [address]);
  assert.deepEqual(await read(1, [address]), [address]);
  // The reopened ticket's open links no longer hold the address, and that read is the newest.
  const issue = { connectionId: "linear-work", externalId: "done" };
  const begun = run.store.beginRefresh(issue, { role: "open-links" }, new Date(NOW.getTime() + 2 * MINUTE).toISOString());
  assert.ok(begun.kind === "begun");
  run.store.commitRefresh(begun.ticket, { outcome: "read", readAt: new Date(NOW.getTime() + 2 * MINUTE).toISOString(), sourceChangedAt: null, snapshot: { links: [] } });
  storeReviews(run.store, [RENAMED_LINK]);
  assert.deepEqual(await read(3, [address]), ["trig-point/cairn~waiting#1"]);
  await run.refresher.stop();
});

void test("CAI-7434: a renamed repository's required checks are asked under its present name and stored under the linked one", async () => {
  const urls: string[] = [];
  const required = { repository: { nameWithOwner: "new-owner/engine", pr0: { state: "OPEN", baseRefName: "main", baseRef: { rules: { totalCount: 0, nodes: [] } } } } };
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 },
    required: (url) => {
      urls.push(url as string);
      return Promise.resolve(Response.json((url as string).includes("/branches/") ? { protection: { enabled: false } } : { data: required }));
    } });
  storeReviews(run.store, [RENAMED_LINK]);
  run.states.set("new-owner/engine#1", "open");
  run.link("done", ["new-owner/engine#1"]);
  await run.pass(1);
  assert.equal(run.store.requiredChecks("trig-point/cairn", "main").answer, "nothing-required");
  assert.match(urls.at(-1)!, /\/repos\/new-owner\/engine\/branches\/main$/u);
  await run.refresher.stop();
});

void test("CAI-7434: an open pull request of a finished ticket has its target branch read", async () => {
  const required = { repository: { nameWithOwner: "trig-point/cairn", pr0: { state: "OPEN", baseRefName: "main", baseRef: { rules: { totalCount: 0, nodes: [] } } } } };
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 },
    required: (url) => Promise.resolve(Response.json((url as string).includes("/branches/") ? { protection: { enabled: false } } : { data: required })) });
  run.states.set(cairnPr(1), "open");
  run.link("done", [cairnPr(1)]);
  await run.pass(1);
  assert.equal(run.store.requiredChecks("trig-point/cairn", "main").answer, "nothing-required");
  await run.refresher.stop();
});

void test("CAI-7434: a hold aborts the connection's required checks read", async () => {
  const asked = Promise.withResolvers<AbortSignal>();
  const run = mergeSetup({ intervalMs: MINUTE, caps: { pointsSharePercent: 100 }, status: () => Promise.resolve(statusReply("SUCCESS")),
    required: (_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason as Error));
      asked.resolve(signal);
    }) });
  run.link("active", [cairnPr(1)], X, "started");
  const passing = run.pass(1);
  const signal = await asked.promise;
  await run.refresher.hold("linear-work");
  // The request's own time limit would end it too, under another name.
  assert.equal((signal.reason as Error).name, "AbortError");
  await passing;
  await run.refresher.stop();
});
