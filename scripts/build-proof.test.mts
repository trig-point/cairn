import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseBuildProof } from "../packages/contract/src/build-proof.ts";
import { nativeRun } from "./bootstrap-tools.mts";
import { factsFromCapabilities, privateRuns, proveBuild, readArchiveFacts } from "./build-proof.mts";
import { KEEP_BUILDS } from "./release-builds.mts";
import { addBuild, addProof, commit, digest, fakeGitHub, november, proofOf } from "./test-fixtures/fake-builds-release.mts";

const OPS = "trig-point/cairn-install-ops", HARNESS = "c".repeat(40);
const needs = { node: "22.23.4", herdr: "0.9.5", connectorProtocolMin: 58, reviewHistorySchema: 5 };
const install = { file: "install-runs.yml", platforms: ["windows", "macos"] }, start = { file: "nightly-proof.yml", platforms: ["windows"] };

type Row = Record<string, unknown>;
type PrivateRun = { row: Row; results: Map<string, Row> };
/** A private run of a workflow that tested one build; `results` changes or removes a platform's result. */
function privateRun({ file, platforms }: typeof install, id: number, build: number, day: number, row: Row & { run_attempt?: number } = {}, results: Record<string, Row | undefined> = {}): PrivateRun {
  const attempt = String(row.run_attempt ?? 1);
  return { row: { id, run_attempt: 1, head_sha: HARNESS, head_branch: "main", path: `.github/workflows/${file}`, status: "completed", conclusion: "success",
    created_at: november(day), event: "workflow_dispatch", repository: { full_name: OPS }, ...row },
  results: new Map(platforms.filter(platform => !(platform in results) || results[platform]).map(platform =>
    [`install-check-result-${id}-${attempt}-${platform}`, { run: String(id), attempt, build: commit(build), harness: HARNESS, platform, outcome: "passed", ...results[platform] }])) };
}

/** Build 1 (Nov 1) and build 2 (Nov 2) are published, and the job runs on Nov 5. */
function setUp(runs: PrivateRun[], options: { ci?: Row[]; refuse?: string; answer?: string; commitCount?: number | undefined } = {}) {
  const ci = (index: number) => ({ id: 1000 + index, run_attempt: 2, path: ".github/workflows/ci.yml", event: "push", head_branch: "main", head_sha: commit(index), status: "completed", conclusion: "success" });
  const fake = fakeGitHub({ runs: options.ci ?? [ci(1), ci(2)] });
  addBuild(fake, 1, 1);
  addBuild(fake, 2, 2);
  const facts = { needs, commitCount: "commitCount" in options ? options.commitCount : 7100 };
  const lines: string[] = [], read: string[] = [], needsRead: string[] = [];
  const command = async (args: string[]): Promise<string> => {
    const path = args.at(-1)!;
    if (options.refuse !== undefined && args.join(" ").includes(options.refuse)) {
      if (options.answer !== undefined) return options.answer;
      throw new Error("Cannot read the private runs: HTTP 403");
    }
    if (args[0] === "run") {
      const [, , id, , repository, , name, , directory] = args;
      assert.equal(repository, OPS);
      read.push(name!);
      await writeFile(join(directory!, "install-result.json"), JSON.stringify(runs.find(run => String(run.row.id) === id)!.results.get(name!)));
      return "";
    }
    const list = (field: string, rows: Row[]) => JSON.stringify([{ total_count: rows.length, [field]: rows }]);
    const workflow = /^repos\/trig-point\/cairn-install-ops\/actions\/workflows\/([\w.-]+)\/runs\?/u.exec(path)?.[1];
    if (workflow !== undefined) {
      assert.equal(new URL(path, "https://localhost").searchParams.get("created"), ">=2026-10-29T00:00:00Z");
      read.push(workflow);
      return list("workflow_runs", runs.map(({ row }) => row).filter(row => row.path === `.github/workflows/${workflow}`));
    }
    const run = runs.find(({ row }) => path.includes(`/runs/${row.id as number}/artifacts?`))!;
    return list("artifacts", [...run.results.keys()].map((name, index) => ({ id: index + 1, name, created_at: november(4) })));
  };
  const prove = (requested?: string) => proveBuild({ github: fake.github, command, now: () => Date.parse(november(5)), report: line => { lines.push(line); },
    readFacts: (archive, build) => { needsRead.push(`${build} ${digest(archive)}`); return Promise.resolve(facts); } }, requested);
  const published = () => fake.state.files.filter(file => file.name.endsWith(".proof.json"));
  return { fake, prove, lines, read, needsRead, published };
}

