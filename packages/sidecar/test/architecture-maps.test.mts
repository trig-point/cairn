import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { repositoryListResponseSchema, repositoryMapResponseSchema } from "@cairn/contract";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import {
  MAP_OPEN_PULL_MS, MAP_PULLS_PER_CALL, MAP_READ_CAPS, MAP_RETRY_MS, MAP_STALE_MS, REPOSITORY_MAP_FILE, RepositoryMaps,
  type PullRequestLookup, type RepositoryMapSource,
} from "../src/architecture-maps.ts";
import { ArchitectureStore } from "../src/architecture-store.ts";
import { repositoryNames } from "../src/repository-names.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const REPOSITORY = "owner/repo";
const CAIRN = "trig-point/cairn";
const START = Date.parse("2026-12-01T00:00:00.000Z");
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const THIRD = "c".repeat(40);
const CODE = "src/app.ts";

function model(description = "Runs the thing.") {
  return {
    boxes: [{ id: "app", kind: "system", name: "App", technology: "TypeScript", description, details: "Does the work.",
      parent: null, pointers: [{ path: CODE, symbol: "run" }] }],
    connections: [],
    levels: [{ level: null, groups: [{ name: "All", boxes: ["app"] }] }],
  };
}

const goodFiles = (description?: string) => ({ [REPOSITORY_MAP_FILE]: JSON.stringify(model(description)), [CODE]: "function run() {}" });

