import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AGENT_CONFIG_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { MAP_CALL_CAPS, githubMapSource } from "../src/architecture-map-source.ts";
import { MAP_READ_CAPS, MAP_STALE_MS, REPOSITORY_MAP_FILE, RepositoryMaps } from "../src/architecture-maps.ts";
import { ArchitectureStore } from "../src/architecture-store.ts";
import { repositoryNames } from "../src/repository-names.ts";
import { GitHubMergeReader } from "../src/tracked-work-github.ts";

const REPOSITORY = "owner/repo";
const START = Date.parse("2026-12-01T00:00:00.000Z");
const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const CODE = "src/app.ts";
const CAPTURED = JSON.parse(readFileSync(new URL("./fixtures/tracked-work/github-captured.json", import.meta.url), "utf8")) as { errors: { type: string; message: string }[] };

// The capture holds this name in place of the host it was read from.
const PULLS = JSON.parse(readFileSync(new URL("./fixtures/architecture-map-pulls-captured.json", import.meta.url), "utf8").replaceAll("GITHUB_WEB_ORIGIN", GITHUB_WEB_ORIGIN)) as Record<"open" | "closed" | "merged" | "none", { data: Record<string, unknown>; errors?: Record<string, unknown>[] }>;

type Call = Readonly<{ query: string; variables: Record<string, string>; authorization: string | null }>;
type Entry = Record<string, unknown> | null;

function model(paths: readonly string[] = [CODE]) {
  return {
    boxes: [{ id: "app", kind: "system", name: "App", technology: "TypeScript", description: "Runs.", details: "Does the work.",
      parent: null, pointers: paths.map(path => ({ path, symbol: "run" })) }],
    connections: [],
    levels: [{ level: null, groups: [{ name: "All", boxes: ["app"] }] }],
  };
}

const blob = (text: string, change: Record<string, unknown> = {}): Entry =>
  ({ __typename: "Blob", byteSize: Buffer.byteLength(text), isBinary: false, isTruncated: false, text, ...change });
const goodFiles = (): Record<string, Entry> => ({ [REPOSITORY_MAP_FILE]: blob(JSON.stringify(model())), [CODE]: blob("function run() {}") });