void test("a build whose CI, install, and start and update runs all passed gets its proof, and the next hour is quiet", async () => {
  const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4, { event: "workflow_run" })]);
  assert.equal(await job.prove(), commit(2));
  assert.deepEqual(job.published().map(file => file.name), [`cairn-${commit(2)}.proof.json`]);
  assert.deepEqual(JSON.parse(job.published()[0]!.bytes.toString("utf8")), {
    schemaVersion: 1, commit: commit(2), commitCount: 7100,
    archiveSha256: digest(Buffer.from(`cairn-${commit(2)}.tar.gz`)), bootstrapSha256: digest(Buffer.from(`cairn-bootstrap-${commit(2)}.tar.gz`)),
    runs: { ci: { id: 1002, attempt: 2 }, install: { id: 71, attempt: 1 }, startAndUpdate: { id: 81, attempt: 1 } },
    provenAt: "2026-11-05T00:00:00.000Z", needs,
  });
  assert.deepEqual(job.needsRead, [`${commit(2)} ${digest(Buffer.from(`cairn-${commit(2)}.tar.gz`))}`]);
  job.read.length = 0;
  job.lines.length = 0;
  assert.equal(await job.prove(), undefined);
  assert.deepEqual(job.lines, ["Nothing to prove: no new start and update run passed in 7 days."]);
  // The proven run is known from its proof, so its result is not downloaded again.
  assert.deepEqual(job.read, ["nightly-proof.yml"]);
});

void test("the proof keeps the build the update started from and says when that one had failed, and counts without it", async () => {
  const updatedFrom = commit(1);
  for (const [stated, kept] of [
    [{ updatedFrom, updatedFromOutcome: "failed", lastPassed: commit(3) }, { updatedFrom, updatedFromOutcome: "failed" }],
    [{ updatedFrom, updatedFromOutcome: "passed" }, { updatedFrom, updatedFromOutcome: "passed" }],
    [{ updatedFrom }, { updatedFrom }], [{}, {}], [{ updatedFrom: "main", updatedFromOutcome: "failed" }, {}],
  ]) {
    const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4, {}, { windows: stated })]);
    assert.equal(await job.prove(), commit(2));
    const proof = JSON.parse(job.published()[0]!.bytes.toString("utf8")) as Row;
    assert.deepEqual(Object.fromEntries(Object.entries(proof).filter(([field]) => /updated|last/u.test(field))), kept);
    assert.deepEqual(parseBuildProof(proof), proof);
  }
});

void test("a build gets no proof while any run is missing, unfinished, not passed or not its own", async () => {
  const passedInstall = privateRun(install, 71, 2, 3), passedStart = privateRun(start, 81, 2, 4);
  const ci = { id: 1002, run_attempt: 1, path: ".github/workflows/ci.yml", event: "push", head_branch: "main", head_sha: commit(2), status: "completed", conclusion: "success" };
  const cases: [string, PrivateRun[], Row[]?][] = [
    ["no install run", [passedStart]],
    ["no start run", [passedInstall]],
    ["no CI run", [passedInstall, passedStart], []],
    ...[["failure", "completed"], ["cancelled", "completed"], ["skipped", "completed"], [null, "in_progress"]].flatMap(([conclusion, status]): [string, PrivateRun[], Row[]?][] => [
      [`install run ${conclusion ?? status}`, [privateRun(install, 71, 2, 3, { conclusion, status }), passedStart]],
      [`start run ${conclusion ?? status}`, [passedInstall, privateRun(start, 81, 2, 4, { conclusion, status })]],
      [`CI run ${conclusion ?? status}`, [passedInstall, passedStart], [{ ...ci, conclusion, status }]],
    ]),
    ["CI ran for a pull request", [passedInstall, passedStart], [{ ...ci, event: "pull_request" }]],
    ["CI ran for another commit", [passedInstall, passedStart], [{ ...ci, head_sha: commit(1) }]],
    ["the green install run skipped the Mac", [privateRun(install, 71, 2, 3, {}, { macos: undefined }), passedStart]],
    ["the install result says not tested", [privateRun(install, 71, 2, 3, {}, { windows: { outcome: "not tested" } }), passedStart]],
    ["the start result says failed", [passedInstall, privateRun(start, 81, 2, 4, {}, { windows: { outcome: "failed", stage: "health" } })]],
    ["the install run tested another build", [privateRun(install, 71, 1, 3), passedStart]],
    ["the two platforms tested different builds", [privateRun(install, 71, 2, 3, {}, { macos: { build: commit(1) } }), passedStart]],
    ["the install run is from a branch", [privateRun(install, 71, 2, 3, { head_branch: "agent/example" }), passedStart]],
    ["the start run is another workflow's", [passedInstall, privateRun(start, 81, 2, 4, { path: ".github/workflows/other.yml" })]],
    ["the install run is older than the build", [privateRun(install, 71, 2, 1), passedStart]],
    ["the build is not published", [privateRun(install, 71, 9, 3), privateRun(start, 81, 9, 4)]],
  ];
  for (const [name, runs, ciRuns] of cases) {
    const job = setUp(runs, ciRuns && { ci: ciRuns });
    assert.equal(await job.prove(), undefined, name);
    assert.deepEqual(job.published(), [], name);
    assert.match(job.lines.join("\n"), /^Nothing to prove(?::|\. [0-9a-f]{9}:) [^\n]+\.$/u, name);
    await assert.rejects(job.prove(commit(2)), /^Error: Not proven: /u, name);
  }
});

