import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveArchitectureStorePath } from "@cairn/contract/config";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { CONNECTOR_PROTOCOL_VERSION_MIN, type StartAttemptActionResult } from "@cairn/contract/fleet";
import type { RefreshScope } from "@cairn/contract/tracked-work";
import { ArchitectureStore, seedRepositories, startSightings } from "../src/architecture-store.ts";
import type { StartReply } from "../src/connector-uplink/machine-authority.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { SPAWN_NODE_ID, spawnHarness } from "./fleet-spawn-harness.mts";

const REPOSITORY = "trig-point/cairn";
const PANE = { workspaceId: "workspace", paneId: "pane", terminalId: "terminal" };
const EARLY = "2026-12-01T00:00:00.000Z";
const LATE = "2026-12-02T00:00:00.000Z";

async function scratch(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-architecture-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, "fleet.json");
  const path = resolveArchitectureStorePath(statePath);
  const diagnostics: string[] = [];
  const report = (message: string) => { diagnostics.push(message); };
  return { statePath, path, diagnostics, report, store: new ArchitectureStore(path, report) };
}

async function repositories(path: string): Promise<unknown> {
  return (JSON.parse(await readFile(path, "utf8")) as { repositories: unknown }).repositories;
}

function seen(at: string) { return { [REPOSITORY]: { firstSeenAt: at, lastSeenAt: at } }; }

function bound(start: "consumed" | "revoked", repository: string | undefined = REPOSITORY): StartAttemptActionResult {
  return { kind: "bound", pane: PANE, start, receipt: { result: { agentId: PANE.terminalId, paneId: PANE.paneId, sessionId: null,
    ...(repository === undefined ? {} : { repository }) } } };
}

function attemptRead(result: StartAttemptActionResult, attemptId = "attempt"): StartReply {
  return { action: "agent.start.attempt", payload: { attemptId, revoke: true }, result };
}

void test("a consumed start read with revoke after a host restart records one sighting at the original time", async context => {
  const { statePath, path, store, report } = await scratch(context);
  const open = () => LaneReservations.open(`${statePath}.lane-attempts.sqlite`, undefined, () => assert.fail("Unexpected occupancy read"));
  const first = open();
  const claim = first.claim({ requestId: "spawn", nodeId: SPAWN_NODE_ID, name: "lane", kind: "codex" }, { admissionOwner: "owner", ticket: "CAI-1" });
  assert.ok(claim !== undefined && "reserve" in claim);
  const reservation = claim.reserve();
  reservation.beforeCreate();
  reservation.bind(PANE);
  reservation.beforeStart({});
  const startedAt = first.startedAt(reservation.id);
  assert.ok(startedAt);
  // The reply is lost: nothing is delivered before the host goes down.
  first.close();

  const restarted = open();
  const harness = spawnHarness(SPAWN_NODE_ID, {
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
    onStartReply: startSightings({ store, startedAt: id => restarted.startedAt(id), diagnostics: report, now: () => new Date(LATE) }),
  });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: bound("consumed") });
  assert.ok(await harness.port.recoverAttempt(SPAWN_NODE_ID, reservation.id));
  await store.written();
  assert.deepEqual(harness.dispatcher.payloads.at(-1), { attemptId: reservation.id, revoke: true });
  restarted.close();
  assert.deepEqual(await repositories(path), seen(startedAt));
});

void test("repeated reads of one attempt keep the first sighting", async context => {
  const { path, store, report } = await scratch(context);
  const times = [EARLY, LATE];
  const observe = startSightings({ store, startedAt: () => times.shift() ?? LATE, diagnostics: report });
  for (let read = 0; read < 10; read += 1) observe(attemptRead(bound("consumed")));
  await store.written();
  assert.deepEqual(await repositories(path), seen(EARLY));
});

