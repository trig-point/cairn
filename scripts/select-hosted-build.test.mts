#!/usr/bin/env node
import assert from "node:assert/strict";
import test from "node:test";
import { NO_BUILD, selectHostedBuild, type ReleaseListing } from "../ci/select-hosted-build.mts";

const api = "https://localhost";
const sha = (digit: string) => digit.repeat(40);
const names = (build: string) => [`cairn-${build}.tar.gz`, `cairn-bootstrap-${build}.tar.gz`].flatMap(name => [name, `${name}.sha256`]);
type Uploaded = { id: number; name: string; state: string; digest: null; created_at: string; uploader: { login: string } };
const files = (build: string, change: Partial<Uploaded> = {}): Uploaded[] => names(build)
  .map((name, id) => ({ id, name, state: "uploaded", digest: null, created_at: "2026-12-01T00:00:00Z", uploader: { login: "github-actions[bot]" }, ...change }));
/** A build from before the shared pre-release, with a release of its own. */
const release = (build: string, change: Partial<ReleaseListing> = {}): ReleaseListing =>
  ({ tag_name: `build-${build}`, draft: false, created_at: "2026-12-01T00:00:00Z", author: { login: "github-actions[bot]" }, assets: names(build).map(name => ({ name, state: "uploaded" })), ...change });

/** Serves main's commits, the shared pre-release's files, single releases and compare answers; a build in `offMain` compares as diverged. */
function github(main: string[], shared: Uploaded[], releases: ReleaseListing[] = [], offMain: string[] = []) {
  return (url: string) => {
    const path = url.slice(`${api}/repos/trig-point/cairn/`.length);
    const json = (value: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(value), { status }));
    if (path === "commits?sha=main&per_page=100") return json(main.map(commit => ({ sha: commit })));
    if (path === "releases/tags/builds") return json({ id: 5, draft: false, prerelease: true, upload_url: "https://localhost/assets{?name,label}" });
    const page = Number(/^releases\/5\/assets\?per_page=100&page=(\d+)$/u.exec(path)?.[1]);
    if (page) return json(shared.slice((page - 1) * 100, page * 100));
    const tag = /^releases\/tags\/(.+)$/u.exec(path)?.[1], found = releases.find(entry => entry.tag_name === tag);
    if (found) return json(found);
    const compared = /^compare\/main\.\.\.([0-9a-f]{40})$/u.exec(path)?.[1];
    if (compared) return json({ status: offMain.includes(compared) ? "diverged" : "behind" });
    return json({}, 404);
  };
}

void test("the newest main commit with all four workflow files is picked, and each newer commit is named with its reason", async () => {
  const picked = sha("1"), main = ["2", "3", "4", "5", "6"].map(sha).concat(picked, sha("0"));
  const shared = [...files(sha("0")), ...files(picked), ...files(sha("3"), { uploader: { login: "someone" } }), ...files(sha("4")).slice(1), ...files(sha("5"), { state: "starter" })];
  assert.deepEqual(await selectHostedBuild(undefined, github(main, shared, [release(sha("6"), { draft: true })]), api), { build: picked, skipped: [
    `${sha("2")}: no build`, `${sha("3")}: no build`, `${sha("4")}: not uploaded: cairn-${sha("4")}.tar.gz`, `${sha("5")}: no build`, `${sha("6")}: draft`] });
});

void test("a build from before the shared pre-release is found in its own release, whole or not at all", async () => {
  const old = sha("7"), half = sha("8");
  const split = release(half, { assets: names(half).slice(1).map(name => ({ name, state: "uploaded" })) });
  assert.deepEqual(await selectHostedBuild(undefined, github([half, old], files(half).slice(0, 1), [split, release(old)]), api),
    { build: old, skipped: [`${half}: not uploaded: cairn-${half}.tar.gz`] });
});

void test("an explicit build is held to the same rule and never replaced by another", async () => {
  const good = sha("a"), shared = [...files(good), ...files(sha("b"), { uploader: { login: "someone" } }), ...files(sha("c"))];
  assert.deepEqual(await selectHostedBuild(good, github([], shared), api), { build: good, skipped: [] });
  for (const [requested, reason] of [[sha("b"), "no build"], [sha("c"), "not on main"], [sha("d"), "no build"]] as const) {
    await assert.rejects(selectHostedBuild(requested, github([good], shared, [], [sha("c")]), api), new RegExp(`^Error: ${NO_BUILD}: ${requested} \\(${reason}\\)$`, "u"));
  }
  await assert.rejects(selectHostedBuild(good.slice(0, 12), github([good], shared), api), new RegExp(`^Error: ${NO_BUILD}: a{12} is not a full commit SHA$`, "u"));
});

void test("a build past the first page of files is found", async () => {
  const wanted = sha("9"), others = Array.from({ length: 25 }, (_, index) => files(index.toString(16).padStart(40, "f"))).flat();
  assert.equal((await selectHostedBuild(undefined, github([wanted], [...others, ...files(wanted)]), api)).build, wanted);
});

void test("a failed selection names each skipped commit and why", async () => {
  await assert.rejects(selectHostedBuild(undefined, github([sha("e")], []), api), new RegExp(`^Error: ${NO_BUILD}[\\s\\S]*Skipped ${sha("e")}: no build$`, "u"));
});
