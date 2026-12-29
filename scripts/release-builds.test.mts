import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildFileNames, buildsToDelete, cleanBuilds, downloadBuildArchive, heldCommits, publishBuild, publishProof } from "./release-builds.mts";
import { BOT, addBuild, addProof, commit, digest, fakeGitHub, proofOf } from "./test-fixtures/fake-builds-release.mts";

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

void test("the clean-up keeps the newest builds and those of release and nightly tags, and deletes the rest checksum first", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub({ tags: [["v0.1.0", commit(1)], [`nightly-${commit(2)}`, commit(2)], [`build-${commit(3)}`, commit(3)]] });
  // Files past the first page of 100 are read too.
  for (let index = 1; index <= 30; index += 1) addBuild(fake, index, index);
  addBuild(fake, 40, 1, { uploader: { login: "example-person" } });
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
  assert.deepEqual([...heldCommits([...tags, { name: "v0.2.0-rc.1", commit: { sha: commit(99) } }], [])].sort(), Array.from({ length: 30 }, (_, index) => commit(index + 2)).sort());
});

void test("the clean-up deletes nothing when the tags or files cannot be read completely", async () => {
  const incomplete: [string, (path: string) => Response | undefined, RegExp][] = [
    ["tags answer an error", path => path.includes("/tags?") ? new Response("busy", { status: 503 }) : undefined, /Cannot read tags\?per_page=100&page=1: HTTP 503/u],
    ["tags answer something else", path => path.includes("/tags?") ? new Response("{}") : undefined, /Cannot read tags completely/u],
    ["a later page of files is gone", path => path.endsWith("assets?per_page=100&page=2") ? new Response(null, { status: 404 }) : undefined, /Cannot read releases\/9\/assets completely: page 2/u],
  ];
  for (const [name, intercept, message] of incomplete) {
    const fake = fakeGitHub({ intercept: (_method, path) => intercept(path) });
    for (let index = 1; index <= 30; index += 1) addBuild(fake, index, index);
    await assert.rejects(cleanBuilds(fake.github, 1), message, name);
    assert.equal(fake.state.files.length, 120, name);
  }
});

void test("a file that is already gone counts as deleted; any other refusal stops that build, and the clean-up fails", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub({ intercept: (method, path) => method !== "DELETE" ? undefined
    : path.endsWith("/12") ? new Response(null, { status: 404 }) : path.endsWith("/7") ? new Response("no", { status: 403 }) : undefined });
  for (let index = 1; index <= 4; index += 1) addBuild(fake, index, index);
  await assert.rejects(cleanBuilds(fake.github, 1), /Clean-up is incomplete:\nCannot delete cairn-bootstrap-0{39}2\.tar\.gz: HTTP 403/u);
  assert.deepEqual(fake.state.calls.filter(call => call.startsWith("DELETE")).map(call => Number(call.split("/").at(-1))), [12, 11, 10, 9, 8, 7, 4, 3, 2, 1]);
});

void test("the clean-up warns before the pre-release reaches GitHub's file limit", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub();
  for (let index = 0; index <= 900; index += 1) fake.add(`other-${index}.txt`, Buffer.from(""));
  await assert.rejects(cleanBuilds(fake.github), /holds 901 files\. GitHub allows 1,000/u);
});

const left = (fake: ReturnType<typeof fakeGitHub>, index: number) => fake.state.files.filter(file => file.name.includes(commit(index))).length;

void test("an old proven build stays with its proof while an unproven build of the same age goes", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub();
  for (let index = 1; index <= 6; index += 1) addBuild(fake, index, index <= 2 ? 1 : index);
  addProof(fake, 1);
  await cleanBuilds(fake.github, 3);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(index => left(fake, index)), [5, 0, 0, 4, 4, 4]);
});

void test("only the 10 newest proven builds are held: an older one loses its proof, and its build too once it is past the newest builds", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub();
  // Build 2 is uploaded last, but its commit stays the second oldest on main.
  for (let index = 1; index <= 12; index += 1) { addBuild(fake, index, index === 2 ? 13 : index); addProof(fake, index); }
  await cleanBuilds(fake.github, 11);
  assert.deepEqual(Array.from({ length: 12 }, (_, index) => left(fake, index + 1)), [0, 4, ...Array.from({ length: 10 }, () => 5)]);
  const deleted = fake.state.calls.filter(call => call.startsWith("DELETE")).map(call => Number(call.split("/").at(-1)));
  // Build 1 has files 1 to 4 and proof 5: its proof goes before its files. Build 2's proof is file 10.
  assert.deepEqual(deleted, [10, 5, 4, 3, 2, 1]);
});