/** Polls for something no event announces. */
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = performance.now() + TEST_HANG_CEILING_MILLISECONDS;
  while (!await condition()) {
    assert.ok(performance.now() < deadline, "the wait never ended");
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function setup(context: TestContext, options: { text?: string; bundled?: string | undefined; repository?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-repository-maps-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "architecture.json");
  if (options.text !== undefined) await writeFile(path, options.text);
  const store = new ArchitectureStore(path, message => assert.fail(message));
  const repository = options.repository ?? REPOSITORY;
  store.record(repository, new Date(START).toISOString());
  const remote = {
    commit: FIRST,
    files: goodFiles() as Record<string, string>,
    refusal: undefined as string | undefined,
    heads: 0,
    read: [] as string[],
    gate: Promise.resolve(),
    pulls: { kind: "read", open: undefined, merged: undefined, closed: undefined } as PullRequestLookup,
    lookups: [] as string[][],
    /** What a lookup of one name answers, where it differs from `pulls`. */
    answers: new Map<string, PullRequestLookup>(),
    names: new Map<string, string>(),
    asked: [] as string[],
    reported: [] as string[],
    /** The recorded renames; undefined is a host without Tracked work. */
    links: undefined as Parameters<typeof repositoryNames>[0] | undefined,
  };
  const source: RepositoryMapSource = {
    pulls(_owner, repositories) {
      remote.lookups.push([...repositories]);
      return Promise.resolve(repositories.map(each => remote.answers.get(each) ?? remote.pulls));
    },
    movedName(name) {
      remote.asked.push(name);
      return Promise.resolve(remote.names.get(name));
    },
    async head() {
      remote.heads += 1;
      await remote.gate;
      return remote.refusal === undefined ? { kind: "commit", commit: remote.commit } : { kind: "could-not-check", reason: remote.refusal };
    },
    files(_repository, _commit, paths) {
      remote.read.push(...paths);
      return Promise.resolve({ kind: "read", files: new Map(paths.flatMap(file => file in remote.files ? [[file, remote.files[file]!] as const] : [])) });
    },
  };
  let now = START;
  const diagnostics = (message: string) => {
    if (message.startsWith("Repository pull request lookup")) remote.reported.push(message);
    else assert.fail(message);
  };
  const maps = new RepositoryMaps({ store, source, now: () => new Date(now), diagnostics,
    repositoryNames: () => remote.links === undefined ? undefined : repositoryNames(remote.links),
    ..."bundled" in options ? { bundled: options.bundled } : {} });
  const open = async () => {
    const opened = await maps.open(repository);
    assert.ok(opened.kind === "map");
    return repositoryMapResponseSchema.parse(opened.response);
  };
  const row = async () => {
    const listed = await maps.list();
    assert.ok(listed.kind === "read");
    return repositoryListResponseSchema.parse({ repositories: listed.repositories, refreshing: listed.refreshing }).repositories.find(each => each.repository === repository)!;
  };
  /** Opens after `wait`, lets the refresh finish, then reports what a reader sees. */
  const refreshed = async (wait = MAP_STALE_MS) => {
    now += wait;
    await open();
    await maps.settled();
    return { row: await row(), copy: await open() };
  };
  const reply = async () => {
    const listed = await maps.list();
    assert.ok(listed.kind === "read");
    return repositoryListResponseSchema.parse({ repositories: listed.repositories, refreshing: listed.refreshing });
  };
  /** Lists after `wait`, lets the lookup and what it starts finish, then lists again. */
  const looked = async (wait = MAP_STALE_MS) => {
    now += wait;
    await maps.list();
    await maps.settled();
    return row();
  };
  const advance = (wait: number) => { now += wait; };
  return { path, maps, store, source, remote, open, row, refreshed, reply, looked, advance, diagnostics, at: (elapsed: number) => new Date(START + elapsed).toISOString() };
}

void test("an accepted map is served with its commit and read time, behind an answer that did not wait", async context => {
  const { remote, open, maps, row, at } = await setup(context);
  let release = () => {};
  remote.gate = new Promise(resolve => { release = resolve; });
  assert.deepEqual(await open(), { model: null, commit: null, refreshing: true, layout: "layered" });
  release();
  await maps.settled();
  assert.deepEqual(await open(), { model: model(), commit: FIRST, refreshing: false, layout: "layered" });
  assert.deepEqual(await row(), { repository: REPOSITORY, onboarding: { state: "onboarded" }, map: { state: "accepted" },
    lastReadAt: at(0), lastSeenAt: at(0) });
});

void test("a repository is read again only once its copy is stale, and listing reads nothing", async context => {
  const { remote, row, refreshed } = await setup(context);
  await row();
  assert.equal(remote.heads, 0);
  for (const [wait, heads] of [[0, 1], [MAP_STALE_MS - 1, 1], [1, 2]] as const) {
    await refreshed(wait);
    assert.equal(remote.heads, heads);
  }
});

void test("two opens of a stale repository share one refresh", async context => {
  const { remote, open, maps } = await setup(context);
  let release = () => {};
  remote.gate = new Promise(resolve => { release = resolve; });
  const answers = await Promise.all([open(), open()]);
  assert.deepEqual(answers.map(answer => answer.refreshing), [true, true]);
  assert.equal((await open()).refreshing, true);
  release();
  await maps.settled();
  assert.equal(remote.heads, 1);
});

void test("an unchanged default-branch commit reads no files and confirms the copy", async context => {
  const { remote, refreshed, at } = await setup(context);
  await refreshed(0);
  remote.read.length = 0;
  const later = await refreshed();
  assert.deepEqual([remote.heads, remote.read], [2, []]);
  assert.equal(later.row.lastReadAt, at(MAP_STALE_MS));
});

void test("a file gone after an accepted read is not onboarded and keeps the copy", async context => {
  const { remote, refreshed, at } = await setup(context);
  await refreshed(0);
  remote.commit = SECOND;
  delete remote.files[REPOSITORY_MAP_FILE];
  const { row, copy } = await refreshed();
  assert.deepEqual([row.onboarding, row.map, row.lastReadAt], [{ state: "not-onboarded" }, { state: "no-map" }, at(0)]);
  assert.deepEqual([copy.model, copy.commit], [model(), FIRST]);
});

void test("an invalid map draws nothing alone and draws the older accepted copy beside its failure", async context => {
  const { remote, refreshed, at } = await setup(context);
  remote.files = { [REPOSITORY_MAP_FILE]: "{" };
  const alone = await refreshed(0);
  assert.equal(alone.copy.model, null);
  assert.equal(alone.row.map.state, "invalid");
  assert.deepEqual(alone.row.onboarding, { state: "not-onboarded" });
  remote.commit = SECOND;
  remote.files = goodFiles();
  await refreshed();
  remote.commit = THIRD;
  remote.files = { ...goodFiles("x".repeat(121)), [CODE]: "renamed" };
  const newer = await refreshed();
  assert.deepEqual(newer.row.map, { state: "invalid", reason: 'box "app": description is 121 characters, over 120' });
  assert.deepEqual([newer.copy.commit, newer.row.lastReadAt], [SECOND, at(MAP_STALE_MS)]);
});

void test("a read that cannot finish keeps the accepted copy and waits longer each time", async context => {
  const { remote, refreshed, at } = await setup(context);
  await refreshed(0);
  remote.refusal = "rate-limited";
  const failed = await refreshed();
  assert.deepEqual([failed.row.map, failed.row.onboarding, failed.row.lastReadAt], [{ state: "could-not-check", reason: "rate-limited" }, { state: "onboarded" }, at(0)]);
  assert.equal(failed.copy.commit, FIRST);
  for (const [wait, heads] of [[MAP_RETRY_MS - 1, 2], [1, 3], [2 * MAP_RETRY_MS - 1, 3], [1, 4]] as const) {
    await refreshed(wait);
    assert.equal(remote.heads, heads);
  }
  remote.refusal = undefined;
  assert.deepEqual((await refreshed(4 * MAP_RETRY_MS)).row.map, { state: "accepted" });
});

void test("a map or its files over a cap is a fault of the map", async context => {
  const manyPointers = { ...model(), boxes: [{ ...model().boxes[0]!,
    pointers: Array.from({ length: 201 }, (_, index) => ({ path: `f${index}`, symbol: "x" })) }] };
  const sixteenPlusOne = Array.from({ length: 17 }, (_, index) => `part${index}`);
  const manyFiles = { ...model(), boxes: [{ ...model().boxes[0]!, pointers: sixteenPlusOne.map(path => ({ path, symbol: "run" })) }] };
  for (const [name, files] of [
    ["map bytes", { [REPOSITORY_MAP_FILE]: " ".repeat(262_145) }],
    ["pointer files", { [REPOSITORY_MAP_FILE]: JSON.stringify(manyPointers) }],
    ["one file's bytes", { ...goodFiles(), [CODE]: "run".padEnd(524_289) }],
    ["all files' bytes", { [REPOSITORY_MAP_FILE]: JSON.stringify(manyFiles), ...Object.fromEntries(sixteenPlusOne.map(path => [path, "run".padEnd(500_000)])) }],
  ] as const) {
    await context.test(name, async subtest => {
      const { remote, refreshed } = await setup(subtest);
      remote.files = files;
      const { map } = (await refreshed(0)).row;
      assert.ok(map.state === "invalid");
      assert.match(map.reason, /byte limit|too many files/u);
    });
  }
});

void test("a map with outdated links is drawn, names them, counts them and keeps them after a host restart", async context => {
  const { path, remote, refreshed } = await setup(context);
  const gone = { path: "gone.ts", symbol: "run" };
  const drawn = { ...model(), boxes: [{ ...model().boxes[0]!, pointers: [{ path: CODE, symbol: "run" }, gone] }] };
  remote.files = { [REPOSITORY_MAP_FILE]: JSON.stringify(drawn), [CODE]: "renamed" };
  const outdated = [{ path: CODE, symbol: "run" }, gone];
  const { row, copy } = await refreshed(0);
  assert.deepEqual([row.map, row.outdatedLinks], [{ state: "accepted" }, 2]);
  assert.deepEqual(copy, { model: drawn, commit: FIRST, outdated, refreshing: false, layout: "layered" });
  const restarted = new RepositoryMaps({ store: new ArchitectureStore(path, message => assert.fail(message)), diagnostics: message => assert.fail(message) });
  const opened = await restarted.open(REPOSITORY);
  assert.ok(opened.kind === "map" && opened.response.model !== null);
  assert.deepEqual(opened.response.outdated, outdated);
  const listed = await restarted.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual([listed.repositories[0]!.map, listed.repositories[0]!.outdatedLinks], [{ state: "accepted" }, 2]);
});

void test("a refusal saved before outdated links were accepted is decided again at the same commit", async context => {
  const readAt = new Date(START).toISOString();
  const text = JSON.stringify({ version: 1, repositories: {}, maps: { [REPOSITORY]: { checkedAt: readAt, decided: { commit: FIRST, outcome: "invalid", reason: "old" } } } });
  const { remote, refreshed } = await setup(context, { text });
  remote.files = goodFiles("x".repeat(121));
  const fault = { state: "invalid", reason: 'box "app": description is 121 characters, over 120' };
  assert.deepEqual((await refreshed()).row.map, fault);
  remote.read.length = 0;
  assert.deepEqual([(await refreshed()).row.map, remote.read], [fault, []]);
});

void test("a long list of problems is stored as a few short lines", async context => {
  const { remote, refreshed } = await setup(context);
  const box = { ...model().boxes[0]!, id: "x".repeat(1000) };
  remote.files = { ...goodFiles(), [REPOSITORY_MAP_FILE]: JSON.stringify({ ...model(), boxes: Array.from({ length: 100 }, () => box) }) };
  const { map } = (await refreshed(0)).row;
  assert.ok(map.state === "invalid");
  assert.ok(map.reason.length <= MAP_READ_CAPS.problems * (MAP_READ_CAPS.problemLength + 2), String(map.reason.length));
});

void test("a stored map that fails the current check is not drawn, says why, and is read again", async context => {
  const accepted = { model: model("x".repeat(121)), commit: FIRST, readAt: new Date(START).toISOString() };
  const text = JSON.stringify({ version: 1, repositories: {}, maps: { [REPOSITORY]: {
    checkedAt: accepted.readAt, decided: { commit: FIRST, outcome: "accepted" }, accepted } } });
  const { row, open, refreshed } = await setup(context, { text });
  const held = await row();
  assert.deepEqual(held.map, { state: "invalid", reason: 'box "app": description is 121 characters, over 120' });
  assert.equal(held.lastReadAt, null);
  assert.equal((await open()).model, null);
  assert.deepEqual((await refreshed()).row.map, { state: "accepted" });
});

void test("Cairn's bundled map has no read time and is never read, and the reader takes it over in the same shape", async context => {
  const bundled = await setup(context, { repository: CAIRN });
  assert.deepEqual(await bundled.open(), { model: null, commit: null, refreshing: false, layout: "layered" });
  assert.deepEqual(await bundled.row(), { repository: CAIRN, onboarding: { state: "onboarded" }, map: { state: "accepted" },
    lastReadAt: null, lastSeenAt: bundled.at(0) });
  await bundled.maps.settled();
  assert.equal(bundled.remote.heads, 0);
  const swapped = new RepositoryMaps({ store: bundled.store, source: bundled.source, bundled: undefined,
    now: () => new Date(START), diagnostics: message => assert.fail(message) });
  await swapped.open(CAIRN);
  await swapped.settled();
  const opened = await swapped.open(CAIRN);
  assert.ok(opened.kind === "map");
  assert.deepEqual(repositoryMapResponseSchema.parse(opened.response), { model: model(), commit: FIRST, refreshing: false, layout: "layered" });
  const listed = await swapped.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual(repositoryListResponseSchema.parse({ repositories: listed.repositories, refreshing: listed.refreshing }).repositories,
    [{ repository: CAIRN, onboarding: { state: "onboarded" }, map: { state: "accepted" }, lastReadAt: bundled.at(0), lastSeenAt: bundled.at(0) }]);
});

void test("an unrecorded repository is unknown and an unreadable record says so", async context => {
  const { maps } = await setup(context);
  assert.deepEqual(await maps.open("owner/other"), { kind: "unknown" });
  const broken = new ArchitectureStore(join(tmpdir(), "cairn-no-such\0"), () => {});
  const unreadable = new RepositoryMaps({ store: broken, diagnostics: () => {} });
  assert.deepEqual([await unreadable.open(REPOSITORY), await unreadable.list()], [{ kind: "unreadable" }, { kind: "unreadable" }]);
});

void test("a reader that throws is a read that could not finish, and backs off", async context => {
  for (const method of ["head", "files"] as const) {
    const { store, remote, source, at } = await setup(context);
    const diagnostics: string[] = [];
    let now = START;
    const maps = new RepositoryMaps({ store, now: () => new Date(now), diagnostics: message => diagnostics.push(message),
      source: { ...source, [method]: () => { remote.heads += method === "head" ? 1 : 0; return Promise.reject(new Error("socket closed")); } } });
    for (const wait of [0, MAP_RETRY_MS - 1]) {
      now += wait;
      await maps.open(REPOSITORY);
      await maps.settled();
    }
    const stored = (await store.maps())?.get(REPOSITORY);
    assert.deepEqual([stored?.checkedAt, stored?.failure], [at(0), { reason: "Error: socket closed", count: 1 }], method);
    assert.deepEqual([remote.heads, diagnostics], [1, [`Repository map refresh failed for ${REPOSITORY}: Error: socket closed`]], method);
  }
});

void test("a refused copy is read once at its commit, and a later decision is not hidden behind it", async context => {
  const readAt = new Date(START).toISOString();
  const accepted = { model: model("x".repeat(121)), commit: FIRST, readAt };
  const stored = (decided: object) => JSON.stringify({ version: 1, repositories: {}, maps: { [REPOSITORY]: { checkedAt: readAt, decided, accepted } } });
  const stillBad = await setup(context, { text: stored({ commit: FIRST, outcome: "accepted" }) });
  stillBad.remote.files = goodFiles("x".repeat(121));
  await stillBad.refreshed();
  assert.equal(stillBad.remote.read.length, 2);
  await stillBad.refreshed();
  assert.equal(stillBad.remote.read.length, 2);
  const gone = await setup(context, { text: stored({ commit: FIRST, outcome: "no-map" }) });
  const { map, onboarding } = await gone.row();
  assert.deepEqual([map, onboarding], [{ state: "no-map" }, { state: "not-onboarded" }]);
});

void test("stopping during a read ends it and saves nothing", async context => {
  const { store, source } = await setup(context);
  let started = () => {};
  const reading = new Promise<void>(resolve => { started = resolve; });
  const maps = new RepositoryMaps({ store, diagnostics: message => assert.fail(message), source: { ...source,
    head: (_repository, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({ kind: "could-not-check", reason: "aborted" }));
      started();
    }) } });
  await maps.open(REPOSITORY);
  await reading;
  await maps.stop();
  await store.written();
  assert.equal((await store.maps())?.size, 0);
});