void test("a dispatched CI run on main proves a build, and one on another branch does not", async () => {
  for (const [head_branch, proven] of [["main", commit(2)], ["agent/example", undefined]] as const) {
    const ci = { id: 1002, run_attempt: 1, path: ".github/workflows/ci.yml", event: "workflow_dispatch", head_branch, head_sha: commit(2), status: "completed", conclusion: "success" };
    const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4)], { ci: [ci] });
    assert.equal(await job.prove(), proven, head_branch);
  }
});

void test("a build whose bootstrap was uploaded again counts only runs that started after that", async () => {
  for (const [installDay, startDay, proven] of [[3, 3, undefined], [5, 3, undefined], [3, 5, undefined], [5, 5, commit(2)]] as const) {
    const job = setUp([privateRun(install, 71, 2, installDay), privateRun(start, 81, 2, startDay)]);
    job.fake.state.files = job.fake.state.files.map(file => file.name === `cairn-bootstrap-${commit(2)}.tar.gz` ? { ...file, created_at: november(4) } : file);
    assert.equal(await job.prove(), proven, `install day ${installDay}, start day ${startDay}`);
  }
});

void test("a run whose result cannot be read is skipped by its number, and an older run still counts", async () => {
  const job = setUp([privateRun(install, 71, 2, 3), privateRun(install, 72, 2, 4), privateRun(start, 81, 2, 4)], { refuse: "run download 72" });
  assert.equal(await job.prove(), commit(2));
  assert.deepEqual(job.lines, ["Run 72 skipped: its result cannot be read.", `Proven: ${commit(2)}`]);
});

void test("a failed private read shows GitHub's status and none of its text", async () => {
  const failed = (stderr: string) => privateRuns("token", () => Promise.reject(Object.assign(new Error("Command failed: gh api private-name"), { stderr })))([]);
  await assert.rejects(failed("gh: private-name (HTTP 403)"), { message: "Cannot read the private runs: HTTP 403" });
  await assert.rejects(failed("private-name is down"), { message: "Cannot read the private runs: no answer" });
  await assert.rejects(setUp([], { refuse: "workflows/nightly-proof.yml", answer: "private-name is down" }).prove(), { message: "GITHUB_LIST_INVALID" });
});

void test("a build that does not state its number gets no proof, and the job says so", async () => {
  const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4)], { commitCount: undefined });
  assert.equal(await job.prove(), undefined);
  assert.deepEqual([job.lines, job.published()], [[`Nothing to prove. ${commit(2).slice(0, 9)}: the build does not say how new it is.`], []]);
});

void test("a rerun never counts, and the job says so", async () => {
  const job = setUp([privateRun(install, 71, 2, 3, { run_attempt: 2 }), privateRun(start, 81, 2, 4)]);
  assert.equal(await job.prove(), undefined);
  assert.deepEqual(job.lines, ["Run 71 of install-runs.yml ignored: only a first attempt counts, not a rerun.", `Nothing to prove. ${commit(2).slice(0, 9)}: no install run of this build passed on both Windows and macOS.`]);
});

void test("each build that could not be proven is named with its own reason, newest first", async () => {
  const ci = { id: 1001, run_attempt: 1, path: ".github/workflows/ci.yml", event: "push", head_branch: "main", head_sha: commit(1), status: "completed", conclusion: "success" };
  const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 1, 4), privateRun(start, 82, 2, 4)], { ci: [ci] });
  assert.equal(await job.prove(), undefined);
  assert.deepEqual(job.lines, [`Nothing to prove. ${commit(2).slice(0, 9)}: CI has not passed.`, `Nothing to prove. ${commit(1).slice(0, 9)}: no install run of this build passed on both Windows and macOS.`]);
  await assert.rejects(job.prove(commit(1)), { message: `Not proven: ${commit(1)}: no install run of this build passed on both Windows and macOS` });
});

void test("the newest build that passed everything wins, and a person can name an older one", async () => {
  const runs = [privateRun(install, 71, 1, 3), privateRun(install, 72, 2, 3), privateRun(start, 81, 1, 4), privateRun(start, 82, 2, 4)];
  assert.equal(await setUp(runs).prove(), commit(2));
  assert.equal(await setUp(runs).prove(commit(1)), commit(1));
  const newestFailed = [runs[0]!, privateRun(install, 72, 2, 3, { conclusion: "failure" }), ...runs.slice(2)];
  assert.equal(await setUp(newestFailed).prove(), commit(1));
});

