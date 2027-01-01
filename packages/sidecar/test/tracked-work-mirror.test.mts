import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { KeelSource } from "@cairn/contract/tracked-work";
import { TrackerDriverRegistry } from "../src/tracked-work-drivers.ts";
import { LinearDriver, type LinearDriverConnection } from "../src/tracked-work-linear.ts";
import { connectionPolicy, keyFileSource } from "../src/tracked-work-linear-connections.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { drainMirrors, stageItemMirror } from "../src/tracked-work-mirror.ts";
import { loadItemEvidence } from "../src/tracked-work-read.ts";
import { TrackedWorkRefresher } from "../src/tracked-work-refresh.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { PROJECT_UUID, fakeLinear, issue, type Call, type MirrorSource, type Source } from "./tracked-work-linear-fake.mts";

const directory = mkdtempSync(join(tmpdir(), "tracked-work-mirror-"));
const stores: TrackedWorkStore[] = [];
// Windows cannot delete an open SQLite file, so every store closes before the directory goes.
after(() => {
  for (const store of stores) store.close();
  rmSync(directory, { recursive: true, force: true });
});
const tokenPath = join(directory, "linear.key");
writeFileSync(tokenPath, "lin_api_fixture", { mode: 0o600 });
const START = Date.parse("2026-12-05T12:00:00.000Z");
const INTERVAL_MS = 900_000;
const MAPPED = { "not-started": "status-planned", "in-progress": "status-started" };
const WRITES = new Set(["MirrorSetStatus", "MirrorCreateUpdate"]);
type MutableSource = { -readonly [Key in keyof Source]: Source[Key] };

/** One item on a mirrored project behind the fake Linear; each `boot` is a fresh driver and refresher on the same store, as after a restart. */
function mirrorLab(options: Readonly<{ keelSource?: KeelSource; statuses?: Readonly<Record<string, string>>; quota?: (now: () => Date) => LinearQuota; hold?: (call: string) => Promise<void> | undefined }> = {}) {
  const mirror: MirrorSource = {
    project: { id: PROJECT_UUID, status: { id: "status-paused" }, health: null, archivedAt: null, trashed: false },
    statuses: ["status-planned", "status-started", "status-paused"].map((id) => ({ id, name: id, type: "started", archivedAt: null })),
    updates: [],
  };
  const source: MutableSource = { issues: [issue("a", "started")], mirror };
  const fake = fakeLinear(source);
  const opened = TrackedWorkStore.open(join(directory, `store-${stores.length}.sqlite`));
  if (opened.kind !== "opened") return assert.fail(opened.kind);
  stores.push(opened.store);
  const store = opened.store;
  const registered = store.register({ projectRef: { connectionId: "linear-work", externalId: "tracked-work" }, words: "Ship the mirror", tier: "standard", doneCheck: { kind: "merged-prs" }, ...(options.keelSource === undefined ? {} : { keelSource: options.keelSource }) });
  const itemId = registered.kind === "registered" ? registered.itemId : assert.fail(registered.kind);
  const clock = { at: START };
  const now = () => new Date(clock.at);
  const pending: { delayMs: number; callback: () => void }[] = [];
  const schedule = (delayMs: number, callback: () => void) => {
    const entry = { delayMs, callback };
    pending.push(entry);
    return () => void pending.splice(pending.indexOf(entry), 1);
  };
  const connection: LinearDriverConnection = { reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: INTERVAL_MS / 1000, mirror: { projects: ["tracked-work"], statuses: options.statuses ?? MAPPED } };
  const createDriver = () => new LinearDriver({
      connectionId: "linear-work", connection, keySource: keyFileSource(tokenPath), now, quota: options.quota?.(now) ?? new LinearQuota(now),
      fetchRequest: async (url, init) => {
        await options.hold?.(/(?:query|mutation) (\w+)/u.exec(typeof init.body === "string" ? init.body : "")?.[1] ?? "");
        return fake.fetchRequest(url, init);
      },
  });
  const boot = () => {
    const driver = createDriver();
    return new TrackedWorkRefresher({ store, registry: new TrackerDriverRegistry(new Map([["linear-work", driver]])), policies: new Map([["linear-work", connectionPolicy(connection)]]), now, schedule });
  };
  /** Fires the connection's latest poll timer and waits for its pass and drain. */
  const poll = async (refresher: TrackedWorkRefresher) => {
    pending.findLast((entry) => entry.delayMs === INTERVAL_MS)!.callback();
    await refresher.idle();
  };
  const sent = (from = 0) => fake.calls.slice(from).map((call: Call) => call.name).filter((name) => name.startsWith("Mirror"));
  return { mirror, source, store, itemId, clock, boot, poll, sent, createDriver, now, calls: fake.calls, row: () => store.mirrorRow(itemId)! };
}

