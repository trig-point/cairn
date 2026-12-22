import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { repositoryListResponseSchema, repositoryMapResponseSchema } from "@cairn/contract";
import {
  MAP_READ_CAPS, MAP_RETRY_MS, MAP_STALE_MS, REPOSITORY_MAP_FILE, RepositoryMaps, type RepositoryMapSource,
} from "../src/architecture-maps.ts";
import { ArchitectureStore } from "../src/architecture-store.ts";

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
  };
  const source: RepositoryMapSource = {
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
  const maps = new RepositoryMaps({ store, source, now: () => new Date(now), diagnostics: message => assert.fail(message),
    ..."bundled" in options ? { bundled: options.bundled } : {} });
  const open = async () => {
    const opened = await maps.open(repository);
    assert.ok(opened.kind === "map");
    return repositoryMapResponseSchema.parse(opened.response);
  };
  const row = async () => {
    const listed = await maps.list();
    assert.ok(listed.kind === "read");
    return repositoryListResponseSchema.parse({ repositories: listed.repositories }).repositories.find(each => each.repository === repository)!;
  };
  /** Opens after `wait`, lets the refresh finish, then reports what a reader sees. */
  const refreshed = async (wait = MAP_STALE_MS) => {
    now += wait;
    await open();
    await maps.settled();
    return { row: await row(), copy: await open() };
  };
  return { maps, store, source, remote, open, row, refreshed, at: (elapsed: number) => new Date(START + elapsed).toISOString() };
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
  remote.files = { ...goodFiles(), [CODE]: "renamed" };
  const newer = await refreshed();
  assert.deepEqual(newer.row.map, { state: "invalid", reason: `box "app": ${CODE} does not contain "run"` });
  assert.deepEqual([newer.copy.commit, newer.row.lastReadAt], [SECOND, at(MAP_STALE_MS)]);
});

void test("a read that cannot finish keeps the accepted copy and waits longer each time", async context => {
  const { remote, refreshed, at } = await setup(context);
  await refreshed(0);
  remote.refusal = "rate-limited";
  const failed = await refreshed();
  assert.deepEqual([failed.row.map, failed.row.onboarding, failed.row.lastReadAt], [{ state: "could-not-check" }, { state: "onboarded" }, at(0)]);
  assert.equal(failed.copy.commit, FIRST);
  for (const [wait, heads] of [[MAP_RETRY_MS - 1, 2], [1, 3], [2 * MAP_RETRY_MS - 1, 3], [1, 4]] as const) {
    await refreshed(wait);
    assert.equal(remote.heads, heads);
  }
  remote.refusal = undefined;
  assert.deepEqual((await refreshed(4 * MAP_RETRY_MS)).row.map, { state: "accepted" });
});

void test("a map or its files over a cap could not be checked", async context => {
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
      assert.deepEqual((await refreshed(0)).row.map, { state: "could-not-check" });
    });
  }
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
  assert.deepEqual(repositoryListResponseSchema.parse({ repositories: listed.repositories }).repositories,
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
