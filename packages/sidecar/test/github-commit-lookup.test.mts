import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GITHUB_COMMIT_PATH, githubCommitResponseSchema } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import { createCommitLookUp } from "../src/github-commit-lookup.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";
import { ALLOWED_ORIGIN, VALID_TOKEN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar } from "./helpers.mts";

type Fields = Record<string, unknown>;
type Reply = { data: Fields; errors?: Fields[] };
/**
 * Recorded from GitHub's GraphQL endpoint with this lookup's query. `ambiguous` is a short hash in torvalds/linux that
 * answered null while 12 characters of the same hash answered its commit.
 */
const captured = JSON.parse(readFileSync(new URL("./fixtures/github-commit-captured.json", import.meta.url), "utf8")) as
  Record<"full" | "short" | "missing" | "ambiguous" | "tree" | "hiddenRepository", Reply>;

const READ_AT = "2026-12-22T12:00:00.000Z";
const TOKEN = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
const FULL = "f94e08c4f9d7364e3b93073fc2e4fd36658e1734";
const FACTS = {
  firstLine: "CAI-6494 Look up one GitHub pull request on the host when the operator asks (#268)",
  author: "mhas",
  authoredAt: "2026-12-22T20:59:33Z",
};

const changed = (change: (commit: Fields) => void): Reply => {
  const reply = structuredClone(captured.full);
  change((reply.data.repository as { object: Fields }).object);
  return reply;
};

function setup(respond: () => Reply = () => captured.full) {
  const calls: Fields[] = [];
  const asked: string[] = [];
  const diagnostics: unknown[] = [];
  const reader = new GitHubMergeReader({
    access: (owner) => { asked.push(owner); return Promise.resolve({ kind: "ready", token: TOKEN, generation: "generation-1" }); },
    readyOwners: () => Promise.resolve(["trig-point"]),
    now: () => new Date(READ_AT),
    refreshIntervalMs: 3_600_000,
    fetchRequest: (_input, init) => {
      calls.push((JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { variables: Fields }).variables);
      return Promise.resolve(Response.json(respond()));
    },
  });
  const lookUp = createCommitLookUp({
    reader, allows: () => true, stopping: new AbortController().signal,
    diagnostics: (message) => { diagnostics.push(message); }, now: () => Date.parse(READ_AT),
  });
  const answer = async (commit: string, repository = "trig-point/cairn") => githubCommitResponseSchema.parse((await lookUp({ repository, commit }))());
  return { lookUp, answer, calls, asked, diagnostics };
}

const outcomeOf = async (reply: Reply, commit = "f94e08c", repository?: string) => {
  const response = await setup(() => reply).answer(commit, repository);
  return response.outcome === "read" ? response.commit : response.reason;
};

void test("a full and a short hash find the commit, and either case is one kept answer", async () => {
  const read = { outcome: "read", commit: FACTS, readAt: READ_AT };
  const full = setup();
  assert.deepEqual([await full.answer(FULL.toUpperCase()), await full.answer(FULL)], [read, read]);
  assert.deepEqual(full.calls, [{ owner: "trig-point", name: "cairn", commit: FULL }]);
  assert.deepEqual(await setup(() => captured.short).answer("F94E08C"), read);
});

void test("an ambiguous or missing hash is not found", async () => {
  assert.deepEqual(
    [await outcomeOf(captured.missing, "0000000"), await outcomeOf(captured.ambiguous, "453cf5e", "torvalds/linux")],
    ["not-found", "not-found"],
  );
});

void test("only a commit whose oid starts with the hash asked for is answered", async () => {
  const rows: readonly (readonly [string, Reply, string])[] = [
    ["a tree", captured.tree, "f1073b7"],
    ["a blob", changed((commit) => { commit.__typename = "Blob"; }), "f94e08c"],
    ["a tag object", changed((commit) => { commit.__typename = "Tag"; }), "f94e08c"],
    ["a branch that looks like a hash", captured.full, "abc1234"],
  ];
  const got = [];
  for (const [name, reply, hash] of rows) got.push([name, await outcomeOf(reply, hash)]);
  assert.deepEqual(got, rows.map(([name]) => [name, "not-found"]));
});

void test("a long message gives its first line only, whatever its line ending, and may be empty or unsigned", async () => {
  const rows: readonly (readonly [string, Reply, unknown])[] = [
    ["a long message", captured.full, FACTS],
    ["a Windows line ending", changed((commit) => { commit.message = "Fix it\r\n\r\nWhy"; }), { ...FACTS, firstLine: "Fix it" }],
    ["an empty message", changed((commit) => { commit.message = ""; }), { ...FACTS, firstLine: "" }],
    ["no author", changed((commit) => { commit.author = null; }), { ...FACTS, author: null }],
    ["no author name", changed((commit) => { commit.author = { name: null }; }), { ...FACTS, author: null }],
    ["an empty author name", changed((commit) => { commit.author = { name: "" }; }), { ...FACTS, author: null }],
  ];
  const got = [];
  for (const [name, reply] of rows) got.push([name, await outcomeOf(reply)]);
  assert.deepEqual(got, rows.map(([name, , facts]) => [name, facts]));
});

void test("a commit reply that cannot be read is refused, and the diagnostic repeats none of it", async () => {
  const unread = setup(() => changed((commit) => { commit.authoredDate = "yesterday"; }));
  const errored = setup(() => ({ ...captured.full, errors: [{ type: "SOMETHING_NEW" }] }));
  assert.deepEqual(
    [await unread.answer("f94e08c"), await errored.answer("f94e08c"), await outcomeOf(captured.hiddenRepository)],
    [{ outcome: "refused", reason: "failed" }, { outcome: "refused", reason: "failed" }, "no-access"],
  );
  assert.deepEqual([...unread.diagnostics, ...errored.diagnostics], [
    "GitHub commit trig-point/cairn@f94e08c could not be read: malformed-response.",
    "GitHub commit trig-point/cairn@f94e08c could not be read: read-error.",
  ]);
});

void test("the commit route refuses a branch name before any key is read or GitHub is called", async (context) => {
  const lookup = setup();
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    githubCommits: { lookUp: lookup.lookUp, diagnostics: () => {} },
  });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${GITHUB_COMMIT_PATH}`;
  const post = async (commit: string) => (await fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}`, origin: ALLOWED_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ repository: "trig-point/cairn", commit }),
  })).status;
  assert.deepEqual([await post("main"), lookup.asked, lookup.calls], [400, [], []]);
  assert.deepEqual([await post("f94e08c"), lookup.calls.length], [200, 1]);
});