void test("CAI-5795: a pass writes the mapped status and one update, and reads both back as synced", async () => {
  const lab = mirrorLab();
  await lab.boot().start();
  const at = new Date(START).toISOString();
  assert.deepEqual(lab.store.readMirror(lab.itemId), { outcome: "synced", reason: null, version: 1, attemptedAt: at, confirmedAt: at });
  assert.deepEqual(lab.sent(), ["MirrorStatuses", "MirrorProject", "MirrorUpdate", "MirrorSetStatus", "MirrorProject", "MirrorCreateUpdate", "MirrorUpdate"]);
  assert.equal((lab.mirror.project as { status: { id: string } }).status.id, "status-started");
  assert.deepEqual(lab.mirror.updates, [{ id: lab.row().clientId, body: "State: In progress\nNext step: CAI-a\nNot stale", project: { id: PROJECT_UUID } }]);
  assert.equal("health" in (lab.calls.find((call) => call.name === "MirrorCreateUpdate")!.variables.input as object), false, "a project with no health leaves it to Linear");
});

void test("a pending ticket move keeps a project from being mirrored as done", () => {
  const lab = mirrorLab();
  const item = lab.store.item(lab.itemId)!;
  const at = new Date(START).toISOString();
  lab.store.recordMoveWorkflow(item.projectRef, new Date(START - 1).toISOString());
  const move = { issue: { ...item.projectRef, externalId: "issue" }, trigger: "merge",
    pullRequest: { connectionId: "github-work", externalId: "example/project#1" }, ticketKey: "EXAMPLE-1", projectId: item.projectRef.externalId,
    mergedAt: at, revision: "1234567", state: { kind: "pending", since: START, failure: null } } as const;
  lab.store.saveTicketMove(move);
  const stage = () => stageItemMirror(lab.store, { projects: [item.projectRef.externalId], statuses: { done: "status-landed" } }, {
    item, evidence: loadItemEvidence(lab.store, item), evaluatedAt: START,
    policy: { refreshIntervalMs: { project: INTERVAL_MS, membership: INTERVAL_MS }, reviewStates: new Map() },
  }, "done");
  stage();
  assert.equal(lab.store.mirrorRow(lab.itemId), undefined);
  lab.store.saveTicketMove({ ...move, state: { kind: "settled", outcome: "left" } });
  stage();
  assert.equal(lab.row().desired.state, "done");
});

void test("the mirror drain leaves an already staged done row alone while a ticket move is pending", async () => {
  const lab = mirrorLab({ statuses: { ...MAPPED, done: "status-started" } });
  const item = lab.store.item(lab.itemId)!;
  const at = lab.now().toISOString();
  lab.store.recordMoveWorkflow(item.projectRef, new Date(START - 1).toISOString());
  lab.store.saveTicketMove({ issue: { ...item.projectRef, externalId: "issue" }, trigger: "merge",
    pullRequest: { connectionId: "github-work", externalId: "example/project#1" }, ticketKey: "EXAMPLE-1", projectId: item.projectRef.externalId,
    mergedAt: at, revision: "1234567", state: { kind: "pending", since: START, failure: null } });
  lab.store.stageMirror(lab.itemId, { targetStatusId: "status-started", state: "done", nextStep: null, stale: false }, "State: Done");
  const mirror = lab.createDriver().mirror;
  assert.ok(mirror);
  const drain = () => drainMirrors({ store: lab.store, mirror, connectionId: item.projectRef.connectionId, now: lab.now, intervalMs: INTERVAL_MS, signal: new AbortController().signal });
  await drain();
  assert.deepEqual(lab.sent(), []);
  assert.equal(lab.row().outcome, "pending");
  lab.clock.at += 2 * INTERVAL_MS;
  await drain();
  assert.equal(lab.row().outcome, "synced");
});