void test("Cairn never seen has no row", async context => {
  const { maps } = await setup(context);
  const listed = await maps.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual(listed.repositories.map(row => row.repository), [REPOSITORY]);
});

void test("a repository's layout is answered with its map, Cairn's with no sighting, and an unrecorded repository is refused", async context => {
  const { maps, store } = await setup(context);
  const layoutOf = async (repository: string) => {
    const opened = await maps.open(repository);
    return opened.kind === "map" ? opened.response.layout : opened.kind;
  };
  assert.equal(await maps.setLayout(REPOSITORY, "force"), "saved");
  assert.deepEqual([await layoutOf(REPOSITORY), await layoutOf(CAIRN)], ["force", "layered"]);
  assert.equal(await maps.setLayout(CAIRN, "force"), "saved");
  assert.equal(await layoutOf(CAIRN), "force");
  assert.equal(await maps.setLayout("owner/other", "force"), "unknown");
  assert.equal((await store.layouts())?.has("owner/other"), false);
  await maps.settled();
  const directory = await mkdtemp(join(tmpdir(), "cairn-unwritten-layout-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const folder = join(directory, "store");
  const unwritable = new RepositoryMaps({ store: new ArchitectureStore(join(folder, "store.json"), () => {}), diagnostics: () => {} });
  assert.equal((await unwritable.open(CAIRN)).kind, "map");
  await writeFile(folder, "a file, so nothing can be made under it");
  assert.equal(await unwritable.setLayout(CAIRN, "force"), "unwritten");
});

const pull = (number: number) => `${GITHUB_WEB_ORIGIN}/owner/repo/pull/${number}`;
const found = (change: { open?: string; merged?: string; closed?: string } = {}): PullRequestLookup =>
  ({ kind: "read", open: undefined, merged: undefined, closed: undefined, ...change });

void test("each state of a row wins over the ones after it", async context => {
  const { maps, remote, row, refreshed } = await setup(context);
  remote.files = {};
  remote.pulls = found({ open: pull(3), merged: pull(2), closed: pull(1) });
  let release = () => {};
  remote.gate = new Promise(resolve => { release = resolve; });
  await maps.list();
  await until(() => remote.heads > 0);
  assert.deepEqual((await row()).onboarding, { state: "onboarding", step: "Pull request open", pullRequest: pull(3) });
  release();
  await maps.settled();
  const merged = await setup(context);
  merged.remote.pulls = found({ merged: pull(2), closed: pull(1) });
  let finish = () => {};
  merged.remote.gate = new Promise(resolve => { finish = resolve; });
  await merged.maps.list();
  // The lookup has no gate, so it has answered once the read it started is waiting.
  await until(() => merged.remote.heads > 0);
  const waiting = await merged.row();
  assert.deepEqual([waiting.onboarding, waiting.closedPullRequest], [{ state: "onboarding", step: "Reading map" }, undefined]);
  merged.remote.files = {};
  finish();
  await merged.maps.settled();
  const closed = await merged.row();
  assert.deepEqual([closed.onboarding, closed.closedPullRequest], [{ state: "not-onboarded" }, pull(1)]);
  remote.files = goodFiles();
  remote.commit = SECOND;
  const accepted = (await refreshed()).row;
  assert.deepEqual([accepted.onboarding, accepted.closedPullRequest], [{ state: "onboarded" }, undefined]);
});

void test("an accepted map is never looked up", async context => {
  const { remote, refreshed, looked } = await setup(context);
  await refreshed(0);
  remote.lookups.length = 0;
  await looked();
  assert.deepEqual(remote.lookups, []);
});

void test("a failed lookup keeps the last state and waits longer each time", async context => {
  const { remote, looked } = await setup(context);
  remote.pulls = found({ closed: pull(1) });
  await looked(0);
  remote.pulls = { kind: "could-not-check", reason: "points-budget" };
  const kept = await looked();
  assert.deepEqual([kept.onboarding, kept.closedPullRequest], [{ state: "not-onboarded" }, pull(1)]);
  for (const [wait, lookups] of [[MAP_RETRY_MS - 1, 2], [1, 3], [2 * MAP_RETRY_MS - 1, 3], [1, 4]] as const) {
    await looked(wait);
    assert.equal(remote.lookups.length, lookups);
  }
});

void test("a repository never read stays not read when the lookup fails or finds nothing", async context => {
  for (const pulls of [found(), { kind: "could-not-check", reason: "missing" } as const]) {
    const { remote, looked } = await setup(context);
    remote.pulls = pulls;
    const row = await looked(0);
    assert.equal(remote.lookups.length, 1);
    assert.deepEqual([row.onboarding, row.map, row.closedPullRequest, remote.heads], [{ state: "unread" }, { state: "unread" }, undefined, 0]);
  }
});

void test("an open pull request or a current lane is looked up again after five minutes and others after the stale time", async context => {
  for (const [pulls, wait, lane] of [[found({ open: pull(3) }), MAP_OPEN_PULL_MS, undefined], [found({ closed: pull(1) }), MAP_STALE_MS, undefined],
    [found({ closed: pull(1) }), MAP_OPEN_PULL_MS, "Drafting map"]] as const) {
    const { maps, remote, looked } = await setup(context);
    maps.useOnboardingStarts({ isStarting: () => false, laneStep: () => lane, lastFailure: () => undefined, forgetFailures: () => {} });
    remote.pulls = pulls;
    await looked(0);
    await looked(wait - 1);
    assert.equal(remote.lookups.length, 1);
    await looked(1);
    assert.equal(remote.lookups.length, 2);
  }
});

void test("a merged pull request leads to one read and ends Reading map even if the map is invalid", async context => {
  const { remote, looked, reply } = await setup(context);
  remote.files = { [REPOSITORY_MAP_FILE]: "{" };
  remote.pulls = found({ merged: pull(2) });
  const row = await looked(0);
  assert.deepEqual([row.onboarding, row.map.state, remote.heads], [{ state: "not-onboarded" }, "invalid", 1]);
  await looked();
  assert.equal(remote.heads, 1);
  assert.equal((await reply()).refreshing, false);
});

void test("a read already running when a merge is seen does not end Reading map", async context => {
  const { remote, maps, open, row } = await setup(context);
  remote.files = {};
  remote.pulls = found({ merged: pull(2) });
  const releases: (() => void)[] = [];
  const hold = () => { remote.gate = new Promise(resolve => { releases.push(resolve); }); };
  hold();
  await open();
  await maps.list();
  await until(async () => (await row()).onboarding.state === "onboarding");
  hold();
  releases[0]!();
  await until(async () => remote.heads >= 2 || (await row()).onboarding.state !== "onboarding");
  const listed = await maps.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual([listed.repositories[0]!.onboarding, listed.refreshing], [{ state: "onboarding", step: "Reading map" }, true]);
  releases[1]!();
  await maps.settled();
  assert.deepEqual([(await row()).onboarding, remote.heads], [{ state: "not-onboarded" }, 2]);
});

void test("a failed read ends Reading map, and a read after a merge waits out the back-off", async context => {
  const { remote, looked, refreshed } = await setup(context);
  remote.refusal = "rate-limited";
  remote.pulls = found({ merged: pull(2) });
  await refreshed(0);
  const backingOff = await looked(0);
  assert.deepEqual([backingOff.onboarding, remote.heads], [{ state: "onboarding", step: "Reading map" }, 1]);
  const ended = await looked(MAP_RETRY_MS);
  assert.deepEqual([ended.onboarding, ended.map, remote.heads], [{ state: "unread" }, { state: "could-not-check", reason: "rate-limited" }, 2]);
});

void test("the list answers before the lookup, says it is running, and starts only one", async context => {
  const { remote, maps, source, store } = await setup(context);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const gated = new RepositoryMaps({ store, diagnostics: message => assert.fail(message), source: { ...source,
    pulls: async (owner, repositories, signal) => { await held; return source.pulls(owner, repositories, signal); } } });
  const answers = [await gated.list(), await gated.list()];
  assert.deepEqual(answers.map(answer => answer.kind === "read" && answer.refreshing), [true, true]);
  release();
  await gated.settled();
  const after = await gated.list();
  assert.deepEqual([after.kind === "read" && after.refreshing, remote.lookups.length], [false, 1]);
  await maps.stop();
});

void test("a lookup asks one owner at a time for at most fifty repositories", async context => {
  const { remote, store, looked } = await setup(context);
  for (let index = 0; index < MAP_PULLS_PER_CALL; index += 1) store.record(`owner/r${index}`, new Date(START).toISOString());
  store.record("other/repo", new Date(START).toISOString());
  await looked(0);
  assert.deepEqual(remote.lookups.map(batch => [batch.length, new Set(batch.map(name => name.split("/")[0])).size]).sort(), [[1, 1], [1, 1], [50, 1]]);
});

void test("stopping during a lookup ends it and learns nothing", async context => {
  const { store, source } = await setup(context);
  let started = () => {};
  const asking = new Promise<void>(resolve => { started = resolve; });
  let ended = false;
  const maps = new RepositoryMaps({ store, diagnostics: message => assert.fail(message), source: { ...source,
    pulls: (_owner, repositories, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => { ended = true; resolve(repositories.map(() => found({ open: pull(3) }))); });
      started();
    }) } });
  await maps.list();
  await asking;
  await maps.stop();
  const listed = await maps.list();
  assert.ok(listed.kind === "read");
  assert.deepEqual([ended, listed.refreshing, listed.repositories[0]!.onboarding], [true, false, { state: "unread" }]);
});