void test("a revoked reply or one without a repository records nothing", async context => {
  const { path, store, report } = await scratch(context);
  const observe = startSightings({ store, startedAt: () => EARLY, diagnostics: report });
  observe(attemptRead(bound("revoked")));
  observe(attemptRead({ kind: "revoked" }, "other"));
  observe({ action: "agent.start", payload: { paneId: PANE.paneId, name: "lane", kind: "codex", args: [] },
    result: { agentId: PANE.terminalId, paneId: PANE.paneId, sessionId: null } });
  await store.written();
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

void test("a recovered start with no saved time records nothing and says so once", async context => {
  const { path, store, diagnostics, report } = await scratch(context);
  const observe = startSightings({ store, startedAt: () => undefined, diagnostics: report });
  observe(attemptRead(bound("consumed")));
  observe(attemptRead(bound("consumed")));
  await store.written();
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.deepEqual(diagnostics, ["Repository sighting dropped: start attempt has no saved time"]);
});

void test("a live start reply with no reservation is dated now", async context => {
  const { path, store, report } = await scratch(context);
  const observe = startSightings({ store, startedAt: () => assert.fail("Unexpected lookup"), diagnostics: report, now: () => new Date(LATE) });
  observe({ action: "agent.start", payload: { paneId: PANE.paneId, name: "lane", kind: "codex", args: [] },
    result: { agentId: PANE.terminalId, paneId: PANE.paneId, sessionId: null, repository: REPOSITORY } });
  await store.written();
  assert.deepEqual(await repositories(path), seen(LATE));
});

void test("a later start moves only the last sighting and an earlier one only the first", async context => {
  const { path, store } = await scratch(context);
  store.record(REPOSITORY, EARLY);
  store.record(REPOSITORY, LATE);
  await store.written();
  assert.deepEqual(await repositories(path), { [REPOSITORY]: { firstSeenAt: EARLY, lastSeenAt: LATE } });
  const earliest = "2026-11-01T00:00:00.000Z";
  store.record(REPOSITORY, earliest);
  await store.written();
  assert.deepEqual(await repositories(path), { [REPOSITORY]: { firstSeenAt: earliest, lastSeenAt: LATE } });
});

void test("a sighting write carries the stored keys it does not own", async context => {
  const { path, store } = await scratch(context);
  const maps = { [REPOSITORY]: { commit: "kept" } };
  await writeFile(path, JSON.stringify({ version: 1, repositories: {}, maps }));
  store.record(REPOSITORY, EARLY);
  await store.written();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, repositories: seen(EARLY), maps });
});

void test("a store file this version cannot read is left unchanged", async context => {
  for (const [name, text] of [["corrupt", "{"], ["newer", JSON.stringify({ version: 2, repositories: {} })]] as const) await context.test(name, async nested => {
    const { path, store, diagnostics } = await scratch(nested);
    await writeFile(path, text);
    store.record(REPOSITORY, EARLY);
    await store.written();
    assert.equal(await readFile(path, "utf8"), text);
    assert.equal(diagnostics.length, 1);
  });
});

void test("a sighting that cannot be written is reported and never thrown", async context => {
  const { path, diagnostics, report } = await scratch(context);
  const folder = join(dirname(path), "store");
  const file = join(folder, "store.json");
  const store = new ArchitectureStore(file, report);
  store.record(REPOSITORY, EARLY);
  await store.written();
  await rm(folder, { recursive: true });
  await writeFile(folder, "a file, so nothing can be made under it");
  const unwritten = "trig-point/unwritten";
  store.record(unwritten, LATE);
  await store.written();
  assert.equal(diagnostics.length, 1);
  await rm(folder);
  await mkdir(folder);
  const latest = "2026-12-03T00:00:00.000Z";
  store.record(unwritten, latest);
  await store.written();
  assert.deepEqual(await repositories(file), { ...seen(EARLY), [unwritten]: { firstSeenAt: LATE, lastSeenAt: latest } });
});

void test("a layout setting is kept per repository, and one that cannot be written is refused and not held", async context => {
  const { path, report, diagnostics } = await scratch(context);
  const folder = join(dirname(path), "layouts");
  const file = join(folder, "store.json");
  const store = new ArchitectureStore(file, report);
  store.record(REPOSITORY, EARLY);
  const map = { checkedAt: EARLY };
  store.saveMap(REPOSITORY, map);
  assert.deepEqual([await store.saveLayout(REPOSITORY, "force"), await store.saveLayout("octo/other", "layered")], [true, true]);
  const reopened = new ArchitectureStore(file, report);
  assert.deepEqual([...(await reopened.layouts()) ?? []], [[REPOSITORY, "force"], ["octo/other", "layered"]]);
  assert.deepEqual(await repositories(file), seen(EARLY));
  assert.deepEqual([...(await reopened.maps()) ?? []], [[REPOSITORY, map]]);
  await rm(folder, { recursive: true });
  await writeFile(folder, "a file, so nothing can be made under it");
  assert.equal(await reopened.saveLayout(REPOSITORY, "layered"), false);
  assert.equal(diagnostics.length, 1);
  assert.equal((await reopened.layouts())?.get(REPOSITORY), "force");
  await writeFile(path, "{");
  assert.equal(await new ArchitectureStore(path, report).saveLayout(REPOSITORY, "force"), false);
  assert.equal(await readFile(path, "utf8"), "{");
});

/** A real tracked-work store whose reads are committed as the refresher commits them. */
async function trackedWork(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-architecture-tracked-"));
  const opened = TrackedWorkStore.open(join(directory, "tracked-work"));
  assert.equal(opened.kind, "opened");
  const { store } = opened;
  // One hook: the store must close before Windows lets its folder go.
  context.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const commit = (externalId: string, scope: RefreshScope, snapshot: object, readAt: string) => {
    const begun = store.beginRefresh({ connectionId: "c", externalId }, scope, EARLY);
    assert.equal(begun.kind, "begun");
    assert.equal(store.commitRefresh(begun.ticket, { outcome: "read", snapshot, readAt, sourceChangedAt: "2026-01-01T00:00:00.000Z" } as never).kind, "accepted");
  };
  return { store, commit };
}