void test("CAI-5795: an interrupted mirror is recovered on the next run, after the status write and after a lost create reply, with one update", async () => {
  for (const lost of ["MirrorSetStatus", "MirrorCreateUpdate"]) {
    const lab = mirrorLab();
    const first = lab.boot();
    lab.source.dropReply = (call) => {
      if (call.name !== lost) return false;
      delete lab.source.dropReply;
      void first.stop();
      return true;
    };
    await first.start();
    await first.stop();
    assert.equal(lab.row().outcome, "pending", `${lost}: an abort records no outcome`);
    assert.notEqual(lost === "MirrorSetStatus" ? lab.row().statusSent : lab.row().updateSent, null, `${lost}: the sent marker survives the restart`);
    const sentBefore = lab.calls.length;
    await lab.boot().start();
    assert.equal(lab.row().outcome, "synced", lost);
    assert.equal(lab.sent(sentBefore).includes(lost), false, `${lost}: the landed mutation is not sent again`);
    assert.equal(lab.mirror.updates.length, 1, `${lost}: exactly one update`);
  }
});

void test("CAI-5795: a state with no mapped status reads not-synchronized and sends nothing to the project", async () => {
  const lab = mirrorLab({ statuses: { "not-started": "status-planned" } });
  await lab.boot().start();
  assert.deepEqual([lab.row().outcome, lab.row().reason], ["not-synchronized", "state-not-mapped"]);
  assert.deepEqual(lab.sent(), []);
});

void test("CAI-5795: a version staged while an older one's status write is in flight waits for a readback, and only the newer update is posted", async () => {
  let release = () => {};
  let reached = () => {};
  const held = new Promise<void>((resolve) => { reached = resolve; });
  const lab = mirrorLab({ hold: (call) => {
    if (call !== "MirrorSetStatus" || lab.row().version !== 1) return undefined;
    reached();
    return new Promise((resolve) => { release = resolve; });
  } });
  const refresher = lab.boot();
  const pass = refresher.start();
  await held;
  lab.source.issues = [issue("a", "backlog")];
  await refresher.refreshItem(lab.itemId);
  assert.deepEqual([lab.row().version, lab.row().statusSent?.version], [2, 1], "the newer version keeps the older unresolved marker");
  const before = lab.calls.length;
  release();
  await pass;
  assert.deepEqual(lab.sent(before), ["MirrorSetStatus", "MirrorProject"], "the held write lands, and the older attempt stops at its next checkpoint");
  const next = lab.calls.length;
  await lab.poll(refresher);
  assert.deepEqual(lab.sent(next), ["MirrorProject", "MirrorUpdate", "MirrorSetStatus", "MirrorProject", "MirrorCreateUpdate", "MirrorUpdate"]);
  assert.equal((lab.mirror.project as { status: { id: string } }).status.id, "status-planned");
  assert.deepEqual(lab.mirror.updates.map((update) => [update.id, update.body]), [[lab.row().clientId, "State: Not started\nNext step: CAI-a\nNot stale"]]);
  assert.equal(lab.row().outcome, "synced");
});

void test("CAI-5795: a hand-edited status is repaired once an interval has passed, with no new update", async () => {
  const lab = mirrorLab();
  const refresher = lab.boot();
  await refresher.start();
  (lab.mirror.project as { status: { id: string } }).status = { id: "status-paused" };
  await lab.poll(refresher);
  assert.equal((lab.mirror.project as { status: { id: string } }).status.id, "status-paused", "no drift check before an interval passes");
  lab.clock.at += INTERVAL_MS;
  const before = lab.calls.length;
  await lab.poll(refresher);
  assert.deepEqual(lab.sent(before).filter((name) => WRITES.has(name)), ["MirrorSetStatus"]);
  assert.equal((lab.mirror.project as { status: { id: string } }).status.id, "status-started");
  assert.equal(lab.mirror.updates.length, 1);
  assert.deepEqual([lab.row().outcome, lab.row().version, lab.row().driftCheckedAt], ["synced", 1, new Date(lab.clock.at).toISOString()]);
});