void test("a build older than the 10 kept proofs is not proven again", async () => {
  const job = setUp([privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4)], { commitCount: 7002 });
  for (let index = 11; index <= 20; index += 1) { addBuild(job.fake, index, 1); addProof(job.fake, index); }
  assert.equal(await job.prove(), undefined);
  await assert.rejects(job.prove(commit(2)), /10 newer builds are already proven/u);
  assert.equal(job.published().length, 10);
});

void test("a build is proven while fewer than 150 newer ones are published, 30 before the clean-up may delete it", async () => {
  const runs = [privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4)];
  const newest = setUp(runs), old = setUp(runs);
  for (let index = 11; index <= 160; index += 1) {
    if (index < 160) addBuild(newest.fake, index, 3);
    addBuild(old.fake, index, 3);
  }
  assert.equal(await newest.prove(), commit(2));
  assert.equal(await old.prove(), undefined);
  assert.deepEqual(old.lines, [`Nothing to prove. ${commit(2).slice(0, 9)}: 150 or more newer builds are published, too old to prove.`]);
  await assert.rejects(old.prove(commit(2)), /150 or more newer builds are published/u);
  assert.deepEqual([old.published(), KEEP_BUILDS], [[], 180]);
});

void test("private runs or proofs that cannot be read fail the job and write nothing", async () => {
  const runs = [privateRun(install, 71, 2, 3), privateRun(start, 81, 2, 4)];
  for (const refuse of ["workflows/nightly-proof.yml", "workflows/install-runs.yml", "runs/81/artifacts"]) {
    const job = setUp(runs, { refuse });
    await assert.rejects(job.prove(), /Cannot read the private runs: HTTP 403/u, refuse);
    assert.deepEqual(job.published(), [], refuse);
  }
  const job = setUp(runs);
  addProof(job.fake, 1, { ...proofOf(1), needs: {} });
  await assert.rejects(job.prove(), /it is not a valid proof/u);
});

void test("the needs come from the build's own capabilities file, and one that does not state them all gives none", () => {
  const stamp = { build: commit(2), node: "22.23.4", herdr: "0.9.5", connectorProtocol: { min: 58, max: 61 }, reviewHistorySchema: 5 };
  assert.deepEqual(factsFromCapabilities(JSON.stringify(stamp), commit(2)).needs, needs);
  for (const field of ["node", "herdr", "connectorProtocol", "reviewHistorySchema"]) assert.equal(factsFromCapabilities(JSON.stringify({ ...stamp, [field]: undefined }), commit(2)).needs, undefined, field);
  assert.throws(() => factsFromCapabilities(JSON.stringify(stamp), commit(1)), /does not name build/u);
});

void test("the needs and the build's number come out of the archive itself, and an archive without the capabilities file is refused", async context => {
  const stage = await mkdtemp(join(tmpdir(), "build-proof-test-")), root = `cairn-${commit(2)}`;
  context.after(() => rm(stage, { recursive: true, force: true }));
  await mkdir(join(stage, root));
  const pack = async (name: string, text: string) => {
    await writeFile(join(stage, root, name), text);
    assert.equal((await nativeRun(new AbortController().signal)("tar", ["-czf", join(stage, "build.tar.gz"), "-C", stage, root])).code, 0);
    return readFile(join(stage, "build.tar.gz"));
  };
  await assert.rejects(readArchiveFacts(await pack("SOURCE_SHA.txt", commit(2)), commit(2)), /BUILD_CAPABILITIES\.json/u);
  // Different archives of one build, so facts from anywhere else cannot fit them all.
  for (const [node, commitCount] of [["22.23.4", 7100], ["24.1.0", 7101], ["24.1.0", undefined]] as const) {
    const stamp = { build: commit(2), commitCount, node, herdr: "0.9.5", connectorProtocol: { min: 58, max: 61 }, reviewHistorySchema: 5 };
    assert.deepEqual(await readArchiveFacts(await pack("BUILD_CAPABILITIES.json", JSON.stringify(stamp)), commit(2)), { needs: { ...needs, node }, commitCount });
  }
});

void test("a run counts under the next name of the install repository, and under no stranger's", async () => {
  for (const [full_name, proven] of [["tidewaiter/cairn-install-ops", commit(2)], ["stranger/cairn-install-ops", undefined]] as const) {
    const repository = { full_name };
    const job = setUp([privateRun(install, 71, 2, 3, { repository }), privateRun(start, 81, 2, 4, { event: "workflow_run", repository })]);
    assert.equal(await job.prove(), proven, full_name);
  }
});
