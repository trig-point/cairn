import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import { buildFileNames, buildsToDelete, cleanBuilds, heldCommits, publishBuild, type GitHub, type ReleaseFile } from "./release-builds.mts";

const BOT = "github-actions[bot]";
const commit = (index: number) => index.toString(16).padStart(40, "0");
const release = { id: 9, draft: false, prerelease: true, upload_url: "https://localhost:8443/repos/owner/repo/releases/9/assets{?name,label}" };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

type Stored = ReleaseFile & { bytes: Buffer };
/** Answers as GitHub does for one repository. `intercept` can replace the answer to any request. */
function fakeGitHub(options: { release?: boolean; tag?: boolean; tags?: [string, string][]; intercept?: (method: string, path: string) => Response | undefined } = {}) {
  const state = { release: options.release ?? true, files: [] as Stored[], calls: [] as string[], nextId: 1 };
  const add = (name: string, bytes: Buffer, change: Partial<Stored> = {}) => {
    const file: Stored = { id: state.nextId++, name, state: "uploaded", digest: `sha256:${digest(bytes)}`, created_at: "2026-12-01T00:00:00Z", uploader: { login: BOT }, bytes, ...change };
    state.files.push(file);
    return file;
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const answer = (method: string, url: URL, body: unknown): Response => {
    const path = url.pathname.replace(/^\/repos\/owner\/repo\//u, ""), page = Number(url.searchParams.get("page") ?? 1);
    const paged = (list: unknown[]) => json(list.slice((page - 1) * 100, page * 100));
    if (path === "releases/tags/builds") return state.release ? json(release) : json({}, 404);
    if (path === "git/ref/tags/builds") return state.release || options.tag ? json({}) : json({}, 404);
    if (method === "POST" && path === "releases") { state.release = true; return json(release, 201); }
    if (path === "tags") return paged((options.tags ?? []).map(([name, sha]) => ({ name, commit: { sha } })));
    if (path === "releases/9/assets" && method === "GET") return paged(state.files);
    if (path === "releases/9/assets" && url.host === "localhost:8443") return json(add(url.searchParams.get("name")!, Buffer.from(body as Uint8Array)), 201);
    const id = Number(/^releases\/assets\/(\d+)$/u.exec(path)?.[1]);
    if (method === "DELETE" && id) {
      const index = state.files.findIndex(file => file.id === id);
      if (index < 0) return json({}, 404);
      state.files.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    const file = state.files.find(entry => url.href === `${GITHUB_WEB_ORIGIN}/owner/repo/releases/download/builds/${entry.name}` && entry.state === "uploaded");
    return file ? new Response(new Uint8Array(file.bytes)) : json({}, 404);
  };
  const github: GitHub = { repository: "owner/repo", token: "token", wait: () => Promise.resolve(), request: (address, init) => {
    const url = new URL(address), method = init.method ?? "GET";
    state.calls.push(`${method} ${url.pathname.replace(/^\/(?:repos\/)?owner\/repo\//u, "")}${url.search}`);
    return Promise.resolve(options.intercept?.(method, `${url.pathname}${url.search}`) ?? answer(method, url, init.body));
  } };
  const uploads = () => state.calls.filter(call => call.startsWith("POST releases/9/assets")).map(call => call.split("name=")[1]);
  return { github, state, add, uploads };
}

function savedBuild(context: TestContext, sha: string) {
  const directory = mkdtempSync(join(tmpdir(), "release-builds-")), files = new Map<string, Buffer>();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of buildFileNames(sha).filter(entry => !entry.endsWith(".sha256"))) {
    const bytes = Buffer.from(`bytes of ${name}`);
    files.set(name, bytes).set(`${name}.sha256`, Buffer.from(`${digest(bytes)}  ${name}\n`));
  }
  for (const [name, bytes] of files) writeFileSync(join(directory, name), bytes);
  return { directory, files };
}

const sha = commit(7);
const order = [`cairn-${sha}.tar.gz`, `cairn-${sha}.tar.gz.sha256`, `cairn-bootstrap-${sha}.tar.gz`, `cairn-bootstrap-${sha}.tar.gz.sha256`];

void test("a build's files go up in order into one new pre-release, and a rerun without the saved files confirms them", async context => {
  const { directory } = savedBuild(context, sha), { github, state, uploads } = fakeGitHub({ release: false });
  await publishBuild(github, sha, directory);
  assert.deepEqual(uploads(), order);
  assert.equal(state.calls.filter(call => call === "POST releases").length, 1);
  await publishBuild(github, sha, join(directory, "gone"));
  assert.equal(uploads().length, 4);
});

void test("a publisher that loses the race for the pre-release uses the winner's, and a tag without a release stops it", async context => {
  const { directory } = savedBuild(context, sha);
  const lost = fakeGitHub({ release: false, intercept: (method, path) => {
    if (method !== "POST" || path !== "/repos/owner/repo/releases") return undefined;
    lost.state.release = true;
    return new Response("Published releases must have a valid tag", { status: 422 });
  } });
  await publishBuild(lost.github, sha, directory);
  assert.deepEqual(lost.uploads(), order);
  const orphan = fakeGitHub({ release: false, tag: true });
  await assert.rejects(publishBuild(orphan.github, sha, directory), /Tag builds exists but its release cannot be read/u);
  assert.equal(orphan.state.calls.includes("POST releases"), false);
});

void test("only an unfinished file is sent again; an uploaded file is never replaced", async context => {
  const { directory, files } = savedBuild(context, sha);
  const broken = fakeGitHub();
  broken.add(order[0]!, files.get(order[0]!)!);
  const unfinished = broken.add(order[1]!, Buffer.from(""), { state: "starter", digest: null });
  await publishBuild(broken.github, sha, directory);
  assert.deepEqual(broken.uploads(), order.slice(1));
  assert.deepEqual(broken.state.calls.filter(call => call.startsWith("DELETE")), [`DELETE releases/assets/${unfinished.id}`]);
  const other = fakeGitHub();
  other.add(order[0]!, Buffer.from("other bytes"));
  await assert.rejects(publishBuild(other.github, sha, directory), /already published with other bytes/u);
  assert.deepEqual(other.state.calls.filter(call => !call.startsWith("GET")), []);
});

void test("a publish fails when a file cannot be uploaded, listed or read by the public", async context => {
  const { directory } = savedBuild(context, sha);
  const refused = fakeGitHub({ intercept: method => method === "POST" ? new Response("server error", { status: 500 }) : undefined });
  await assert.rejects(publishBuild(refused.github, sha, directory), new RegExp(`Upload failed: ${order[0]}: HTTP 500`, "u"));
  assert.deepEqual([...new Set(refused.uploads())], [order[0]]);
  const hidden = fakeGitHub({ intercept: (_method, path) => path.startsWith("/owner/repo/releases/download/") ? new Response(null, { status: 404 }) : undefined });
  await assert.rejects(publishBuild(hidden.github, sha, directory), /Public download failed after 10 tries: .*: HTTP 404/u);
  await assert.rejects(publishBuild(fakeGitHub().github, sha), /Not published: .*This run has no saved build/u);
});

const build = (fake: ReturnType<typeof fakeGitHub>, index: number, day: number, change: Partial<Stored> = {}) =>
  buildFileNames(commit(index)).map(name => fake.add(name, Buffer.from(name), { created_at: new Date(Date.UTC(2026, 10, day)).toISOString(), ...change }));

void test("the clean-up keeps the newest builds and those of release and nightly tags, and deletes the rest checksum first", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub({ tags: [["v0.1.0", commit(1)], [`nightly-${commit(2)}`, commit(2)], [`build-${commit(3)}`, commit(3)]] });
  // Files past the first page of 100 are read too.
  for (let index = 1; index <= 30; index += 1) build(fake, index, index);
  build(fake, 40, 1, { uploader: { login: "example-person" } });
  fake.add("notes.txt", Buffer.from(""));
  const doomed = [5, 4, 3].map(commit);
  const expected = doomed.flatMap(entry => buildFileNames(entry).toReversed().map(name => `DELETE releases/assets/${fake.state.files.find(file => file.name === name)!.id}`));
  await cleanBuilds(fake.github, 25);
  assert.deepEqual(fake.state.calls.filter(call => call.startsWith("DELETE")), expected);
});

void test("the clean-up ranks a build by its newest file and keeps the 30 newest release tags by version", () => {
  const files = [1, 2, 3].flatMap(index => buildFileNames(commit(index)).map((name, place) => ({ id: index * 10 + place, name, state: "uploaded", digest: null,
    created_at: `2026-12-0${index === 1 && place === 3 ? 9 : index}T00:00:00Z`, uploader: { login: BOT } })));
  assert.deepEqual(buildsToDelete(files, new Set(), 1).map(entry => entry.commit), [commit(3), commit(2)]);
  const tags = Array.from({ length: 32 }, (_, index) => ({ name: `v0.1.${index}`, commit: { sha: commit(index) } }));
  assert.deepEqual([...heldCommits([...tags, { name: "v0.2.0-rc.1", commit: { sha: commit(99) } }])].sort(), Array.from({ length: 30 }, (_, index) => commit(index + 2)).sort());
});

void test("the clean-up deletes nothing when the tags or files cannot be read completely", async () => {
  const incomplete: [string, (path: string) => Response | undefined, RegExp][] = [
    ["tags answer an error", path => path.includes("/tags?") ? new Response("busy", { status: 503 }) : undefined, /Cannot read tags\?per_page=100&page=1: HTTP 503/u],
    ["tags answer something else", path => path.includes("/tags?") ? new Response("{}") : undefined, /Cannot read tags completely/u],
    ["a later page of files is gone", path => path.endsWith("assets?per_page=100&page=2") ? new Response(null, { status: 404 }) : undefined, /Cannot read releases\/9\/assets completely: page 2/u],
  ];
  for (const [name, intercept, message] of incomplete) {
    const fake = fakeGitHub({ intercept: (_method, path) => intercept(path) });
    for (let index = 1; index <= 30; index += 1) build(fake, index, index);
    await assert.rejects(cleanBuilds(fake.github, 1), message, name);
    assert.equal(fake.state.files.length, 120, name);
  }
});

void test("a file that is already gone counts as deleted; any other refusal stops that build, and the clean-up fails", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub({ intercept: (method, path) => method !== "DELETE" ? undefined
    : path.endsWith("/12") ? new Response(null, { status: 404 }) : path.endsWith("/7") ? new Response("no", { status: 403 }) : undefined });
  for (let index = 1; index <= 4; index += 1) build(fake, index, index);
  await assert.rejects(cleanBuilds(fake.github, 1), /Clean-up is incomplete:\nCannot delete cairn-bootstrap-0{39}2\.tar\.gz: HTTP 403/u);
  assert.deepEqual(fake.state.calls.filter(call => call.startsWith("DELETE")).map(call => Number(call.split("/").at(-1))), [12, 11, 10, 9, 8, 7, 4, 3, 2, 1]);
});

void test("the clean-up warns before the pre-release reaches GitHub's file limit", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub();
  for (let index = 0; index <= 900; index += 1) fake.add(`other-${index}.txt`, Buffer.from(""));
  await assert.rejects(cleanBuilds(fake.github), /holds 901 files\. GitHub allows 1,000/u);
});