void test("a merge is read once though a later answer leaves it out, and it wins over a newer closed one while it waits", async context => {
  const { maps, remote, row, looked, advance } = await setup(context);
  remote.files = {};
  remote.pulls = found({ merged: pull(2) });
  let release = () => {};
  remote.gate = new Promise(resolve => { release = resolve; });
  await maps.list();
  await until(() => remote.heads > 0);
  remote.pulls = found({ closed: pull(3) });
  advance(MAP_STALE_MS);
  await maps.list();
  await until(() => remote.lookups.length === 2);
  // A third lookup starts only once the second one's answer has been learned.
  await until(async () => { advance(MAP_STALE_MS); await maps.list(); return remote.lookups.length === 3; });
  const waiting = await row();
  assert.deepEqual([waiting.onboarding, waiting.closedPullRequest], [{ state: "onboarding", step: "Reading map" }, undefined]);
  release();
  await maps.settled();
  assert.equal((await looked()).closedPullRequest, pull(3));
  remote.pulls = found({ merged: pull(2) });
  await looked();
  assert.equal(remote.heads, 1);
});

void test("a repository accepted between two calls of one lookup is not asked about", async context => {
  const { store, source, remote, diagnostics } = await setup(context);
  store.record("other/repo", new Date(START).toISOString());
  const maps = new RepositoryMaps({ store, diagnostics, now: () => new Date(START), source: { ...source,
    pulls: (owner, repositories, signal) => {
      const readAt = new Date(START).toISOString();
      store.saveMap("other/repo", { checkedAt: readAt, decided: { commit: FIRST, outcome: "accepted" }, accepted: { model: model(), commit: FIRST, readAt } });
      return source.pulls(owner, repositories, signal);
    } } });
  await maps.list();
  await maps.settled();
  assert.deepEqual(remote.lookups, [[REPOSITORY]]);
});