const completion = { sourceChangedAt: EARLY, sequence: 1, startedAt: EARLY };
const link = (externalId: string) => ({ prRef: { connectionId: "github", externalId } });

void test("the seed adds tracked-work repositories at the time each row was read, and a rerun adds nothing", async context => {
  const { path, store } = await scratch(context);
  const tracked = await trackedWork(context);
  tracked.commit("project", { role: "project" }, { name: "Board", url: `${GITHUB_WEB_ORIGIN}/board`,
    keelSource: { repository: "Octo/Keel", changeId: "board" } }, EARLY);
  tracked.commit("issue", { role: "links", completion }, { links: [link("octo/linked#7")] }, LATE);
  tracked.commit("octo/linked#7", { role: "merge", memberRef: { connectionId: "c", externalId: "issue" }, completion, linkGeneration: 1 },
    { repositoryRef: { connectionId: "github", externalId: "octo/merged" }, state: "open" }, LATE);
  seedRepositories(store, tracked.store);
  await store.written();
  const at = (time: string) => ({ firstSeenAt: time, lastSeenAt: time });
  const seeded = { "octo/keel": at(EARLY), "octo/linked": at(LATE), "octo/merged": at(LATE) };
  assert.deepEqual(await repositories(path), seeded);
  tracked.commit("later", { role: "links", completion }, { links: [link("octo/added-after#1")] }, LATE);
  const rerun = new ArchitectureStore(path, message => assert.fail(message));
  seedRepositories(rerun, tracked.store);
  await rerun.written();
  assert.deepEqual(await repositories(path), seeded);
});

void test("a tracked-work store that cannot open or be read leaves no marker, so the next start seeds", async context => {
  const { path, store, diagnostics } = await scratch(context);
  seedRepositories(store, undefined);
  seedRepositories(store, { repositoryReads: () => { throw new Error("Tracked work row unreadable"); } });
  await store.written();
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(diagnostics.length, 3);
  seedRepositories(store, { repositoryReads: source => source === "links" ? [{ repository: REPOSITORY, at: EARLY }] : [] });
  await store.written();
  assert.deepEqual(await repositories(path), seen(EARLY));
});

void test("a sighting write leaves a stored map as it was, and a map of unknown form counts as none", async context => {
  const { path, store } = await scratch(context);
  const map = { checkedAt: EARLY, decided: { commit: "a".repeat(40), outcome: "no-map" as const } };
  await writeFile(path, JSON.stringify({ version: 1, repositories: {}, maps: { "owner/odd": { checkedAt: 7 } } }));
  store.saveMap(REPOSITORY, map);
  store.record(REPOSITORY, LATE);
  await store.written();
  const reread = new ArchitectureStore(path, () => {});
  assert.deepEqual([...await reread.maps() ?? []], [[REPOSITORY, map]]);
});

void test("a chain of two moves ends at the last name, and a loop or a move to itself is no move", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-architecture-moves-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "architecture.json");
  const entry = (movedTo?: string) => ({ firstSeenAt: EARLY, lastSeenAt: EARLY, movedTo });
  // Loops reach the store only through a file written by hand.
  await writeFile(path, JSON.stringify({ version: 1, repositories: {
    "first/repo": entry(), "second/repo": entry(), "third/repo": entry(),
    "loop/one": entry("loop/two"), "loop/two": entry("loop/one"), "self/repo": entry("self/repo"), "bad/repo": entry("not a repository"),
  } }));
  const store = new ArchitectureStore(path, message => assert.fail(message));
  for (const [from, to] of [["first/repo", "second/repo"], ["second/repo", "third/repo"]]) store.saveMove(from!, to);
  const listed = await store.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual(listed.repositories.map(each => each.repository), ["third/repo", "loop/one", "loop/two", "self/repo", "bad/repo"]);
  assert.deepEqual([...listed.moved], [["first/repo", "third/repo"], ["second/repo", "third/repo"]]);
  store.saveMove("third/repo", "first/repo");
  const back = await store.list();
  assert.ok(back.kind === "read");
  assert.deepEqual([...back.moved], [["second/repo", "first/repo"], ["third/repo", "first/repo"]]);
  // A name GitHub calls present drops an older move of its own, even one that leads elsewhere.
  store.saveMove("loop/one", "second/repo");
  const present = await store.list();
  assert.ok(present.kind === "read");
  assert.deepEqual([...present.moved], [["third/repo", "first/repo"], ["loop/one", "second/repo"], ["loop/two", "second/repo"]]);
});