void test("a scheduled mirror drift check uses polling capacity", async () => {
  let quota: LinearQuota | undefined;
  const lab = mirrorLab({ quota: (now) => quota = new LinearQuota(now) });
  const refresher = lab.boot();
  await refresher.start();
  assert.ok(quota);
  while (quota.usedByKind().single.requests < 250) {
    const admission = quota.admit("single");
    assert.ok("spend" in admission);
    quota.settle(admission.spend, 1);
  }
  lab.clock.at += INTERVAL_MS;
  const before = lab.calls.length;
  await lab.poll(refresher);
  assert.equal(lab.row().driftCheckedAt, new Date(lab.clock.at).toISOString());
  assert.ok(lab.sent(before).includes("MirrorProject"));
  await refresher.stop();
});

void test("CAI-5795: a held connection's drain sends no mirror request until release", async () => {
  const readStarted = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<void>();
  let pauseRead = false;
  const lab = mirrorLab({ hold: (call) => {
    if (!pauseRead || call !== "ProjectIssues") return undefined;
    readStarted.resolve();
    return finishRead.promise;
  } });
  const refresher = lab.boot();
  await refresher.start();
  (lab.mirror.project as { status: { id: string } }).status = { id: "status-paused" };
  lab.clock.at += INTERVAL_MS;
  const before = lab.calls.length;
  const row = lab.row();
  pauseRead = true;
  const pass = lab.poll(refresher);
  await readStarted.promise;
  const held = refresher.hold("linear-work");
  finishRead.resolve();
  await held;
  await pass;
  assert.deepEqual(lab.sent(before), []);
  assert.deepEqual(lab.row(), row);

  refresher.release("linear-work");
  await lab.poll(refresher);
  assert.deepEqual(lab.sent(before).filter((name) => WRITES.has(name)), ["MirrorSetStatus"]);
  assert.equal(lab.row().driftCheckedAt, new Date(lab.clock.at).toISOString());
  await refresher.stop();
});

void test("a quota deferral charges no mirror attempt after its poll catalog", async () => {
  const lab = mirrorLab({ quota: (now) => {
    const quota = new LinearQuota(now);
    for (let spent = 0; spent < 250; spent += 1) {
      const admission = quota.admit("single");
      if ("spend" in admission) quota.settle(admission.spend, 1);
    }
    return quota;
  } });
  await lab.boot().start();
  assert.deepEqual(lab.sent(), ["MirrorStatuses"]);
  assert.deepEqual([lab.row().outcome, lab.row().attempts, lab.row().attemptedAt], ["pending", 0, null]);
});

void test("CAI-5795: a project updatedAt change alone stages no new version and sends no mutation", async () => {
  const lab = mirrorLab();
  const refresher = lab.boot();
  await refresher.start();
  const changedAt = () => {
    const project = lab.store.readObservation({ connectionId: "linear-work", externalId: "tracked-work" }, { role: "project" });
    return "latest" in project ? project.latest.sourceChangedAt : null;
  };
  const first = changedAt();
  lab.source.projectUpdatedAt = "2026-12-05T11:00:00.000Z";
  const before = lab.calls.length;
  await lab.poll(refresher);
  assert.notEqual(changedAt(), first, "the read saw the new updatedAt");
  assert.deepEqual([lab.row().version, lab.sent(before).filter((name) => WRITES.has(name))], [1, []]);
});

void test("the status text of a project with a plan has no next step line", async () => {
  const lab = mirrorLab({ keelSource: { repository: "trig-point/cairn", changeId: "tracked-work-items" } });
  await lab.boot().start();
  assert.deepEqual(lab.mirror.updates.map(({ body }) => body), ["State: In progress\nNot stale"]);
});