void test("a failed lookup with a known open pull request waits at least five minutes", async context => {
  const { remote, looked } = await setup(context);
  remote.pulls = found({ open: pull(3) });
  await looked(0);
  remote.pulls = { kind: "could-not-check", reason: "points-budget" };
  await looked(MAP_OPEN_PULL_MS);
  for (const [wait, lookups] of [[MAP_RETRY_MS, 2], [MAP_OPEN_PULL_MS - MAP_RETRY_MS - 1, 2], [1, 3]] as const) {
    assert.deepEqual((await looked(wait)).onboarding, { state: "onboarding", step: "Pull request open", pullRequest: pull(3) });
    assert.equal(remote.lookups.length, lookups);
  }
});

void test("the first failure of a run is reported, and again after a success", async context => {
  const { remote, looked } = await setup(context);
  const token = ["ghp", "a".repeat(36)].join("_");
  const say = (reason: string) => { remote.pulls = { kind: "could-not-check", reason }; };
  say(`read-error: see ${GITHUB_WEB_ORIGIN}/status with ${token}`);
  await looked(0);
  say("missing");
  await looked();
  say("points-budget");
  await looked();
  const could = `Repository pull request lookup could not check ${REPOSITORY}: `;
  const first = `${could}read-error: see <address> with ‹redacted:GitHub personal access token›`;
  assert.deepEqual(remote.reported, [first]);
  remote.pulls = found();
  await looked();
  say("missing");
  await looked();
  assert.deepEqual(remote.reported, [first, `${could}missing`]);
});

