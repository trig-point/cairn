import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import fs, { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fetchPinnedReview, launchReviewRound, type ReviewRoundDirectory } from "../src/review-round-launcher.ts";
import type { SeatProcessGate } from "../src/seat-cli-process.ts";
import { checkoutGit } from "../src/seat-checkout.ts";

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cairn-round-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote");
  await mkdir(remote);
  const checkoutDeadlineAt = Date.now() + 60_000;
  const git = (...args: string[]) => checkoutGit(remote, checkoutDeadlineAt, args);
  await git("init", "--template=", "--initial-branch=main");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base");
  const base = await git("rev-parse", "HEAD");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "pull request");
  const head = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/pull/17/head", head);
  await git("reset", "--hard", base);
  return { remote, pr: 17, head, baseBranch: "main", roundsRoot: root, checkoutDeadlineAt, base };
}

const supervised: SeatProcessGate = start => Promise.resolve(start(() => undefined));
async function fetchFixture(input: Awaited<ReturnType<typeof fixture>>, pins: Partial<Parameters<typeof fetchPinnedReview>[0]> = {}) {
  return fetchPinnedReview({ ...input, baseTip: input.base, mergeBase: input.base, ...pins },
    await mkdtemp(join(input.roundsRoot, "pinned-")), "git", process.env.PATH ?? "", {
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: fixture-only",
    }, new AbortController().signal, supervised, () => assert.fail("Git drain unverified"));
}

void test("fetches a fork PR ref and accepts an advanced base with the same merge base", { skip: process.platform === "win32" }, async context => {
  const input = await fixture(context);
  const git = (...args: string[]) => checkoutGit(input.remote, input.checkoutDeadlineAt, args);
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "advanced main");
  const round = await fetchFixture(input);
  assert.equal(round.baseRef, input.base);
  assert.equal(await checkoutGit(round.checkout, input.checkoutDeadlineAt, ["rev-parse", "HEAD"]), input.head);
  assert.equal(await checkoutGit(round.checkout, input.checkoutDeadlineAt, ["remote"]), "");
  const config = await readFile(join(round.checkout, ".git", "config"), "utf8");
  assert.doesNotMatch(config, /fixture-only|credential|extraHeader/u);
});

void test("names wrong head, wrong merge base, and divergent base tip separately", { skip: process.platform === "win32" }, async context => {
  const input = await fixture(context);
  await assert.rejects(fetchFixture(input, { head: input.base }), { message: "head-mismatch" });
  await assert.rejects(fetchFixture(input, { mergeBase: input.head }), { message: "merge-base-mismatch" });
  await assert.rejects(fetchFixture(input, { baseTip: input.head }), { message: "base-tip-diverged" });
});

void test("refuses disconnected and criss-cross PR histories", { skip: process.platform === "win32" }, async context => {
  const input = await fixture(context);
  const git = (...args: string[]) => checkoutGit(input.remote, input.checkoutDeadlineAt, args);
  const tree = await git("rev-parse", "HEAD^{tree}");
  const commit = (name: string, parents: string[]) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", tree, ...parents.flatMap(parent => ["-p", parent]), "-m", name);
  const orphan = await commit("disconnected", []);
  await git("update-ref", "refs/pull/17/head", orphan);
  await assert.rejects(fetchFixture(input, { head: orphan }), { message: "no-common-ancestor" });
  const other = await commit("other branch", [input.base]);
  const head = await commit("left merger", [input.head, other]);
  const base = await commit("right merger", [other, input.head]);
  await git("update-ref", "refs/pull/17/head", head);
  await git("update-ref", "refs/heads/main", base);
  await assert.rejects(fetchFixture(input, { head }), { message: "multiple-merge-bases" });
});

async function recordVerdict({ directory }: ReviewRoundDirectory) {
  const disposition = join(directory, "verdict.json");
  const evidence = join(directory, "evidence.txt");
  await writeFile(disposition, '{"verdict":"ship"}');
  await writeFile(evidence, "recorded evidence");
  return { disposition, evidence: [evidence] };
}

void test("launches at the detached PR head, preserves origin and reads back the archive", async context => {
  const input = await fixture(context);
  const result = await launchReviewRound(input, async round => {
    assert.equal(basename(round.checkout), "checkout");
    assert.equal(dirname(round.checkout), round.directory);
    assert.equal(await checkoutGit(round.checkout, input.checkoutDeadlineAt, ["rev-parse", "HEAD"]), input.head);
    assert.equal(await checkoutGit(round.checkout, input.checkoutDeadlineAt, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
    assert.equal(await checkoutGit(round.checkout, input.checkoutDeadlineAt, ["config", "--get", "remote.origin.url"]), input.remote);
    return recordVerdict(round);
  });
  assert.deepEqual(result.archiveReadBack, { ok: true });
  assert.equal(await readFile(join(result.archive, "disposition"), "utf8"), '{"verdict":"ship"}');
  assert.equal(await readFile(join(result.archive, "evidence", "evidence.txt"), "utf8"), "recorded evidence");
});

void test("reports an unreadable archived verdict as a failed read-back", async context => {
  const input = await fixture(context);
  const mock = context.mock.method(fs, "readFile", (path: string) => {
    if (basename(dirname(path)) === "archive" && basename(path) === "disposition") {
      return Promise.reject(Object.assign(new Error("archive file unavailable"), { code: "EIO" }));
    }
    return readOriginal(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await launchReviewRound(input, recordVerdict);
    assert.deepEqual(result.archiveReadBack, { ok: false, error: "archive file unavailable" });
    assert.equal((await readOriginal(join(result.archive, "disposition"))).toString(), '{"verdict":"ship"}');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

const readOriginal = fs.readFile;