async function setup(context: TestContext, repository = REPOSITORY) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-map-source-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ArchitectureStore(join(directory, "architecture.json"), message => assert.fail(message));
  store.record(repository, new Date(START).toISOString());
  await store.written();
  const remote = {
    commit: FIRST,
    files: goodFiles(),
    calls: [] as Call[],
    reply: undefined as (() => Response) | undefined,
    head: { nameWithOwner: REPOSITORY } as Record<string, unknown>,
  };
  const asked: string[] = [];
  const github = new GitHubMergeReader({
    access: owner => {
      asked.push(owner);
      return Promise.resolve(owner === "owner" || owner === "trig-point" ? { kind: "ready", token: "token-owner", generation: "1" } : { kind: "no-access", reason: "missing" });
    },
    readyOwners: () => Promise.resolve(["owner"]),
    refreshIntervalMs: 3_600_000,
    now: () => new Date(START),
    fetchRequest: (_input, init) => {
      const body = JSON.parse(init!.body as string) as Omit<Call, "authorization">;
      remote.calls.push({ ...body, authorization: new Headers(init!.headers).get("authorization") });
      if (remote.reply !== undefined) return Promise.resolve(remote.reply());
      const entries = Object.entries(body.variables).filter(([name]) => name.startsWith("file")).map(([name, expression]) => {
        const at = expression.indexOf(":");
        assert.equal(expression.slice(0, at), remote.commit);
        return [name, remote.files[expression.slice(at + 1)] ?? null] as const;
      });
      const found = { ...remote.head, defaultBranchRef: { target: { oid: remote.commit } }, ...Object.fromEntries(entries) };
      return Promise.resolve(Response.json({ data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-01T01:00:00Z" }, repository: found } }));
    },
  });
  const source = githubMapSource(github);
  let now = START;
  const maps = new RepositoryMaps({ store, source, now: () => new Date(now), diagnostics: message => {
    if (!message.startsWith("Repository pull request lookup")) assert.fail(message);
  } });
  const refreshed = async (wait = MAP_STALE_MS) => {
    now += wait;
    await maps.open(repository);
    await maps.settled();
    const opened = await maps.open(repository);
    assert.ok(opened.kind === "map");
    const listed = await maps.list();
    assert.ok(listed.kind === "read");
    await maps.settled();
    const stored = (await store.maps())?.get(repository);
    const decided = stored?.decided?.outcome === "invalid" ? stored.decided.reason : undefined;
    return { map: listed.repositories[0]!.map.state, commit: opened.response.commit, reason: stored?.failure?.reason ?? decided };
  };
  return { source, remote, asked, refreshed, maps, github };
}

/** The paths a call asked text for. */
const textPaths = (calls: readonly Call[]) => calls.filter(call => /\btext\b/u.test(call.query))
  .map(call => Object.entries(call.variables).filter(([name]) => name.startsWith("file")).map(([, value]) => value.slice(41)));

void test("a map and its files are read at the default branch's one commit with variables only, and an unchanged commit reads no files", async context => {
  const { remote, refreshed } = await setup(context);
  assert.deepEqual(await refreshed(0), { map: "accepted", commit: FIRST, reason: undefined });
  assert.deepEqual(textPaths(remote.calls), [[REPOSITORY_MAP_FILE], [CODE]]);
  for (const call of remote.calls) {
    assert.equal(call.authorization, "Bearer token-owner");
    assert.ok(![REPOSITORY_MAP_FILE, CODE, FIRST, REPOSITORY].some(value => call.query.includes(value)), call.query);
  }
  remote.calls.length = 0;
  assert.equal((await refreshed()).commit, FIRST);
  assert.equal(remote.calls.length, 1);
  assert.ok(!remote.calls[0]!.query.includes("object("));
});

void test("each GitHub read that cannot finish is could-not-check with its reason and keeps the accepted copy", async context => {
  const rows: readonly (readonly [string, (remote: Awaited<ReturnType<typeof setup>>["remote"]) => void, RegExp])[] = [
    ["truncated", remote => { remote.files = { ...goodFiles(), [CODE]: blob("run", { isTruncated: true }) }; }, /truncated/u],
    ["binary", remote => { remote.files = { ...goodFiles(), [CODE]: blob("run", { isBinary: true }) }; }, /binary/u],
    ["rate limit", remote => { remote.reply = () => new Response("{}", { status: 429, headers: { "retry-after": "120" } }); }, /rate-limited/u],
    ["refused repository", remote => { remote.reply = () => Response.json({ data: { repository: null }, errors: [{ ...CAPTURED.errors.find(error => error.type === "NOT_FOUND"), path: ["repository"] }] }); }, /read-error: Could not resolve to a Repository/u],
    ["another repository", remote => { remote.head = { nameWithOwner: "owner/renamed" }; }, /repository-mismatch/u],
    ["a partial reply", remote => { remote.reply = () => Response.json({ data: { repository: { nameWithOwner: REPOSITORY } }, errors: [{ message: "timeout" }] }); }, /read-error: timeout/u],
  ];
  for (const [name, change, reason] of rows) {
    await context.test(name, async subtest => {
      const { remote, refreshed } = await setup(subtest);
      await refreshed(0);
      remote.commit = SECOND;
      change(remote);
      remote.calls.length = 0;
      const after = await refreshed();
      assert.deepEqual([after.map, after.commit], ["could-not-check", FIRST]);
      assert.match(after.reason ?? "", reason);
      if (name === "binary") assert.deepEqual(textPaths(remote.calls), [[REPOSITORY_MAP_FILE]]);
    });
  }
});

void test("a pointed-at file over the byte limit is a fault of the map, and its text is never asked for", async context => {
  const { remote, refreshed } = await setup(context);
  await refreshed(0);
  remote.commit = SECOND;
  remote.files = { ...goodFiles(), [CODE]: blob("function run() {}", { byteSize: MAP_READ_CAPS.fileBytes + 1 }) };
  remote.calls.length = 0;
  assert.deepEqual(await refreshed(), { map: "invalid", commit: FIRST, reason: "the files are over the byte limit" });
  assert.deepEqual(textPaths(remote.calls), [[REPOSITORY_MAP_FILE]]);
});

void test("a completed read that finds no map file is no-map, and a missing or directory pointer is an outdated link", async context => {
  const none = await setup(context);
  none.remote.files = {};
  assert.equal((await none.refreshed(0)).map, "no-map");
  for (const entry of [null, { __typename: "Tree" }]) {
    const gone = await setup(context);
    gone.remote.files = { ...goodFiles(), [CODE]: entry };
    assert.deepEqual(await gone.refreshed(0), { map: "accepted", commit: FIRST, reason: undefined });
    const opened = await gone.maps.open(REPOSITORY);
    assert.ok(opened.kind === "map" && opened.response.model !== null);
    assert.deepEqual(opened.response.outdated, [{ path: CODE, symbol: "run" }]);
  }
});

void test("text calls are split by bytes and by file count, and every file comes back", async context => {
  const { source, remote } = await setup(context);
  const large = ["one", "two", "three", "four", "five"];
  const small = Array.from({ length: MAP_CALL_CAPS.files + 1 }, (_, index) => `small${index}`);
  remote.files = Object.fromEntries([
    ...large.map(path => [path, blob(path, { byteSize: MAP_READ_CAPS.fileBytes })] as const),
    ...small.map(path => [path, blob(path, { byteSize: 1 })] as const),
  ]);
  const read = await source.files(REPOSITORY, FIRST, [...large, ...small], new AbortController().signal);
  assert.ok(read.kind === "read");
  assert.deepEqual([...read.files.keys()], [...large, ...small]);
  assert.deepEqual(textPaths(remote.calls).map(paths => paths.length), [4, MAP_CALL_CAPS.files, 2]);
});

void test("an owner with no key is could-not-check and no other owner's key is tried", async context => {
  const { remote, asked, refreshed } = await setup(context, "stranger/repo");
  const after = await refreshed(0);
  // The map read and the pull request lookup each ask for a key.
  assert.deepEqual([after.map, remote.calls, [...new Set(asked)]], ["could-not-check", [], ["stranger"]]);
});

const PUBLIC = "trig-point/cairn";

async function pullsOf(context: TestContext, body: unknown, repositories: readonly string[]) {
  const { remote } = await setup(context);
  remote.reply = () => Response.json(body);
  const source = githubMapSource(new GitHubMergeReader({
    access: () => Promise.resolve({ kind: "ready", token: "token", generation: "1" }),
    refreshIntervalMs: 3_600_000,
    fetchRequest: (_input, init) => {
      remote.calls.push({ ...JSON.parse(init!.body as string) as Omit<Call, "authorization">, authorization: null });
      return Promise.resolve(remote.reply!());
    },
  }));
  return { read: await source.pulls(repositories[0]!.split("/")[0]!, repositories, new AbortController().signal), calls: remote.calls };
}

const none = { kind: "read", open: undefined, merged: undefined, closed: undefined } as const;
const link = (number: number) => `${GITHUB_WEB_ORIGIN}/${PUBLIC}/pull/${number}`;

void test("captured pull request replies give the open, closed and merged links, and one error fails only its repository", async context => {
  const open = await pullsOf(context, PULLS.open, [PUBLIC, "trig-point/no-such-repository"]);
  assert.deepEqual(open.read[0], { ...none, open: link(275) });
  assert.match(open.read[1]!.kind === "could-not-check" ? open.read[1]!.reason : "", /read-error: Could not resolve/u);
  assert.equal(open.calls.length, 1);
  assert.deepEqual(open.calls[0]!.variables, { owner: "trig-point", branch: "agent/architecture-map", name0: "cairn", name1: "no-such-repository" });
  for (const [name, expected] of [["closed", { ...none, closed: link(210) }], ["merged", { ...none, merged: link(268) }], ["none", none]] as const) {
    assert.deepEqual((await pullsOf(context, PULLS[name], [PUBLIC])).read, [expected], name);
  }
});

void test("only the newest finished pull request of this repository decides between merged and closed", async context => {
  const node = (number: number, state: string) => ({ url: link(number), state, baseRefName: "main", isCrossRepository: false });
  const reply = (nodes: object[]) => ({ data: { repo0: { nameWithOwner: PUBLIC, defaultBranchRef: { name: "main" },
    open: { pageInfo: { hasNextPage: false }, nodes: [] }, finished: { pageInfo: { hasNextPage: true }, nodes } } } });
  assert.deepEqual((await pullsOf(context, reply([node(2, "CLOSED"), node(1, "MERGED")]), [PUBLIC])).read, [{ ...none, closed: link(2) }]);
  assert.deepEqual((await pullsOf(context, reply([node(2, "MERGED"), node(1, "CLOSED")]), [PUBLIC])).read, [{ ...none, merged: link(2) }]);
});

void test("a fork's pull request, another base or an unread older page is never taken for an answer", async context => {
  const node = (change: object) => ({ url: link(1), state: "OPEN", baseRefName: "main", isCrossRepository: false, ...change });
  const reply = (nodes: object[], hasNextPage = false) => ({ data: { repo0: { nameWithOwner: PUBLIC, defaultBranchRef: { name: "main" },
    open: { pageInfo: { hasNextPage }, nodes }, finished: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
  const others = [node({ isCrossRepository: true }), node({ baseRefName: "release" })];
  assert.deepEqual((await pullsOf(context, reply(others), [PUBLIC])).read, [none]);
  assert.deepEqual((await pullsOf(context, reply(others, true), [PUBLIC])).read, [{ kind: "could-not-check", reason: "too many pull requests to check" }]);
  assert.deepEqual((await pullsOf(context, { ...reply([]), errors: [{ message: "timeout" }] }, [PUBLIC])).read,
    [{ kind: "could-not-check", reason: "read-error: timeout" }]);
});

void test("only an owner's key that GitHub answers with no repository leaves it unseen, and another name is a move", async context => {
  const notFound = { ...CAPTURED.errors.find(error => error.type === "NOT_FOUND"), path: ["repo0"] };
  const reply = { data: { repo0: null, repo1: { nameWithOwner: "New-Owner/Cairn" }, repo2: null }, errors: [notFound, { message: "timeout", path: ["repo2"] }] };
  const { read } = await pullsOf(context, reply, [PUBLIC, "trig-point/moved", "trig-point/slow"]);
  assert.deepEqual(read.map(each => each.kind === "could-not-check" ? each.unseen === true : each), [true, { kind: "moved", repository: "new-owner/cairn" }, false]);
});

void test("the other owners' keys are asked for the name alone, once each, until one answers", async () => {
  const calls: Call[] = [];
  const source = githubMapSource(new GitHubMergeReader({
    access: owner => Promise.resolve({ kind: "ready", token: `token-${owner}`, generation: "1" }),
    readyOwners: () => Promise.resolve(["owner", "blind", "sees", "later"]),
    refreshIntervalMs: 3_600_000,
    fetchRequest: (_input, init) => {
      const authorization = new Headers(init!.headers).get("authorization");
      calls.push({ ...JSON.parse(init!.body as string) as Omit<Call, "authorization">, authorization });
      return Promise.resolve(Response.json(authorization === "Bearer token-sees"
        ? { data: { repository: { nameWithOwner: "New-Owner/Repo" } } }
        : { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve" }] }));
    },
  }));
  assert.equal(await source.movedName(REPOSITORY, new AbortController().signal), "new-owner/repo");
  assert.deepEqual(calls.map(call => call.authorization), ["Bearer token-blind", "Bearer token-sees"]);
  for (const call of calls) {
    assert.deepEqual(call.variables, { owner: "owner", name: "repo" });
    assert.match(call.query, /repository\(owner: \$owner, name: \$name\) \{ nameWithOwner \}\s*\}$/u);
  }
});

void test("another key that still reads the asked name ends the walk with no move", async () => {
  const asked: (string | null)[] = [];
  const source = githubMapSource(new GitHubMergeReader({
    access: owner => Promise.resolve({ kind: "ready", token: `token-${owner}`, generation: "1" }),
    readyOwners: () => Promise.resolve(["sees", "later"]),
    refreshIntervalMs: 3_600_000,
    fetchRequest: (_input, init) => {
      asked.push(new Headers(init!.headers).get("authorization"));
      return Promise.resolve(Response.json({ data: { repository: { nameWithOwner: "Owner/Repo" } } }));
    },
  }));
  assert.equal(await source.movedName(REPOSITORY, new AbortController().signal), undefined);
  assert.deepEqual(asked, ["Bearer token-sees"]);
});

void test("a linked repository's answer has to carry its recorded number, and another name is no move", async context => {
  const { source, remote, github } = await setup(context);
  github.followRepositoryNames(() => repositoryNames([{ githubId: 7, present: REPOSITORY, first: "owner/former", names: ["owner/former", REPOSITORY] }]));
  const signal = new AbortController().signal;
  const rows = [[REPOSITORY, 7, "commit", "read"], [REPOSITORY, 8, "repository-mismatch", "repository-mismatch"],
    ["owner/elsewhere", 7, "repository-mismatch", "repository-mismatch"]] as const;
  for (const [nameWithOwner, databaseId, head, pulls] of rows) {
    remote.head = { nameWithOwner, databaseId };
    const read = await source.head(REPOSITORY, signal);
    assert.equal(read.kind === "could-not-check" ? read.reason : read.kind, head, nameWithOwner);
    assert.match(remote.calls.at(-1)!.query, /databaseId/u);
    const none = { pageInfo: { hasNextPage: false }, nodes: [] };
    remote.reply = () => Response.json({ data: { repo0: { nameWithOwner, databaseId, defaultBranchRef: { name: "main" }, open: none, finished: none } } });
    const [looked] = await source.pulls("owner", [REPOSITORY], signal);
    assert.equal(looked!.kind === "could-not-check" ? looked!.reason : looked!.kind, pulls, nameWithOwner);
    assert.match(remote.calls.at(-1)!.query, /databaseId/u);
    remote.reply = undefined;
  }
});

void test("an answer under the next name of our own repository is accepted, and a stranger's name is refused", async context => {
  const { source, remote } = await setup(context);
  for (const [nameWithOwner, expected] of [["tidewaiter/agent-config", "commit"], ["stranger/agent-config", "repository-mismatch"]] as const) {
    remote.head = { nameWithOwner };
    const read = await source.head(AGENT_CONFIG_REPOSITORY, new AbortController().signal);
    assert.equal(read.kind === "could-not-check" ? read.reason : read.kind, expected, nameWithOwner);
  }
});