void test("a running start wins over an open pull request, and the current lane only over a closed one", async context => {
  const { maps, remote, row, looked, refreshed } = await setup(context);
  const startFailure = { code: "start-failed", message: "The lane did not start" };
  const starts = { isStarting: () => true, laneStep: (_names: readonly string[], newest: number | null) => newest === 4 ? "Lane waiting" : undefined, lastFailure: () => startFailure, forgetFailures: () => {} };
  maps.useOnboardingStarts(starts);
  remote.files = {};
  remote.pulls = found({ open: pull(4), closed: pull(3) });
  assert.deepEqual((await looked(0)).onboarding, { state: "onboarding", step: "Starting lane" });
  starts.isStarting = () => false;
  assert.deepEqual((await row()).onboarding, { state: "onboarding", step: "Pull request open", pullRequest: pull(4) });
  remote.pulls = found({ closed: pull(4) });
  const current = await looked();
  assert.deepEqual([current.onboarding, current.startFailure], [{ state: "onboarding", step: "Lane waiting" }, startFailure]);
  remote.pulls = found({ closed: pull(5) });
  assert.equal((await looked()).closedPullRequest, pull(5));
  starts.isStarting = () => true;
  remote.files = goodFiles();
  const accepted = (await refreshed()).row;
  assert.deepEqual([accepted.onboarding, accepted.startFailure], [{ state: "onboarded" }, undefined]);
});

void test("a start's check reads a map that merged after its first read", async context => {
  const { store, source, remote, diagnostics } = await setup(context);
  remote.files = {};
  const maps = new RepositoryMaps({ store, diagnostics, source: { ...source, pulls: (_owner, repositories) => {
    remote.files = goodFiles();
    remote.commit = SECOND;
    return Promise.resolve(repositories.map(() => found({ merged: pull(2) })));
  } } });
  assert.deepEqual(await maps.checkForStart(REPOSITORY), { kind: "refused", code: "map-accepted" });
  await maps.settled();
});

const MOVED = "new-owner/repo";
const UNSEEN = { kind: "could-not-check", reason: "read-error: Could not resolve to a Repository", unseen: true } as const;

/** Lists, lets the lookup finish, then lists what it left. */
async function rows(maps: RepositoryMaps) {
  await maps.list();
  await maps.settled();
  const listed = await maps.list();
  assert.ok(listed.kind === "read");
  await maps.settled();
  return listed.repositories.map(each => [each.repository, each.lastSeenAt]);
}

void test("a moved repository is one row under its new name, with the later time and the new name's map", async context => {
  const { maps, store, remote, at } = await setup(context);
  store.record(MOVED, at(-1000));
  store.record("other/repo", at(-2000));
  remote.answers.set(REPOSITORY, UNSEEN);
  remote.names.set(REPOSITORY, MOVED);
  assert.deepEqual(await rows(maps), [[MOVED, at(0)], ["other/repo", at(-2000)]]);
  await maps.open(MOVED);
  await maps.settled();
  const present = await maps.open(MOVED);
  assert.ok(present.kind === "map");
  assert.deepEqual(await maps.open(REPOSITORY), { kind: "map", response: { ...present.response, repository: MOVED } });
  assert.equal(await maps.setLayout(REPOSITORY, "force"), "saved");
  assert.deepEqual([...(await store.layouts())!], [[MOVED, "force"]]);
});