void test("the clean-up deletes nothing when a proof cannot be read or does not fit its build", async () => {
  const cases: [string, unknown, RegExp][] = [
    ["a field is missing", { ...proofOf(1), needs: undefined }, /proof\.json: it is not a valid proof/u],
    ["a run has no attempt", { ...proofOf(1), runs: { ...proofOf(1).runs, install: { id: 5 } } }, /it is not a valid proof/u],
    ["the build's number is missing", { ...proofOf(1), commitCount: undefined }, /it is not a valid proof/u],
    ["the build's number is 0", { ...proofOf(1), commitCount: 0 }, /it is not a valid proof/u],
    ["the build's number is a text", { ...proofOf(1), commitCount: "7001" }, /it is not a valid proof/u],
    ["a later schema", { ...proofOf(1), schemaVersion: 2 }, /it is not a valid proof/u],
    ["another commit", proofOf(2), /does not match the build's files/u],
    ["other archive bytes", { ...proofOf(1), archiveSha256: "a".repeat(64) }, /does not match the build's files/u],
    ["other bootstrap bytes", { ...proofOf(1), bootstrapSha256: "a".repeat(64) }, /does not match the build's files/u],
  ];
  for (const [name, proof, message] of cases) {
    const fake = fakeGitHub();
    for (let index = 1; index <= 3; index += 1) addBuild(fake, index, index);
    addProof(fake, 1, proof);
    await assert.rejects(cleanBuilds(fake.github, 1), message, name);
    assert.equal(fake.state.files.length, 13, name);
  }
  const gone = fakeGitHub({ intercept: (_method, path) => path.endsWith(".proof.json") ? new Response(null, { status: 503 }) : undefined });
  for (let index = 1; index <= 3; index += 1) addBuild(gone, index, index);
  addProof(gone, 1);
  await assert.rejects(cleanBuilds(gone.github, 1), /Public download failed after 10 tries: .*proof\.json: HTTP 503/u);
  assert.equal(gone.state.files.length, 13);
});

void test("a list that misses a file of a proven build stops the clean-up, which names the file and deletes nothing", async () => {
  for (const missing of buildFileNames(commit(1))) {
    const fake = fakeGitHub({ intercept: (method, path) => method === "GET" && path.includes("/assets?")
      ? new Response(JSON.stringify(fake.state.files.filter(file => file.name !== missing))) : undefined });
    for (let index = 1; index <= 3; index += 1) addBuild(fake, index, index);
    addProof(fake, 1);
    await assert.rejects(cleanBuilds(fake.github, 2), { message: `Cannot check cairn-${commit(1)}.proof.json: not in the list: ${missing}` });
    assert.equal(fake.state.files.length, 13, missing);
  }
});

/** Three builds; the first reading of the files after `armed` misses one of build 1's, as a deletion between pages does. */
function hidingOnce(armed: () => boolean) {
  let hidden = false;
  const fake = fakeGitHub({ intercept: (method, path) => {
    if (hidden || !armed() || method !== "GET" || !path.includes("/assets?")) return undefined;
    hidden = true;
    return new Response(JSON.stringify(fake.state.files.filter(file => file.name !== buildFileNames(commit(1))[0])));
  } });
  for (let index = 1; index <= 3; index += 1) addBuild(fake, index, index);
  return fake;
}

void test("a file that one reading misses does not stop the clean-up", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = hidingOnce(() => true);
  addProof(fake, 1);
  await cleanBuilds(fake.github, 2);
  assert.equal(left(fake, 1), 5);
});

void test("a file that one reading misses takes no proof back", async () => {
  let sent = false;
  const fake = hidingOnce(() => sent);
  const request = fake.github.request!;
  await publishProof({ ...fake.github, request: (address, init) => { sent ||= init.method === "POST"; return request(address, init); } }, proofOf(1));
  assert.equal(fake.state.files.filter(file => file.name.endsWith(".proof.json")).length, 1);
});

/** Three builds and build 1's proof, whose download answers 404; `deleted` also drops it from the list, as a clean-up does. */
function proofAnswering404(deleted: boolean) {
  const fake = fakeGitHub({ intercept: (_method, path) => {
    if (!path.endsWith(".proof.json")) return undefined;
    if (deleted) fake.state.files = fake.state.files.filter(file => !file.name.endsWith(".proof.json"));
    return new Response(null, { status: 404 });
  } });
  for (let index = 1; index <= 3; index += 1) addBuild(fake, index, index);
  addProof(fake, 1);
  return fake;
}

void test("a proof deleted after it was listed does not stop the clean-up", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = proofAnswering404(true);
  await cleanBuilds(fake.github, 2);
  assert.equal(left(fake, 1), 0);
});

void test("a proof that answers 404 but is still listed stops the clean-up, which deletes nothing", async () => {
  const fake = proofAnswering404(false);
  await assert.rejects(cleanBuilds(fake.github, 2), /Public download failed after 10 tries: .*proof\.json: HTTP 404/u);
  assert.equal(fake.state.files.length, 13);
});

void test("a refused archive says whether it is not in the list or its bytes differ", async () => {
  const fake = fakeGitHub(), files = addBuild(fake, 1, 1);
  assert.deepEqual(await downloadBuildArchive(fake.github, files, commit(1)), files[0]!.bytes);
  await assert.rejects(downloadBuildArchive(fake.github, files.slice(1), commit(1)), /not in the list of release builds/u);
  await assert.rejects(downloadBuildArchive(fake.github, [{ ...files[0]!, digest: `sha256:${"a".repeat(64)}` }], commit(1)), /the public bytes differ from GitHub's digest/u);
});

void test("a proof from another uploader holds no build", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub();
  for (let index = 1; index <= 2; index += 1) addBuild(fake, index, index);
  addProof(fake, 1, proofOf(1), { uploader: { login: "example-person" } });
  await cleanBuilds(fake.github, 1);
  assert.deepEqual([left(fake, 1), left(fake, 2)], [1, 4]);
});

void test("a published proof is never replaced, and an unfinished one is sent again", async () => {
  const fake = fakeGitHub();
  addBuild(fake, 1, 1);
  const unfinished = addProof(fake, 1, proofOf(1), { state: "starter", digest: null });
  await publishProof(fake.github, proofOf(1));
  assert.equal(fake.state.files.some(file => file.id === unfinished.id), false);
  assert.deepEqual(JSON.parse(fake.state.files.at(-1)!.bytes.toString("utf8")), proofOf(1));
  await assert.rejects(publishProof(fake.github, proofOf(1)), /already published\. The published file stays\./u);
  assert.equal(fake.uploads().length, 1);
});

void test("a proof goes up only beside a complete build and is taken back when the build changes meanwhile", async context => {
  context.mock.method(console, "log", () => undefined);
  const gone = fakeGitHub();
  addBuild(gone, 1, 1).slice(3).forEach(({ id }) => { gone.state.files = gone.state.files.filter(file => file.id !== id); });
  await assert.rejects(publishProof(gone.github, proofOf(1)), /Proven build is incomplete: cairn-bootstrap-0{39}1\.tar\.gz\.sha256/u);
  assert.deepEqual(gone.uploads(), []);
  for (const [name, change, refuseDelete] of [["deleted", [], false], ["uploaded again", [{ digest: `sha256:${"a".repeat(64)}` }], false], ["the take-back fails too", [], true]] as const) {
    let sending = true;
    const fake = fakeGitHub({ intercept: method => {
      if (method === "POST") fake.state.files = fake.state.files.flatMap(file => file.name.includes(commit(1)) ? change.map(entry => ({ ...file, ...entry })) : [file]);
      return method === "DELETE" && refuseDelete && sending ? new Response("no", { status: 500 }) : undefined;
    } });
    for (const index of [1, 2]) addBuild(fake, index, index);
    await assert.rejects(publishProof(fake.github, proofOf(1)), refuseDelete ? /Cannot delete .*proof\.json: HTTP 500/u : /^Error: Proof taken back: /u, name);
    assert.equal(fake.state.files.filter(file => file.name.endsWith(".proof.json")).length, refuseDelete ? 1 : 0, name);
    if (!refuseDelete) continue;
    // The proof left without its build stops no clean-up, and the next one deletes it.
    sending = false;
    await cleanBuilds(fake.github);
    assert.deepEqual([left(fake, 1), left(fake, 2)], [0, 4]);
  }
});

void test("a full pre-release with every kept build and proof stays under the file alarm", async context => {
  context.mock.method(console, "log", () => undefined);
  const fake = fakeGitHub({ tags: Array.from({ length: 31 }, (_, index) => [`v0.1.${index}`, commit(index + 1)]) });
  for (let index = 1; index <= 240; index += 1) addBuild(fake, index, index);
  for (let index = 40; index <= 51; index += 1) addProof(fake, index);
  await cleanBuilds(fake.github);
  // 180 newest, 30 releases and 10 proven builds with four files each, and 10 proofs.
  assert.equal(fake.state.files.length, 890);
});
