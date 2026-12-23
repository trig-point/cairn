#!/usr/bin/env node
import assert from "node:assert/strict";
import test from "node:test";
import { NO_BUILD, selectHostedBuild, type ReleaseListing } from "../ci/select-hosted-build.mts";

const api = "https://localhost";
const sha = (digit: string) => digit.repeat(40);
const assets = (build: string, state = "uploaded") => [`cairn-${build}.tar.gz`, `cairn-bootstrap-${build}.tar.gz`]
  .flatMap(name => [name, `${name}.sha256`]).map(name => ({ name, state }));
const release = (build: string, day: number, change: Partial<ReleaseListing> = {}): ReleaseListing =>
  ({ tag_name: `build-${build}`, draft: false, created_at: `2026-12-${String(day).padStart(2, "0")}T00:00:00Z`, author: { login: "github-actions[bot]" }, assets: assets(build), ...change });

/** Serves the listing, single tags and compare answers; a build in `offMain` compares as diverged. */
function github(releases: ReleaseListing[], offMain: string[] = []) {
  return (url: string) => {
    const path = url.slice(`${api}/repos/trig-point/cairn/`.length);
    const json = (value: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(value), { status }));
    const page = /^releases\?per_page=100&page=(\d+)$/u.exec(path)?.[1];
    if (page) return json(releases.slice((Number(page) - 1) * 100, Number(page) * 100));
    const tag = /^releases\/tags\/(.+)$/u.exec(path)?.[1];
    if (tag) { const found = releases.find(entry => entry.tag_name === tag); return found ? json(found) : json({}, 404); }
    const compared = /^compare\/main\.\.\.([0-9a-f]{40})$/u.exec(path)?.[1];
    if (compared) return json({ status: offMain.includes(compared) ? "diverged" : "behind" });
    return json({}, 404);
  };
}

void test("the newest complete workflow release on main is picked over wrong tags, other authors, drafts and unfinished uploads, each skip named", async () => {
  const pickedOlder = sha("1"), notPicked = sha("0");
  const releases = [
    release(notPicked, 1),
    release(sha("2"), 9, { tag_name: `build-${sha("2").slice(0, 12)}` }),
    release(sha("3"), 8, { author: { login: "someone" } }),
    release(sha("4"), 7, { draft: true }),
    release(sha("5"), 6, { assets: assets(sha("5")).slice(1) }),
    release(sha("6"), 5, { assets: assets(sha("6"), "new") }),
    release(sha("7"), 4),
    release(pickedOlder, 3),
  ];
  const { build, skipped } = await selectHostedBuild(undefined, github(releases, [sha("7")]), api);
  assert.equal(build, pickedOlder);
  assert.deepEqual(skipped.map(line => line.slice(line.indexOf(": ") + 2)), ["not a workflow build", "not a workflow build", "draft",
    `not uploaded: cairn-${sha("5")}.tar.gz`, `not uploaded: ${assets(sha("6")).map(asset => asset.name).join(", ")}`, "not on main"]);
});

void test("an explicit build is held to the same rule and never replaced by another", async () => {
  const good = sha("a"), releases = [release(good, 2), release(sha("b"), 3, { author: { login: "someone" } }), release(sha("c"), 4)];
  assert.deepEqual(await selectHostedBuild(good, github(releases), api), { build: good, skipped: [] });
  for (const [requested, offMain] of [[sha("b"), []], [sha("c"), [sha("c")]], [sha("d"), []]] as const) {
    await assert.rejects(selectHostedBuild(requested, github(releases, [...offMain]), api), new RegExp(`^Error: ${NO_BUILD}: build-${requested} \\(`, "u"));
  }
  const short = good.slice(0, 12);
  await assert.rejects(selectHostedBuild(short, github([...releases, release(short, 5)]), api), new RegExp(`^Error: ${NO_BUILD}: ${short} is not a full commit SHA$`, "u"));
});

void test("no qualifying release fails with No published build", async () => {
  await assert.rejects(selectHostedBuild(undefined, github([release(sha("e"), 1, { draft: true })]), api), new RegExp(`^Error: ${NO_BUILD}`, "u"));
});

void test("a build past the first page of releases is found", async () => {
  const older = sha("9"), drafts = Array.from({ length: 100 }, () => release(sha("8"), 9, { draft: true }));
  assert.equal((await selectHostedBuild(undefined, github([...drafts, release(older, 1)]), api)).build, older);
});

void test("a failed selection names each skipped release and why", async () => {
  await assert.rejects(selectHostedBuild(undefined, github([release(sha("e"), 1, { draft: true })]), api), new RegExp(`Skipped build-${sha("e")}: draft`, "u"));
});