void test("a new start with the old address adds no row, and the move holds after a host restart", async context => {
  const { path, maps, store, source, remote, at } = await setup(context);
  remote.answers.set(REPOSITORY, { kind: "moved", repository: MOVED });
  await rows(maps);
  store.record(REPOSITORY, at(5000));
  await store.written();
  const restarted = new RepositoryMaps({ store: new ArchitectureStore(path, message => assert.fail(message)), source: { ...source, pulls: () => Promise.reject(new Error("offline")) }, diagnostics: () => {} });
  assert.deepEqual(await rows(restarted), [[MOVED, at(5000)]]);
});

void test("a failed lookup, or a name that no key can see, moves and removes nothing", async context => {
  const { maps, remote, advance, at } = await setup(context);
  remote.pulls = { kind: "could-not-check", reason: "rate-limited" };
  assert.deepEqual(await rows(maps), [[REPOSITORY, at(0)]]);
  assert.deepEqual(remote.asked, []);
  remote.pulls = UNSEEN;
  advance(MAP_STALE_MS);
  assert.deepEqual(await rows(maps), [[REPOSITORY, at(0)]]);
  assert.deepEqual(remote.asked, [REPOSITORY]);
  remote.names.set(REPOSITORY, MOVED);
  advance(MAP_STALE_MS);
  await rows(maps);
  remote.asked.length = 0;
  advance(MAP_STALE_MS);
  assert.deepEqual(await rows(maps), [[MOVED, at(0)]]);
  assert.ok(!remote.asked.includes(REPOSITORY), "a known move is asked about again");
});

void test("a repository of the old name that exists again is listed beside the moved one", async context => {
  const { maps, remote, advance, at } = await setup(context);
  remote.answers.set(REPOSITORY, { kind: "moved", repository: MOVED });
  assert.deepEqual(await rows(maps), [[MOVED, at(0)]]);
  remote.answers.delete(REPOSITORY);
  advance(MAP_STALE_MS);
  assert.deepEqual(await rows(maps), [[REPOSITORY, at(0)], [MOVED, at(0)]]);
});

void test("a repository that moves back to its first name is one row again at once", async context => {
  const { maps, remote, advance, at } = await setup(context);
  remote.answers.set(REPOSITORY, { kind: "moved", repository: MOVED });
  await rows(maps);
  remote.answers.set(REPOSITORY, { kind: "could-not-check", reason: "rate-limited" });
  remote.answers.set(MOVED, { kind: "moved", repository: REPOSITORY });
  advance(MAP_STALE_MS);
  assert.deepEqual(await rows(maps), [[REPOSITORY, at(0)]]);
});

void test("a second move of a name that was never sighted is followed", async context => {
  const { maps, remote, advance, at } = await setup(context);
  remote.answers.set(REPOSITORY, { kind: "moved", repository: MOVED });
  await rows(maps);
  remote.answers.set(REPOSITORY, { kind: "could-not-check", reason: "rate-limited" });
  remote.answers.set(MOVED, { kind: "moved", repository: "third-owner/repo" });
  advance(MAP_STALE_MS);
  assert.deepEqual(await rows(maps), [["third-owner/repo", at(0)]]);
});

/** A rename recorded by the operator, with every name it has had. */
const renamed = (present: string, ...names: [string, ...string[]]) => [{ githubId: 7, present, first: names[0], names }];

void test("a recorded rename keeps the accepted map and layout and shows one row, back to the first name too", async context => {
  const { maps, store, remote, refreshed, at } = await setup(context);
  await refreshed(0);
  assert.equal(await maps.setLayout(REPOSITORY, "force"), "saved");
  for (const present of [MOVED, REPOSITORY]) {
    remote.links = renamed(present, REPOSITORY, MOVED);
    store.record(present === MOVED ? REPOSITORY : MOVED, at(5000));
    assert.deepEqual(await rows(maps), [[present, at(5000)]], present);
    const opened = await maps.open(present);
    assert.ok(opened.kind === "map");
    assert.deepEqual([opened.response.commit, opened.response.layout], [FIRST, "force"], present);
    const other = present === MOVED ? REPOSITORY : MOVED;
    assert.deepEqual(await maps.open(other), { kind: "map", response: { ...opened.response, repository: present } }, present);
    assert.deepEqual(await maps.names(present), [present, other], present);
  }
});

void test("after a forgotten rename nothing filed under the lost name answers for whoever takes it", async context => {
  const { maps, store, remote, refreshed, at } = await setup(context);
  await refreshed(0);
  assert.equal(await maps.setLayout(REPOSITORY, "force"), "saved");
  const forgotten: string[] = [];
  maps.useOnboardingStarts({ isStarting: () => false, laneStep: () => undefined, lastFailure: () => undefined,
    forgetFailures: isFormer => { forgotten.push(...[REPOSITORY, MOVED].filter(isFormer)); } });
  remote.links = renamed(MOVED, REPOSITORY, MOVED);
  await rows(maps);
  remote.links = [];
  remote.gate = new Promise(() => {});
  store.record(REPOSITORY, at(5000));
  const opened = await maps.open(REPOSITORY);
  assert.ok(opened.kind === "map");
  assert.deepEqual([opened.response.commit, opened.response.layout, forgotten.includes(REPOSITORY)], [null, "layered", true]);
  assert.deepEqual([...(await store.maps())!.keys()], [MOVED]);
});

void test("a recorded rename replaces a learned move, and none is learned for that repository", async context => {
  const { maps, store, remote, advance, at } = await setup(context);
  remote.answers.set(REPOSITORY, { kind: "moved", repository: "third-owner/repo" });
  await rows(maps);
  remote.links = renamed(MOVED, REPOSITORY, MOVED);
  remote.pulls = UNSEEN;
  remote.answers.clear();
  remote.names.set(MOVED, "third-owner/repo");
  advance(MAP_STALE_MS);
  // The learned target stays listed as its own repository; nothing leads the linked one to it.
  assert.deepEqual(await rows(maps), [["third-owner/repo", at(0)], [MOVED, at(0)]]);
  assert.ok(!remote.asked.includes(MOVED));
  assert.deepEqual(await maps.names(REPOSITORY), [MOVED, REPOSITORY]);
  await store.written();
});

void test("Cairn's bundled map shows once, under the name it shipped with, after its repository is renamed", async context => {
  const { maps, store, remote, at } = await setup(context, { repository: CAIRN });
  remote.links = renamed("owner/renamed", CAIRN, "owner/renamed");
  store.record("owner/renamed", at(5000));
  assert.deepEqual(await rows(maps), [[CAIRN, at(5000)]]);
  assert.deepEqual(await maps.open("owner/renamed"), { kind: "map", response: { model: null, commit: null, refreshing: false, layout: "layered", repository: CAIRN } });
  assert.equal(remote.heads, 0);
});

void test("Cairn's next address is filed under the present one before its rename is recorded", async context => {
  const next = "tidewaiter/harborwall";
  for (const links of [undefined, [], renamed(next, CAIRN, next)]) {
    const { maps, store, remote, at } = await setup(context, { repository: CAIRN });
    remote.links = links;
    store.record(next, at(5000));
    assert.equal(await maps.setLayout(next, "force"), "saved");
    assert.deepEqual(await rows(maps), [[CAIRN, at(5000)]]);
    const bundled = { model: null, commit: null, refreshing: false, layout: "force" };
    assert.deepEqual(await maps.open(CAIRN), { kind: "map", response: bundled });
    assert.deepEqual(await maps.open(next), { kind: "map", response: { ...bundled, repository: CAIRN } });
    assert.equal(remote.heads, 0);
    await store.written();
  }
});

void test("a read under way when the links change saves no map under a name that is lost afterwards", async context => {
  for (const refusal of ["rate-limited", undefined]) {
    const { maps, store, remote, open, refreshed, advance } = await setup(context);
    await refreshed(0);
    assert.equal(await maps.setLayout(REPOSITORY, "force"), "saved");
    const gate = Promise.withResolvers<void>();
    Object.assign(remote, { gate: gate.promise, commit: SECOND, refusal });
    advance(MAP_STALE_MS);
    await open();
    remote.links = renamed(MOVED, REPOSITORY, MOVED);
    maps.refile();
    gate.resolve();
    await maps.settled();
    remote.links = [];
    maps.refile();
    await store.written();
    const stored = await store.maps();
    assert.deepEqual([[...stored!.keys()], stored!.get(MOVED)?.accepted?.commit, stored!.get(MOVED)?.failure], [[MOVED], FIRST, undefined], refusal);
    assert.deepEqual([...(await store.layouts())!.keys()], [MOVED], refusal);
  }
});

void test("a lookup under way when the links change leaves no waiting time and no learned move", async context => {
  for (const answer of [{ kind: "moved", repository: "third-owner/repo" }, UNSEEN] as const) {
    const { maps, store, source, remote, at } = await setup(context);
    const gate = Promise.withResolvers<void>();
    const answered = source.pulls;
    let sent = false;
    Object.assign(source, { pulls: async () => { sent = true; await gate.promise; return [answer]; } });
    await maps.list();
    await until(() => sent);
    remote.links = renamed(MOVED, REPOSITORY, MOVED);
    maps.refile();
    gate.resolve();
    await maps.settled();
    remote.links = [];
    assert.deepEqual(remote.asked, [], answer.kind);
    Object.assign(source, { pulls: answered });
    store.record(REPOSITORY, at(5000));
    assert.deepEqual(await rows(maps), [[MOVED, at(0)], [REPOSITORY, at(5000)]], answer.kind);
    assert.deepEqual([remote.lookups.flat().includes(REPOSITORY), remote.reported], [true, []], answer.kind);
  }
});

void test("a rename recorded and forgotten with no page read in between leaves nothing under the lost name", async context => {
  const { maps, store, remote, refreshed } = await setup(context);
  await refreshed(0);
  // A layout chosen in the moment the rename is filed goes to the present name.
  const saving = maps.setLayout(REPOSITORY, "force");
  remote.links = renamed(MOVED, REPOSITORY, MOVED);
  maps.refile();
  assert.equal(await saving, "saved");
  remote.links = [];
  maps.refile();
  await store.written();
  assert.deepEqual([[...(await store.maps())!.keys()], [...(await store.layouts())!.keys()]], [[MOVED], [MOVED]]);
});

void test("of two names' stored maps the newer accepted copy stays, and a bare failure replaces nothing", async context => {
  const old = new Date(START - 1000).toISOString();
  const read = new Date(START).toISOString();
  const later = new Date(START + 1000).toISOString();
  const map = (commit: string, readAt: string, checkedAt: string) => ({ checkedAt, decided: { commit, outcome: "accepted" }, accepted: { model: model(), commit, readAt } });
  const failed = { checkedAt: later, failure: { reason: "rate-limited", count: 1 } };
  for (const [former, present, expected] of [
    [{ ...map(FIRST, old, later), failure: failed.failure }, map(SECOND, read, read), map(SECOND, read, read)],
    [failed, { checkedAt: read, decided: { commit: FIRST, outcome: "no-map" } }, { checkedAt: read, decided: { commit: FIRST, outcome: "no-map" } }],
    [failed, undefined, undefined],
  ] as const) {
    const text = JSON.stringify({ version: 1, repositories: {}, maps: { [REPOSITORY]: former, ...(present === undefined ? {} : { [MOVED]: present }) } });
    const { maps, store, remote } = await setup(context, { text });
    remote.links = renamed(MOVED, REPOSITORY, MOVED);
    maps.refile();
    await store.written();
    assert.deepEqual((await store.maps())!.get(MOVED), expected);
  }
});
