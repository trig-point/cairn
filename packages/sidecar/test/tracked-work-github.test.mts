import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, GITHUB_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import { sourceSnapshotSchemas, type ExternalRef } from "@cairn/contract/tracked-work";
import type { OwnerAccess } from "../src/github-access.ts";
import { headChecksOf } from "../src/github-check-runs.ts";
import { GITHUB_HOUR_MS, RATE_LIMIT_FALLBACK_MS, SendGate, REQUEST_TIMEOUT_MS, SECONDARY_LIMIT_MINIMUM_MS } from "../src/tracked-work-limits.ts";
import { WORKFLOW_RUNS_KEPT_MS } from "../src/github-workflow-runs.ts";
import { GitHubMergeReader, type MergeReadCaps } from "../src/tracked-work-github.ts";
import { refKey } from "../src/tracked-work-state.ts";
import { repositoryNames, unjoinedExternalId } from "../src/repository-names.ts";
import { blob, KEEL_EXPRESSION, KEEL_ROWS, KEEL_SNAPSHOT, KEEL_SOURCE, keelReply, tasksFile } from "./support/tracked-work-keel-sample.mts";

type Fields = Record<string, unknown>;
type Pull = { number: number; title?: unknown; state: string; merged: boolean; mergedAt: string | null; closedAt: string | null; mergeCommit: { oid: string } | null };
type Entry = { nameWithOwner: string; pullRequest: Pull | null };
type ApiError = { type: string; path: string[]; message: string };
type Reply = { data: Record<string, unknown>; errors?: ApiError[] };
const repo = (body: Reply, alias = "pr0"): Entry => body.data[alias] as Entry;
const pull = (body: Reply, alias = "pr0"): Pull => repo(body, alias).pullRequest as Pull;
type Call = Readonly<{ url: string; authorization: string | null; query: string; variables: Fields; signal?: AbortSignal | null | undefined }>;

/** Recorded from GitHub's GraphQL endpoint for trig-point/cairn: PR 2708 merged, 2710 open, 2660 closed, 99999999 missing, and a missing repository. */
const captured = JSON.parse(readFileSync(new URL("./fixtures/tracked-work/github-captured.json", import.meta.url), "utf8")) as Reply & { errors: ApiError[] };
const CAPTURED_ENTRIES: Record<number, { entry: unknown; errors: ApiError[] }> = {
  2708: { entry: captured.data.pr0, errors: [] },
  2710: { entry: captured.data.pr1, errors: [] },
  2660: { entry: captured.data.pr2, errors: [] },
  99999999: { entry: captured.data.pr3, errors: [{ ...captured.errors[1], path: ["ALIAS", "pullRequest"] }] },
  1: { entry: captured.data.pr4, errors: [{ ...captured.errors[0], path: ["ALIAS"] }] },
};
const START = Date.parse("2026-12-08T00:00:00.000Z");
const ref = (externalId: string): ExternalRef => ({ connectionId: "github-work", externalId });
const cairn = (number: number) => ref(`trig-point/cairn#${number}`);
const TOKEN = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
const ready: OwnerAccess = { kind: "ready", token: TOKEN, generation: "generation-1" };

/** Answers each alias from the captured entries, as GitHub does; unknown PR numbers read as missing. */
function answer(call: Call, change: (body: Reply) => Reply = (body) => body, limit: Fields = {}): Reply {
  const data: Fields = { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-08T01:00:00Z", ...limit } };
  const errors: ApiError[] = [];
  for (const name of Object.keys(call.variables).filter((key) => key.startsWith("number"))) {
    const alias = `pr${name.slice(6)}`;
    const known = CAPTURED_ENTRIES[call.variables[name] as number] ?? CAPTURED_ENTRIES[99999999]!;
    data[alias] = structuredClone(known.entry);
    errors.push(...known.errors.map((error) => ({ ...error, path: [alias, ...error.path.slice(1)] })));
  }
  return change({ data, ...errors.length === 0 ? {} : { errors } });
}

function setup(options: { access?: (owner: string) => OwnerAccess; respond?: (call: Call, count: number) => Response | Promise<Response>; caps?: Partial<MergeReadCaps>; sendsPerRead?: number; readyOwners?: readonly string[]; diagnostics?: (message: string) => void } = {}) {
  const calls: Call[] = [];
  const clock = { now: START };
  const lookups = { access: 0, owners: 0 };
  let inFlight = 0;
  let concurrent = 0;
  const reader = new GitHubMergeReader({
    access: (owner) => { lookups.access++; return Promise.resolve(options.access?.(owner) ?? ready); },
    readyOwners: () => { lookups.owners++; return Promise.resolve(options.readyOwners ?? []); },
    now: () => new Date(clock.now),
    refreshIntervalMs: (options.sendsPerRead ?? 10) * REQUEST_TIMEOUT_MS,
    caps: options.caps,
    diagnostics: options.diagnostics,
    fetchRequest: async (input, init) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { query: string; variables: Fields };
      const call = { url: input instanceof URL ? input.href : typeof input === "string" ? input : input.url, authorization: new Headers(init?.headers).get("authorization"), signal: init?.signal, ...body };
      calls.push(call);
      concurrent = Math.max(concurrent, ++inFlight);
      try { return await (options.respond?.(call, calls.length) ?? Response.json(answer(call))); } finally { inFlight--; }
    },
  });
  const read = async (refs: readonly ExternalRef[]) => (await reader.readMerges(refs, new AbortController().signal));
  return { reader, calls, clock, read, lookups, concurrent: () => concurrent };
}

void test("the PR status read keeps only known queue steps from the current head", async () => {
  const oid = "a".repeat(40);
  const cases = [
    ["Waiting for a checks slot", "IN_PROGRESS", oid, "waiting"],
    ["Running merge queue checks", "IN_PROGRESS", oid, "testing"],
    ["Waiting for the failed checks of #42", "IN_PROGRESS", oid, "blocked"],
    ["Checks aborted", "IN_PROGRESS", oid, "failed"],
    ["Waiting for queue conditions to match", "COMPLETED", oid, "outside"],
    ["Merge queue is ready", "COMPLETED", oid, "outside"],
    ["Merged via merge queue", "COMPLETED", oid, "merged"],
    ["Waiting for a checks slot", "IN_PROGRESS", "b".repeat(40), undefined],
    ["Waiting for a checks slot", "COMPLETED", oid, undefined],
    ["In merge queue", "IN_PROGRESS", oid, undefined],
    [null, "IN_PROGRESS", oid, undefined],
  ] as const;
  for (const [title, status, head, expected] of cases) {
    const diagnostics: string[] = [];
    const { reader, calls, clock } = setup({ diagnostics: (message) => diagnostics.push(message), respond: (call) => Response.json(answer(call, (body) => {
      const context = { __typename: "CheckRun", databaseId: 45, name: "Mergify Merge Queue", title, status, conclusion: "NEUTRAL", checkSuite: { app: { databaseId: 10562 }, workflowRun: null } };
      Object.assign(pull(body), { state: "OPEN", isDraft: false, headRefOid: oid, commits: { nodes: [{ commit: { oid: head,
        statusCheckRollup: { state: "PENDING", contexts: { totalCount: 1, nodes: [context] } } } }] } });
      return body;
    })) });
    const result = (await reader.readPrStatuses([cairn(2710)], new AbortController().signal)).reads.get(refKey(cairn(2710)))!.result;
    assert.equal(result.outcome === "read" ? result.snapshot.queueStep : result.outcome, expected, String(title));
    assert.match(calls[0]!.query, /\btitle\b/u);
    assert.match(calls[0]!.query, /mergeQueueEntry \{ state \}/u);
    assert.equal(diagnostics.length, title === "In merge queue" ? 1 : 0);
    if (title === "In merge queue") {
      clock.now += GITHUB_HOUR_MS;
      await reader.readPrStatuses([cairn(2710)], new AbortController().signal);
      assert.equal(diagnostics.length, 1);
    }
  }
});

void test("GitHub queue states and unread checks never imply a batch wait", async () => {
  const oid = "a".repeat(40);
  const cases = [["AWAITING_CHECKS", "testing"], ["UNMERGEABLE", "failed"], ["QUEUED", undefined],
    ["LOCKED", undefined], ["MERGEABLE", undefined], [null, undefined]] as const;
  for (const [state, expected] of cases) {
    const { reader } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      Object.assign(pull(body), { state: "OPEN", isDraft: false, headRefOid: oid, mergeQueueEntry: state === null ? null : { state },
        commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: "SUCCESS", contexts: { totalCount: 0, nodes: [] } } } }] } });
      return body;
    })) });
    const result = (await reader.readPrStatuses([cairn(2710)], new AbortController().signal)).reads.get(refKey(cairn(2710)))!.result;
    assert.equal(result.outcome === "read" ? result.snapshot.queueStep : result.outcome, expected, String(state));
  }
  const { reader } = setup({ respond: (call) => Response.json(answer(call, (body) => {
    Object.assign(pull(body), { state: "OPEN", isDraft: false, headRefOid: oid, mergeQueueEntry: { state: "QUEUED" },
      commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: "PENDING", contexts: { totalCount: 1, nodes: [
        { __typename: "CheckRun", databaseId: 45, name: "Mergify Merge Queue", title: "Waiting for a checks slot", status: "IN_PROGRESS",
          conclusion: null, checkSuite: { app: { databaseId: 10562 }, workflowRun: null } },
      ] } } } }] } });
    body.errors = [{ type: "FORBIDDEN", message: "No access to checks", path: ["pr0", "pullRequest", "commits", "nodes", "0", "commit", "statusCheckRollup"] }];
    return body;
  })) });
  const unread = (await reader.readPrStatuses([cairn(2710)], new AbortController().signal)).reads.get(refKey(cairn(2710)))!.result;
  assert.equal(unread.outcome === "read" ? unread.snapshot.queueStep : unread.outcome, undefined);
});

void test("a queue entry error leaves passed and failed checks readable", async () => {
  const oid = "a".repeat(40);
  const target = ref("example/project#42");
  const results = await Promise.all(["SUCCESS", "FAILURE"].map(async (state) => {
    const { reader } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      body.data.pr0 = { nameWithOwner: "example/project", databaseId: 17, isArchived: false, pullRequest: { number: 42 } };
      Object.assign(pull(body), { state: "OPEN", isDraft: false, headRefOid: oid, mergeQueueEntry: null,
        commits: { nodes: [{ commit: { oid, statusCheckRollup: { state, contexts: { totalCount: 1,
          nodes: [{ __typename: "StatusContext", context: "checks", state }] } } } }] } });
      body.errors = [{ type: "FORBIDDEN", message: "Queue unavailable", path: ["pr0", "pullRequest", "mergeQueueEntry"] }];
      return body;
    })) });
    const result = (await reader.readPrStatuses([target], new AbortController().signal)).reads.get(refKey(target))!.result;
    return result.outcome === "read" ? result.snapshot.checks : result.outcome;
  }));
  assert.deepEqual(results, ["passed", "failed"]);
});

const outcomeOf = (reads: Awaited<ReturnType<ReturnType<typeof setup>["read"]>>, target: ExternalRef) => {
  const { terminal, result } = reads.reads.get(refKey(target))!;
  return { terminal, result };
};

void test("an open pull request of an archived repository is marked by both reads", async () => {
  const target = cairn(2710);
  const read = async (isArchived: boolean) => {
    const { reader, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      Object.assign(body.data.pr0!, { isArchived });
      Object.assign(pull(body), { state: "OPEN", merged: false, isDraft: false, headRefOid: "a".repeat(40), commits: { nodes: [{ commit: { oid: "a".repeat(40), statusCheckRollup: null } }] } });
      return body;
    })) });
    const [status, merge] = [await reader.readPrStatuses([target], new AbortController().signal), await reader.readMerges([target], new AbortController().signal)];
    // The fake answers the field whatever is asked, so the queries are checked themselves.
    for (const { query } of calls) assert.match(query, /isArchived/u);
    return [status, merge].map(({ reads }) => { const { result } = reads.get(refKey(target))!; return result.outcome === "read" && "archived" in result.snapshot; });
  };
  assert.deepEqual([await read(true), await read(false)], [[true, true], [false, false]]);
});

void test("the PR status query separates rollup errors and unusable heads from malformed pulls", async () => {
  const oid = "a".repeat(40);
  // Test contract corrected because: CAI-7366 reads the checks themselves, so a rollup carries them.
  const rollupOf = (...states: string[]) => ({ state: "FAILURE", contexts: { totalCount: states.length, nodes: states.map((state) => ({ __typename: "StatusContext", context: state, state })) } });
  const cases: readonly [unknown, string | null, unknown, unknown, unknown, string][] = [
    [rollupOf("PENDING"), null, oid, "OPEN", false, "pending"],
    [rollupOf("EXPECTED", "SUCCESS"), null, oid, "OPEN", false, "pending"],
    [rollupOf("FAILURE", "PENDING"), null, oid, "OPEN", false, "failed"],
    [rollupOf("ERROR"), null, oid, "OPEN", false, "failed"],
    [rollupOf("SUCCESS"), null, oid, "OPEN", false, "passed"],
    [rollupOf(), null, oid, "OPEN", false, "none"],
    [{ state: "SUCCESS", contexts: { totalCount: 101, nodes: [] } }, null, oid, "OPEN", false, "passed"],
    [{ state: "FAILURE", contexts: { totalCount: 101, nodes: [] } }, null, oid, "OPEN", false, "unknown"],
    [{ state: "SUCCESS" }, null, oid, "OPEN", false, "unknown"],
    [null, null, oid, "OPEN", true, "none"],
    [null, "statusCheckRollup", oid, "OPEN", false, "unknown"],
    [rollupOf("NEW_VALUE"), null, oid, "OPEN", false, "unknown"],
    [{ state: "SUCCESS" }, null, "b".repeat(40), "OPEN", false, "unknown"],
    [null, null, null, "OPEN", false, "malformed-response"],
    [null, null, oid, "DRAFT", false, "malformed-response"],
    [null, null, oid, "OPEN", "yes", "malformed-response"],
    [null, null, null, "CLOSED", false, "unknown"],
    [null, null, null, "MERGED", false, "unknown"],
  ];
  for (const [rollup, fieldError, head, state, draft, expected] of cases) {
    const { reader, calls, clock } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      Object.assign(pull(body), { state, isDraft: draft, headRefOid: oid, ...draft === true ? {} : { baseRefName: "main" }, commits: {
        nodes: head === null ? [] : [{ commit: { oid: head, statusCheckRollup: rollup } }],
      } });
      if (fieldError !== null) body.errors = [{ type: "FORBIDDEN", message: "No access to checks", path: ["pr0", "pullRequest", "commits", "nodes", "0", "commit", fieldError] }];
      return body;
    })) });
    clock.now += 59 * 60_000;
    const target = cairn(2710);
    const { reads } = await reader.readPrStatuses([target], new AbortController().signal);
    assert.match(calls[0]!.query, /statusCheckRollup/);
    assert.match(calls[0]!.query, /\bbaseRefName\b/u);
    assert.doesNotMatch(calls[0]!.query, /mergeCommit/);
    const { result } = reads.get(refKey(target))!;
    assert.equal(result.outcome === "read" ? result.snapshot.checks : result.outcome === "failed" ? result.failure : result.outcome, expected);
    if (result.outcome === "read") assert.deepEqual([result.snapshot.draft, result.snapshot.baseBranch], [draft, draft ? undefined : "main"]);
    clock.now += 60_000;
    assert.equal((await reader.readPrStatuses([target], new AbortController().signal)).sends.length, 1, "a learned window permits a fresh probe at reset");
  }
});

void test("one aliased call reads a merged, an open, a closed and a missing PR, with the delivered revision and GitHub's own times", async () => {
  const { read, calls } = setup();
  const result = await read([cairn(2708), cairn(2710), cairn(2660), cairn(99999999)]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, GITHUB_GRAPHQL_ENDPOINT);
  assert.deepEqual(result.sends, [{ owner: "trig-point", aliases: 4, cost: 1, remaining: 4000, limit: 5000, resetsAt: Date.parse("2026-12-08T01:00:00Z") }]);
  const repositoryRef = { connectionId: "github-work", externalId: "trig-point/cairn" };
  assert.deepEqual(outcomeOf(result, cairn(2708)), { terminal: true, result: { outcome: "read", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: "2026-12-07T23:35:06.000Z",
    snapshot: { repositoryRef, state: "merged", deliveredRevision: "cd4ec82337ab264c70102e0d6aab73f9ad0253c7", headOid: null } } });
  assert.deepEqual(outcomeOf(result, cairn(2710)), { terminal: false, result: { outcome: "read", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null, snapshot: { repositoryRef, state: "open" } } });
  assert.deepEqual(outcomeOf(result, cairn(2660)), { terminal: true, result: { outcome: "read", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: "2026-12-06T22:09:21.000Z", snapshot: { repositoryRef, state: "closed-unmerged" } } });
  assert.deepEqual(outcomeOf(result, cairn(99999999)), { terminal: false, result: { outcome: "absent", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null } });
});

void test("the PR title is stored with the merge fields, and a title that fails validation is left out without failing the read", async () => {
  const titles: readonly (readonly [unknown, string | undefined])[] = [["  Wire the merge phase  ", "Wire the merge phase"], ["two\nlines", undefined], ["", undefined], ["x".repeat(1001), undefined], [7, undefined]];
  for (const [title, stored] of titles) {
    const { read } = setup({ respond: (call) => Response.json(answer(call, (body) => { pull(body).title = title; return body; })) });
    const { result } = outcomeOf(await read([cairn(2708)]), cairn(2708));
    assert.ok(result.outcome === "read" && result.snapshot.state === "merged");
    assert.equal(result.snapshot.title, stored);
  }
});

void test("a merged PR stores its own last commit beside the squash commit, and null when GitHub gives none", async () => {
  // GitHub's answer for trig-point/cairn PR 934, squash-merged with its branch deleted.
  const squash = "de0f25f3e136a0b74b6b10481dfb9cfe018aa71e";
  const own = "cce8caf292dc0eab4f5690c24ccffbed26f7b71b";
  for (const [value, stored] of [[own, own], [null, null], [undefined, null], ["main", null]] as const) {
    const { read, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      Object.assign(pull(body), { mergedAt: "2026-12-25T19:20:04Z", mergeCommit: { oid: squash }, headRefOid: value });
      return body;
    })) });
    const { result } = outcomeOf(await read([cairn(2708)]), cairn(2708));
    assert.ok(result.outcome === "read" && result.snapshot.state === "merged");
    assert.deepEqual([result.snapshot.deliveredRevision, result.snapshot.headOid], [squash, stored]);
    assert.match(calls[0]!.query, /mergeCommit \{ oid \} headRefOid/u);
  }
});

void test("both reads store GitHub's opening time, and one that is missing or unusable is left out without failing the read", async () => {
  const createdAt = "2026-12-07T20:00:00Z";
  for (const [value, stored] of [["yesterday", undefined], [createdAt, "2026-12-07T20:00:00.000Z"], [7, undefined], [undefined, undefined]] as const) {
    const { read, reader, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => {
      Object.assign(pull(body), { createdAt: value, isDraft: false, headRefOid: "a".repeat(40), commits: { nodes: [] } });
      return body;
    })) });
    const target = cairn(2708);
    const merge = outcomeOf(await read([target]), target).result;
    assert.ok(merge.outcome === "read" && merge.snapshot.state === "merged");
    assert.deepEqual([merge.snapshot.openedAt, merge.sourceChangedAt], [stored, "2026-12-07T23:35:06.000Z"]);
    const status = (await reader.readPrStatuses([target], new AbortController().signal)).reads.get(refKey(target))!.result;
    assert.ok(status.outcome === "read" && status.snapshot.state === "merged");
    assert.deepEqual([status.snapshot.openedAt, status.snapshot.mergedAt], [stored, "2026-12-07T23:35:06.000Z"]);
    for (const { query } of calls) assert.match(query, /createdAt[^}]*mergedAt/u);
  }
});

void test("a read says whether a GitHub call carried the PR, so a refusal is told from a failed read", async () => {
  const { read } = setup({ access: (owner) => (owner === "contoso" ? { kind: "no-access", reason: "denied" } : ready) });
  const { reads } = await read([cairn(2708), ref("contoso/app#3")]);
  assert.deepEqual([...reads.values()].map(({ sent }) => sent), [true, false]);
});

const unreadable: readonly (readonly [string, (body: Reply) => Reply, string])[] = [
  ["merged without a delivered revision", (body) => { pull(body).mergeCommit = null; return body; }, "no-delivered-revision"],
  ["merged with an unusable merge time", (body) => { pull(body).mergedAt = "yesterday"; return body; }, "malformed-response"],
  ["merged flag against an open state", (body) => { pull(body).state = "OPEN"; return body; }, "malformed-response"],
  ["another repository's PR", (body) => { repo(body).nameWithOwner = "trig-point/other"; return body; }, "repository-mismatch"],
  ["a null PR with no error", (body) => { repo(body).pullRequest = null; return body; }, "malformed-response"],
  ["a missing PR in a repository with no PR read yet", (body) => { repo(body).pullRequest = null; body.errors = [{ ...captured.errors[1]!, path: ["pr0", "pullRequest"] }]; return body; }, "absence-unconfirmed"],
  ["a closed PR with an unusable close time", (body) => { Object.assign(pull(body), { state: "CLOSED", merged: false, mergedAt: null, mergeCommit: null, closedAt: "soon" }); return body; }, "malformed-response"],
  ["a null PR with a permission error", (body) => { repo(body).pullRequest = null; body.errors = [{ type: "FORBIDDEN", path: ["pr0", "pullRequest"], message: "Resource not accessible by personal access token" }]; return body; }, "forbidden"],
  ["a repository GitHub cannot show", (body) => { body.data.pr0 = null; body.errors = [{ type: "NOT_FOUND", path: ["pr0"], message: "Could not resolve to a Repository" }]; return body; }, "repository-unreadable"],
];
for (const [name, change, reason] of unreadable) {
  void test(`${name} is a failed read, never absent or not merged`, async () => {
    const { read } = setup({ respond: (call) => Response.json(answer(call, change)) });
    assert.deepEqual(outcomeOf(await read([cairn(2708)]), cairn(2708)), { terminal: false, result: { outcome: "failed", failure: reason, readAt: "2026-12-08T00:00:00.000Z" } });
  });
}

void test("a reply that is not usable fails every PR it was asked about", async () => {
  const replies: readonly (readonly [string, () => Response | Promise<Response>])[] = [
    ["http-500", () => new Response("down", { status: 500 })],
    ["http-503", () => new Response("down", { status: 503, headers: { "retry-after": "120" } })],
    ["no-access", () => new Response("{}", { status: 401, headers: { "retry-after": "120" } })],
    ["malformed-response", () => new Response("<html>", { status: 200 })],
    ["unreachable", () => Promise.reject(new TypeError("fetch failed"))],
  ];
  for (const [reason, respond] of replies) {
    const { read } = setup({ respond });
    const result = await read([cairn(2708), cairn(2710)]);
    assert.deepEqual([cairn(2708), cairn(2710)].map((target) => outcomeOf(result, target).result), Array(2).fill({ outcome: "failed", failure: reason, readAt: "2026-12-08T00:00:00.000Z" }));
  }
});

void test("one alias failing keeps its healthy siblings", async () => {
  const { read } = setup({ respond: (call) => Response.json(answer(call, (body) => { pull(body, "pr1").number = 9; return body; })) });
  const result = await read([cairn(2708), cairn(2710)]);
  assert.equal(outcomeOf(result, cairn(2708)).result.outcome, "read");
  assert.equal((outcomeOf(result, cairn(2710)).result as Fields).failure, "number-mismatch");
});

void test("a missing, denied or unchecked vault row makes zero GitHub calls for its owner, and the other owners still read", async () => {
  const rows = new Map<string, OwnerAccess>([["other-owner", { kind: "no-access", reason: "denied" }], ["contoso", { kind: "no-access", reason: "missing" }], ["unchecked-owner", { kind: "unchecked" }]]);
  const { read, calls } = setup({ access: (owner) => rows.get(owner) ?? ready });
  const result = await read([ref("other-owner/tool#1"), ref("contoso/app#3"), ref("unchecked-owner/app#4"), cairn(2708)]);
  assert.deepEqual([...result.reads.values()].map(({ result: item }) => item.outcome === "failed" ? item.failure : item.outcome), ["no-access", "no-access", "access-unchecked", "read"]);
  assert.deepEqual(calls.map((call) => call.variables.owner), ["trig-point"]);
});

void test("an unreadable vault fails with its own reason, and a rejected credential or a rate limit stops its owner's later calls in the same read", async () => {
  const unreadable = setup({ access: () => ({ kind: "unreadable" }) });
  assert.equal((outcomeOf(await unreadable.read([cairn(2708)]), cairn(2708)).result as Fields).failure, "access-unreadable");
  assert.equal(unreadable.calls.length, 0);
  let access: OwnerAccess = ready;
  let status = 401;
  const { read, calls } = setup({ access: () => access, caps: { aliasesPerCall: 1 },
    respond: (call) => status === 401 && call.variables.owner === "trig-point" ? new Response("{}", { status }) : Response.json(answer(call)) });
  const first = await read([cairn(2708), cairn(2710), ref("other-owner/tool#1")]);
  assert.deepEqual([cairn(2708), cairn(2710)].map((target) => (outcomeOf(first, target).result as Fields).failure), ["no-access", "no-access"]);
  assert.deepEqual(calls.map((call) => call.variables.owner), ["trig-point", "other-owner"]);
  await read([cairn(2708)]);
  assert.equal(calls.length, 2);
  status = 200;
  access = { ...ready, generation: "generation-2" };
  assert.equal(outcomeOf(await read([cairn(2708)]), cairn(2708)).result.outcome, "read");
  assert.equal(calls.length, 3);
  const limited = setup({ caps: { aliasesPerCall: 1 }, respond: (call, count) => {
    if (call.variables.owner === "other-owner") limited.clock.now += SECONDARY_LIMIT_MINIMUM_MS * 2;
    return count === 2 || count === 4 ? new Response("{}", { status: 429, headers: { "retry-after": "1" } }) : Response.json(answer(call));
  } });
  await limited.read([cairn(2708), cairn(2660), ref("other-owner/tool#1"), cairn(2710)]);
  assert.deepEqual(limited.calls.map((call) => call.variables.owner), ["trig-point", "trig-point", "other-owner"]);
  await limited.read([cairn(1000)]);
  await limited.read([cairn(2710), ref("other-owner/tool#1"), cairn(1001)]);
  assert.deepEqual(limited.calls.slice(3).map((call) => call.variables.owner), ["trig-point", "other-owner"]);
  await limited.read([cairn(2710)]);
  assert.equal(limited.calls.length, 6);
});

void test("a PR ref that is not owner/repo#number, or whose number GraphQL cannot carry, is never sent", async () => {
  const { read, calls } = setup();
  const refs = [ref("not-a-pr"), ref("trig-point/cairn#9999999999")];
  const result = await read(refs);
  assert.deepEqual(refs.map((target) => (outcomeOf(result, target).result as Fields).failure), ["ref-unreadable", "ref-unreadable"]);
  assert.equal(calls.length, 0);
});

void test("calls hold fifty aliases, and higher-priority PRs go first across owners", async () => {
  const { read, calls } = setup();
  await read(Array.from({ length: 120 }, (_, index) => ref(`trig-point/cairn#${1000 + index}`)));
  assert.deepEqual(calls.map((call) => Object.keys(call.variables).filter((key) => key.startsWith("number")).length), [50, 50, 20]);
  const ordered = setup({ caps: { aliasesPerCall: 2 } });
  await ordered.read([ref("trig-point/cairn#1"), ref("trig-point/cairn#2"), ref("other-owner/tool#1"), ref("trig-point/cairn#3")]);
  assert.deepEqual(ordered.calls.map((call) => call.variables.owner), ["trig-point", "other-owner", "trig-point"]);
});

void test("a read sends only as many calls as its request timeout fits into the poll interval, and the rest comes back failed with the cap's reason", async () => {
  const { read, calls } = setup({ sendsPerRead: 3, caps: { aliasesPerCall: 2 } });
  const result = await read(Array.from({ length: 8 }, (_, index) => ref(`trig-point/cairn#${1000 + index}`)));
  assert.equal(calls.length, 3);
  assert.deepEqual([...result.reads.values()].slice(6).map(({ result: item }) => item.outcome === "failed" ? item.failure : item.outcome), ["request-budget", "request-budget"]);
});

void test("the points share of each reply's own limit bounds the sends by measured cost, and spend counts in the window its reply names", async () => {
  const { read, calls, clock } = setup({ respond: (call) => Response.json(answer(call, (body) => body, { cost: 200 })), caps: { aliasesPerCall: 1 } });
  const refs = [1000, 1001, 1002].map((number) => ref(`trig-point/cairn#${number}`));
  const first = await read(refs);
  assert.equal(calls.length, 2);
  assert.equal((outcomeOf(first, refs[2]!).result as Fields).failure, "points-budget");
  clock.now += 60 * 60_000 + 1;
  await read([refs[2]!]);
  assert.equal(calls.length, 3);
  const small = setup({ respond: (call) => Response.json(answer(call, (body) => body, { cost: 60, limit: 1000, remaining: 900 })), caps: { aliasesPerCall: 1 } });
  assert.equal((outcomeOf(await small.read(refs.slice(0, 2)), refs[1]!).result as Fields).failure, "points-budget");
  const rolled = setup({ caps: { aliasesPerCall: 1 },
    respond: (call, count) => Response.json(answer(call, (body) => body, { cost: 200, resetAt: count === 1 ? "2026-12-08T01:00:00Z" : "2026-12-08T02:00:00Z" })) });
  await rolled.read([refs[0]!]);
  rolled.clock.now = Date.parse("2026-12-08T00:59:59Z");
  await rolled.read(refs);
  assert.equal(rolled.calls.length, 3);
});

void test("the board calls a pull request passed when its red check was repaired", async () => {
  const head = "71a94eba48f82eff2d42b6eedfc32a96da139b9b";
  const replaced = JSON.parse(readFileSync(new URL("./fixtures/github-checks-replaced-captured.json", import.meta.url), "utf8")) as Fields;
  const { reader } = setup({ respond: (call) => Response.json(answer(call, (body) => {
    Object.assign(pull(body), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: replaced }] } });
    return body;
  })) });
  const target = cairn(2710);
  const { result } = (await reader.readPrStatuses([target], new AbortController().signal)).reads.get(refKey(target))!;
  assert.equal(result.outcome === "read" ? result.snapshot.checks : result.outcome, "passed");
});

void test("check activity distinguishes mixed results, excluded checks, and incomplete reads", () => {
  const failed = { __typename: "CheckRun", name: "route", status: "COMPLETED", conclusion: "FAILURE" };
  const running = { __typename: "CheckRun", name: "windows", status: "IN_PROGRESS" };
  const excluded = [{ ...running, name: "Harborwall readiness" },
    { ...running, name: "Mergify Merge Queue", checkSuite: { app: { databaseId: 10562 } } }];
  const read = (nodes: Fields[], totalCount = nodes.length, runCounts?: Fields[]) => {
    const contexts = { totalCount, nodes, checkRunCountsByState: runCounts, statusContextCountsByState: [] };
    const { state, activity, wakeResult } = headChecksOf({ state: "FAILURE", contexts });
    return [state, activity, wakeResult];
  };
  assert.deepEqual(read([failed, running, ...excluded]), ["failed", "running", "failed"]);
  assert.deepEqual(read([failed, ...excluded]), ["failed", "idle", "failed"]);
  const excludedFailure = { ...excluded[1], status: "COMPLETED", conclusion: "FAILURE" };
  assert.deepEqual(read([excludedFailure]), ["failed", "idle", "none"]);
  assert.deepEqual(read([failed], 2), ["unknown", "unknown", "unknown"]);
  assert.deepEqual(read(Array.from({ length: 100 }, () => failed), 101, [{ state: "FAILURE", count: 101 }]), ["unknown", "idle", "unknown"]);
});

// Test contract corrected because: CAI-7633 decides a refused failure from the workflow runs, not the combined state.
void test("a refusal of single checks has the board read that pull request's workflow runs and the others their own checks", async () => {
  const head = "71a94eba48f82eff2d42b6eedfc32a96da139b9b";
  const replaced = JSON.parse(readFileSync(new URL("./fixtures/github-checks-replaced-captured.json", import.meta.url), "utf8")) as Fields;
  const runs = readFileSync(new URL("./fixtures/github-workflow-runs-replaced-captured.json", import.meta.url), "utf8");
  const { reader } = setup({ respond: (call) => call.query === undefined ? new Response(runs) : Response.json(answer(call, (body) => {
    Object.assign(pull(body), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: {
      oid: head, statusCheckRollup: { state: "FAILURE", contexts: { totalCount: 1, nodes: [null] } },
    } }] } });
    Object.assign(pull(body, "pr1"), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: replaced }] } });
    body.errors = [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token",
      path: ["pr0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0] }];
    return body;
  })) });
  const targets = [cairn(2710), cairn(2708)];
  const { reads } = await reader.readPrStatuses(targets, new AbortController().signal);
  assert.deepEqual(targets.map((target) => {
    const { result } = reads.get(refKey(target))!;
    return result.outcome === "read" ? result.snapshot.checks : result.outcome;
  }), ["passed", "passed"]);
});

void test("a commit's workflow runs are refreshed on a status poll and a refusal is named", async () => {
  const head = "71a94eba48f82eff2d42b6eedfc32a96da139b9b";
  const runs = readFileSync(new URL("./fixtures/github-workflow-runs-replaced-captured.json", import.meta.url), "utf8");
  let passed = 25;
  let status = 200;
  const { reader, calls } = setup({ respond: (call) => call.query === undefined ? new Response(runs, { status }) : Response.json(answer(call, (body) => {
    Object.assign(pull(body), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
      state: "FAILURE", contexts: { totalCount: passed + 3, nodes: Array.from({ length: passed + 3 }, () => null), checkRunCountsByState: [{ state: "SUCCESS", count: passed }, { state: "FAILURE", count: 3 }], statusContextCountsByState: [] },
    } } }] } });
    body.errors = [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token",
      path: ["pr0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0] }];
    return body;
  })) });
  const target = cairn(2710);
  const read = async () => {
    const { result } = (await reader.readPrStatuses([target], new AbortController().signal)).reads.get(refKey(target))!;
    const snapshot = result.outcome === "read" ? result.snapshot : assert.fail(result.outcome);
    return [snapshot.checks, snapshot.checksActivity, snapshot.checksUnread, calls.filter((call) => call.query === undefined).length];
  };
  const first = await read();
  status = 503;
  assert.deepEqual([first, await read()], [["passed", "idle", undefined, 1], ["passed", "unknown", "workflow runs http-503", 2]]);
  passed = 26;
  assert.deepEqual(await read(), ["failed", "unknown", "workflow runs http-503", 3]);
  status = 200;
  assert.deepEqual(await read(), ["passed", "idle", undefined, 4]);
});

void test("an answer with a run still going is read again while the counts show nothing running", async () => {
  const head = "71a94eba48f82eff2d42b6eedfc32a96da139b9b";
  const runs = JSON.parse(readFileSync(new URL("./fixtures/github-workflow-runs-replaced-captured.json", import.meta.url), "utf8")) as { workflow_runs: Fields[] };
  const going = structuredClone(runs);
  Object.assign(going.workflow_runs[0]!, { status: "queued", conclusion: null });
  let sent = 0;
  const { reader } = setup({ respond: (call) => call.query === undefined ? Response.json(sent++ === 1 ? going : runs) : Response.json(answer(call, (body) => {
    Object.assign(pull(body), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
      state: "SUCCESS", contexts: { totalCount: 28, nodes: Array.from({ length: 28 }, () => null), checkRunCountsByState: [{ state: "SUCCESS", count: 28 }], statusContextCountsByState: [] },
    } } }] } });
    body.errors = [{ type: "FORBIDDEN", message: "Resource not accessible by personal access token",
      path: ["pr0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts", "nodes", 0] }];
    return body;
  })) });
  const target = cairn(2710);
  const read = async () => {
    const { result } = (await reader.readPrStatuses([target], new AbortController().signal)).reads.get(refKey(target))!;
    return [result.outcome === "read" ? [result.snapshot.checks, result.snapshot.checksActivity, result.snapshot.wakeResult] : result.outcome, sent];
  };
  assert.deepEqual([await read(), await read(), await read()], [[["passed", "idle", "unknown"], 1], [["passed", "running", "unknown"], 2], [["passed", "idle", "unknown"], 3]]);
});

const fixtureRuns = readFileSync(new URL("./fixtures/github-workflow-runs-replaced-captured.json", import.meta.url), "utf8");
/** A reader whose every pull request is refused its checks and counts a failure; `runs` answers each run read. */
function refusedSetup(runs: (sent: number, call: Call) => Response | Promise<Response>, reverseErrorsAfterFirst = false) {
  const sent = { runs: 0 };
  const built = setup({ respond: (call) => call.query === undefined ? runs(++sent.runs, call) : Response.json(answer(call, (body) => {
    body.errors = [];
    for (const [index, alias] of Object.keys(body.data).filter((key) => key.startsWith("pr")).entries()) {
      body.data[alias] = structuredClone(CAPTURED_ENTRIES[2710]!.entry);
      pull(body, alias).number = call.variables[`number${index}`] as number;
      const head = String(call.variables[`number${index}`]).padStart(40, "0");
      Object.assign(pull(body, alias), { isDraft: false, headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: {
        state: "FAILURE", contexts: { totalCount: 28, nodes: [null], checkRunCountsByState: [{ state: "SUCCESS", count: 25 }, { state: "FAILURE", count: 3 }], statusContextCountsByState: [] },
      } } }] } });
      body.errors.push({ type: "FORBIDDEN", message: "Resource not accessible by personal access token",
        path: [alias, "pullRequest", "commits", "nodes", 0 as unknown as string, "commit", "statusCheckRollup", "contexts", "nodes", 0 as unknown as string] });
    }
    if (reverseErrorsAfterFirst && sent.runs > 0) body.errors.reverse();
    return body;
  })) });
  const read = async (...numbers: number[]) => {
    const targets = numbers.map(cairn);
    const { reads } = await built.reader.readPrStatuses(targets, new AbortController().signal);
    return targets.map((target) => {
      const { result } = reads.get(refKey(target))!;
      return result.outcome === "read" ? [result.snapshot.checks, result.snapshot.checksUnread] : [result.outcome];
    });
  };
  return { ...built, sent, read };
}

void test("the run reads of one status read share one time limit, and what misses it is not read", async () => {
  const heads: number[] = [];
  const slow = refusedSetup((_sent, call) => {
    heads.push(Number(new URL(call.url).searchParams.get("head_sha")));
    slow.clock.now += REQUEST_TIMEOUT_MS / 2;
    return new Response(fixtureRuns);
  }, true);
  const got = await slow.read(1, 2, 3, 4, 5);
  const [read, missed] = [["passed", undefined], ["failed", "workflow runs time-limit"]];
  assert.deepEqual([slow.sent.runs, got], [2, [read, read, missed, missed, missed]]);
  await slow.read(1, 2, 5, 4, 3);
  await slow.read(1, 2, 3, 4, 5);
  const polls = slow.calls.filter(call => call.query !== undefined).map(call => call.variables.number0);
  assert.deepEqual({ polls, heads }, { polls: [1, 3, 5], heads: [1, 2, 3, 4, 5, 2] });
});

void test("a refused run read is tried again on the next poll", async () => {
  const refused = refusedSetup(() => new Response("{}", { status: 404 }));
  const unread = [["failed", "workflow runs http-404"]];
  assert.deepEqual([await refused.read(2710), await refused.read(2710), refused.sent.runs], [unread, unread, 2]);
});

void test("a 403 without retry-after pauses the owner's run reads for the secondary limit minimum", async () => {
  const limited = refusedSetup((sent) => sent === 1 ? new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "4000" } }) : new Response(fixtureRuns));
  await limited.read(2710);
  limited.clock.now += SECONDARY_LIMIT_MINIMUM_MS - 1;
  // Test contract corrected because: the reads a bare 403 holds back name it, so that a missing right is not shown as a rate limit.
  assert.deepEqual([await limited.read(2708), limited.sent.runs], [[["failed", "workflow runs http-403"]], 1]);
  limited.clock.now += 1;
  assert.deepEqual([await limited.read(2708), limited.sent.runs], [[["passed", undefined]], 2]);
});

/** A request that only the reader's own limit ends. */
function hangingRun({ signal }: Call, sent: () => void): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason as Error), { once: true });
    sent();
  });
}

void test("a run read that hangs is cut off by the limit as not read, and is not kept", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const asked = Promise.withResolvers<void>();
  const hung = refusedSetup((sent, call) => sent === 1 ? hangingRun(call, asked.resolve) : new Response(fixtureRuns));
  const first = hung.read(2710);
  await asked.promise;
  context.mock.timers.tick(REQUEST_TIMEOUT_MS);
  assert.deepEqual([await first, await hung.read(2710), hung.sent.runs], [[["failed", "workflow runs time-limit"]], [["passed", undefined]], 2]);
});

void test("the run read cut off in one status read is asked first in the next", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const asked = Promise.withResolvers<void>();
  const heads: number[] = [];
  const cut = refusedSetup((sent, call) => {
    heads.push(Number(new URL(call.url).searchParams.get("head_sha")));
    if (sent === 2) return hangingRun(call, asked.resolve);
    cut.clock.now += REQUEST_TIMEOUT_MS / 2;
    return new Response(fixtureRuns);
  });
  const first = cut.read(1, 2, 3);
  await asked.promise;
  context.mock.timers.tick(REQUEST_TIMEOUT_MS / 2);
  await first;
  // By now the first commit's answer has run out, so only the order puts the second one ahead of it.
  cut.clock.now += WORKFLOW_RUNS_KEPT_MS;
  await cut.read(1, 2, 3);
  assert.deepEqual(heads.slice(0, 4), [1, 2, 2, 3]);
});

void test("status reads stop at their sub-cap while merge reads can still use the owner share", async () => {
  const { reader, read, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => {
    const head = "a".repeat(40);
    Object.assign(pull(body), { isDraft: false, headRefOid: head, commits: {
      nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS" } } }],
    } });
    return body;
  }, { cost: 51 })) });
  const target = cairn(2710);
  const results = await reader.readPrStatuses([target], new AbortController().signal);
  assert.equal(results.reads.get(refKey(target))?.result.outcome, "read");
  const refused = await reader.readPrStatuses([target], new AbortController().signal);
  assert.equal(refused.sends.length, 0, "status must stay under its 100-point sub-cap");
  assert.equal(outcomeOf(await read([target]), target).result.outcome, "read");
  assert.equal(calls.length, 2);
});

void test("merge reads alone stop before the lookups' part, so a lookup still sends", async () => {
  // Ten percent of 100 points is 10, and one of them is the lookups'.
  const { reader, read, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => body, { limit: 100, remaining: 90 })) });
  for (let count = 0; count < 11; count++) await read([cairn(2710)]);
  assert.equal(calls.length, 9);
  const call = { query: "query Single { rateLimit { cost } }", variables: {} };
  assert.equal(failureIn(await reader.sendCall("trig-point", call, new AbortController().signal, "lookup")), null);
});

void test("readiness reads use their own 5 percent share with background capped at 4 percent without taking from board or lookup shares", async () => {
  // Of 5,000 hourly points: readiness gets 250 (200 background, 50 asked), board gets 450, lookup gets 50.
  const { reader, read } = setup({
    respond: (call) => Response.json(answer(call, (body) => body, { cost: 50, limit: 5000, remaining: 4000 })),
    caps: { aliasesPerCall: 1 },
  });
  const signal = new AbortController().signal;
  const call = { query: "query Single { rateLimit { cost } }", variables: {} };
  const background = () => reader.sendCall("trig-point", call, signal, "readiness-background");
  for (let count = 0; count < 4; count++) assert.equal(failureIn(await background()), null);
  assert.equal(failureIn(await background()), "points-budget");
  assert.equal(failureIn(await reader.freshSource("trig-point", signal).query(call)), null);
  assert.equal(failureIn(await reader.verifyPullHead("trig-point", call, signal)), "points-budget");
  // Board and lookup shares stay untouched after all 250 readiness points are spent.
  for (let count = 0; count < 9; count++) assert.equal(outcomeOf(await read([cairn(2710)]), cairn(2710)).result.outcome, "read");
  assert.equal(outcomeOf(await read([cairn(2710)]), cairn(2710)).result.outcome, "failed");
  assert.equal(failureIn(await reader.sendCall("trig-point", call, signal, "lookup")), null);
  assert.equal(failureIn(await reader.sendCall("trig-point", call, signal, "lookup")), "points-budget");

  // Expected cost comes only from calls of the same kind: expensive board then cheap list, and expensive list then cheap lookup.
  const expensiveBoard = setup({
    respond: (sent, count) => Response.json(answer(sent, (body) => body, { cost: count === 1 ? 250 : 1, limit: 5000, remaining: 4000 })),
    caps: { aliasesPerCall: 1 },
  });
  assert.equal(outcomeOf(await expensiveBoard.read([cairn(2710)]), cairn(2710)).result.outcome, "read");
  assert.equal(failureIn(await expensiveBoard.reader.sendCall("trig-point", call, signal, "readiness-background")), null);

  const expensiveList = setup({
    respond: (sent, count) => Response.json(answer(sent, (body) => body, { cost: count === 1 ? 100 : 1, limit: 5000, remaining: 4000 })),
    caps: { aliasesPerCall: 1 },
  });
  assert.equal(failureIn(await expensiveList.reader.sendCall("trig-point", call, signal, "readiness-background")), null);
  assert.equal(failureIn(await expensiveList.reader.sendCall("trig-point", call, signal, "lookup")), null);
});

void test("with the map share spent a map read is refused and a merge read still runs", async () => {
  const { reader, read, calls } = setup({ respond: (call) => Response.json(answer(call, (body) => body, { cost: 51 })) });
  const signal = new AbortController().signal;
  const call = { query: "query Single { rateLimit { cost } }", variables: {} };
  assert.equal(failureIn(await reader.sendCall("trig-point", call, signal, "map")), null);
  assert.equal(failureIn(await reader.sendCall("trig-point", call, signal, "map")), "points-budget");
  assert.equal(outcomeOf(await read([cairn(2710)]), cairn(2710)).result.outcome, "read");
  assert.equal(calls.length, 2);
});

void test("a followed refresh interval sets how many calls one read sends", async () => {
  const { reader, read, calls } = setup({ caps: { aliasesPerCall: 1 } });
  reader.followRefreshInterval(() => REQUEST_TIMEOUT_MS);
  await read([cairn(2708), cairn(2710)]);
  assert.equal(calls.length, 1);
});

const limits: readonly (readonly [string, () => Response, number])[] = [
  ["a 429 with Retry-After", () => new Response("{}", { status: 429, headers: { "retry-after": "120" } }), 120_000],
  ["a rate-limit error inside a 200 reply", () => Response.json({ data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }), SECONDARY_LIMIT_MINIMUM_MS],
  ["points left under the reserve", () => Response.json(answer({ url: "", authorization: null, query: "", variables: { number0: 2708 } }, (body) => body, { remaining: 900, resetAt: "2026-12-08T00:10:00Z" })), 10 * 60_000],
  ["a secondary-limit 403 named only in its message, beside an earlier primary reset", () => Response.json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." },
    { status: 403, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(START / 1000 + 6) } }), SECONDARY_LIMIT_MINIMUM_MS],
  ["an exhausted primary limit whose reset time has already passed", () => Response.json(answer({ url: "", authorization: null, query: "", variables: { number0: 2708 } }),
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(START / 1000 - 60) } }), RATE_LIMIT_FALLBACK_MS],
  ["an exhausted primary limit on HTTP 200 whose body cannot be read", () => new Response("<html>", { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(START / 1000 + 600) } }), 600_000],
  ["a Retry-After on HTTP 200 whose body is interrupted", () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error("connection reset")) }), { headers: { "retry-after": "120" } }), 120_000],
];
for (const [name, respond, cooldownMs] of limits) {
  void test(`${name} starts a cooldown before the next send`, async () => {
    const { read, calls, clock } = setup({ respond, caps: { aliasesPerCall: 1 } });
    await read([cairn(2708), cairn(2710)]);
    assert.equal(calls.length, 1);
    clock.now += cooldownMs - 1;
    assert.equal((outcomeOf(await read([cairn(2708)]), cairn(2708)).result as Fields).failure, "rate-limited");
    assert.equal(calls.length, 1);
    clock.now += 2;
    await read([cairn(2708)]);
    assert.equal(calls.length, 2);
  });
}

void test("reads queue behind each other, so one GitHub call is in flight at a time", async () => {
  const release = Promise.withResolvers<void>();
  const { reader, calls, concurrent } = setup({ respond: async (call, count) => { if (count === 1) await release.promise; return Response.json(answer(call)); } });
  const signal = new AbortController().signal;
  const first = reader.readMerges([cairn(2708)], signal);
  const second = reader.readMerges([cairn(2710)], signal);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(calls.length, 2);
  assert.equal(concurrent(), 1);
});

void test("CAI-5821: a merge read and a keel read queued behind another settle as aborted once their item is aborted, before the read ahead ends", async () => {
  const release = Promise.withResolvers<void>();
  const { reader } = setup({ respond: async (call) => { await release.promise; return Response.json(answer(call)); } });
  let aheadEnded = false;
  const ahead = reader.readMerges([cairn(2708)], new AbortController().signal).finally(() => { aheadEnded = true; });
  const removal = new AbortController();
  const queued = reader.readMerges([cairn(2710)], removal.signal);
  const keel = reader.readKeelAndWorkflow(KEEL_SOURCE, removal.signal);
  removal.abort();
  const settled = [(await queued).reads.get(refKey(cairn(2710)))?.result, await keel];
  assert.deepEqual([settled, aheadEnded], [[failedKeel("aborted"), { result: failedKeel("aborted"), record: false }], false]);
  release.resolve();
  await ahead;
});

void test("a reply without the token's limit allows a single probe call per owner in a read", async () => {
  const refs = [1000, 1001].map((number) => ref(`trig-point/cairn#${number}`));
  const unknown = setup({ respond: (call) => Response.json(answer(call, (body) => { delete body.data.rateLimit; return body; })), caps: { aliasesPerCall: 1 } });
  await unknown.read(refs);
  assert.equal(unknown.calls.length, 1);
});

void test("a status probe may retry after a 503 or a reply with an expired reset", async () => {
  const calls: number[] = [];
  for (const reject of [true, false]) {
    const mock = setup({ respond: (call, count) => count === 1 && reject ? new Response(null, { status: 503 })
      : Response.json(answer(call, undefined, { resetAt: new Date(START - 1).toISOString() })) });
    const read = () => mock.reader.readPrStatuses([cairn(2710)], new AbortController().signal);
    await read();
    mock.clock.now += 4 * 60_000;
    await read();
    calls.push(mock.calls.length);
  }
  assert.deepEqual(calls, [2, 2], "503 and expired-window probes both retry");
});

void test("a known-window read queued behind another sends nothing once its owner's window has reset", async () => {
  const release = Promise.withResolvers<void>();
  const { reader, calls, clock, read } = setup({ respond: async (call, count) => { if (count === 2) await release.promise; return Response.json(answer(call)); } });
  await read([cairn(2708)]);
  const signal = new AbortController().signal;
  const holding = reader.readMerges([cairn(2710)], signal);
  const targeted = reader.readMerges([cairn(2660)], signal, true);
  await new Promise((resolve) => setImmediate(resolve));
  clock.now = Date.parse("2026-12-08T01:00:01Z");
  release.resolve();
  const { reads } = await targeted;
  await holding;
  const refused = reads.get(refKey(cairn(2660)));
  assert.deepEqual([calls.length, refused?.sent, refused?.result.outcome === "failed" ? refused.result.failure : null], [2, false, "points-window-unknown"]);
});

const readKeelFile = async (reader: GitHubMergeReader) => {
  const { result, record } = await reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
  return { result, record };
};
const failedKeel = (failure: string) => ({ outcome: "failed", failure, readAt: "2026-12-08T00:00:00.000Z" });

void test("a workflow and plan read independently in the same GitHub request", async () => {
  const workflow = { version: 1, postMerge: { statuses: ["Awaiting deploy"], onMerge: "Awaiting deploy", onDeploy: "Done", onVerify: "Done" } };
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob(JSON.stringify(workflow)) });
  const { reader, calls } = setup({ respond: () => Response.json(response) });
  const read = await reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.query, /HEAD:\.cairn\/workflow\.json/u);
  assert.equal(read.result.outcome, "read");
  assert.deepEqual(read.workflow, { outcome: "read", snapshot: workflow, readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null });
  for (const field of ["object", "workflow"]) {
    const partial = { data: { ...response.data, repository: { ...response.data.repository, [field]: null } }, errors: [{ type: "SERVICE_UNAVAILABLE", path: ["repository", field], message: "failed" }] };
    const result = await setup({ respond: () => Response.json(partial) }).reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
    assert.deepEqual([result.result.outcome, result.workflow?.outcome], field === "object" ? ["failed", "read"] : ["read", "failed"], field);
  }
});

void test("a missing or invalid workflow does not change the plan result", async () => {
  for (const [file, outcome, failure] of [[null, "absent", null], [blob("{"), "failed", "workflow-not-json"], [blob('{"version":2}'), "failed", "workflow-invalid"]] as const) {
    const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
    Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: file });
    const { reader } = setup({ respond: () => Response.json(response) });
    const read = await reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
    assert.equal(read.result.outcome, "read");
    assert.equal(read.workflow?.outcome, outcome);
    assert.equal(read.workflow?.outcome === "failed" ? read.workflow.failure : null, failure);
  }
});

void test("a failed plan read does not discard a valid workflow", async () => {
  const response = keelReply(null) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, { defaultRevision: { oid: "a".repeat(40) }, workflow: blob('{"version":1}') });
  const { reader } = setup({ respond: () => Response.json(response) });
  const read = await reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
  assert.equal(read.result.outcome === "failed" ? read.result.failure : null, "keel-not-found");
  assert.deepEqual(read.workflow, { outcome: "read", snapshot: { version: 1 }, readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null });
});

void test("a broken firstReview section leaves postMerge readable in workflow reads", async () => {
  const postMerge = { statuses: ["Waiting"], onMerge: "Done" };
  const response = keelReply(blob()) as { data: { repository: Record<string, unknown> } };
  Object.assign(response.data.repository, {
    defaultRevision: { oid: "a".repeat(40) },
    workflow: blob(JSON.stringify({ version: 1, postMerge, firstReview: [{ match: "segment", pattern: "src/", requirement: { kind: "any" } }] })),
  });
  const { reader } = setup({ respond: () => Response.json(response) });
  const read = await reader.readKeelAndWorkflow(KEEL_SOURCE, new AbortController().signal);
  assert.deepEqual(read.workflow, { outcome: "read", snapshot: { version: 1, postMerge }, readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null });
});

void test("CAI-5426: a keel read is one GraphQL blob read of tasks.md at the default branch and keeps the file's facts only", async () => {
  const { reader, calls } = setup({ respond: () => Response.json(keelReply(blob())) });
  const { result, record } = await readKeelFile(reader);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]!.url, calls[0]!.authorization, calls[0]!.variables], [GITHUB_GRAPHQL_ENDPOINT, `Bearer ${TOKEN}`, { owner: "trig-point", name: "cairn", expression: KEEL_EXPRESSION, revision: "HEAD" }]);
  assert.match(calls[0]!.query, /\.\.\. on Blob \{ text isTruncated \}/u);
  assert.match(calls[0]!.query, /revision: object\(expression: \$revision\) \{ oid \}/u);
  assert.deepEqual([record, result], [true, { outcome: "read", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: null, snapshot: KEEL_SNAPSHOT }]);
});

void test("CAI-6964: a plan's next list is stored with it, and a snapshot stored without one still reads", async () => {
  const text = tasksFile(KEEL_ROWS).replace('"version": 1,', '"version": 1, "next": ["1.3", "1.2"],');
  const { reader } = setup({ respond: () => Response.json(keelReply(blob(text))) });
  const { result } = await readKeelFile(reader);
  assert.deepEqual(result.outcome === "read" ? result.snapshot : result, { ...KEEL_SNAPSHOT, next: ["1.3", "1.2"] });
  assert.deepEqual(sourceSnapshotSchemas.keel.parse(KEEL_SNAPSHOT), KEEL_SNAPSHOT);
});

void test("CAI-5729: a keel source pinned to a branch or commit reads that ref, and one with no ref reads HEAD", async () => {
  const asked = async (source: typeof KEEL_SOURCE) => {
    const { reader, calls } = setup({ respond: () => Response.json(keelReply(blob())) });
    await reader.readKeelAndWorkflow(source, new AbortController().signal);
    return calls[0]!.variables.expression;
  };
  const path = `openspec/changes/${KEEL_SOURCE.changeId}/tasks.md`;
  assert.deepEqual([await asked(KEEL_SOURCE), await asked({ ...KEEL_SOURCE, ref: "agent/CAI-5424-keel-parser" }), await asked({ ...KEEL_SOURCE, ref: "0f3a9c1d5e7b" })],
    [`HEAD:${path}`, `agent/CAI-5424-keel-parser:${path}`, `0f3a9c1d5e7b:${path}`]);
});

const unusableKeel: readonly (readonly [string, unknown, string])[] = [
  ["no such file", keelReply(null), "keel-not-found"],
  ["a directory in its place", keelReply({}), "keel-not-found"],
  ["a ref that does not exist", keelReply(null, "trig-point/cairn", null), "keel-ref-not-found"],
  // GitHub sends no error for a missing file or ref: the object, or the revision, is null.
  ["no file in a reply with an error", { ...keelReply(null), errors: [{ type: "SERVICE_UNAVAILABLE", path: ["repository", "object"], message: "Something went wrong" }] }, "read-error"],
  ["a truncated blob", keelReply(blob("# Tasks", true)), "keel-truncated"],
  ["a blob with no text", keelReply(blob(null)), "keel-truncated"],
  ["a file with no keel block", keelReply(blob("# Tasks\n")), "keel-unavailable"],
  ["a keel the reader rejects", keelReply(blob(tasksFile([{ task: "1.1", ticket: null, dependsOn: ["9.9"] }]))), "keel-rejected:unknown-dependency"],
  ["a keel naming one ticket in two tasks", keelReply(blob(tasksFile([{ task: "1.1", ticket: "CAI-1" }, { task: "1.2", ticket: "CAI-1" }]))), "keel-rejected:duplicate-ticket"],
  ["a task number longer than the page carries", keelReply(blob(tasksFile([{ task: Array.from({ length: 20 }, (_, index) => index + 1).join("."), ticket: null }]))), "keel-out-of-limits"],
  ["another repository's file", keelReply(blob(), "trig-point/other"), "repository-mismatch"],
  ["a repository GitHub cannot show", { data: { rateLimit: {}, repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository" }] }, "repository-unreadable"],
  ["a repository the token may not read", { data: { rateLimit: {}, repository: null }, errors: [{ type: "FORBIDDEN", path: ["repository"], message: "Resource not accessible by personal access token" }] }, "forbidden"],
];
for (const [name, reply, reason] of unusableKeel) {
  void test(`CAI-5426: ${name} is a failed keel read, never a keel with fewer tasks`, async () => {
    const { reader } = setup({ respond: () => Response.json(reply) });
    assert.deepEqual(await readKeelFile(reader), { result: failedKeel(reason), record: true });
  });
}

void test("CAI-5426: a keel 401, 403 or 404 fails that read only, and only a 401 stops the owner's merge reads", async () => {
  const notFound = { data: { rateLimit: {}, repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository" }] };
  const refusals: readonly (readonly [string, () => Response, string, boolean])[] = [
    ["403", () => new Response("no", { status: 403 }), "http-403", true],
    ["404", () => new Response("gone", { status: 404 }), "http-404", true],
    ["NOT_FOUND in a 200", () => Response.json(notFound), "repository-unreadable", true],
    ["401", () => new Response("bad credentials", { status: 401 }), "no-access", false],
  ];
  for (const [name, refuse, failure, mergesRun] of refusals) {
    const { reader, read, calls } = setup({ respond: (call, count) => (count === 1 ? refuse() : Response.json(answer(call))) });
    assert.deepEqual(await readKeelFile(reader), { result: failedKeel(failure), record: true }, name);
    const merges = await read([cairn(2708)]);
    assert.equal(calls.length, mergesRun ? 2 : 1, name);
    assert.equal(outcomeOf(merges, cairn(2708)).result.outcome, mergesRun ? "read" : "failed", name);
  }
});

void test("CAI-5426: a keel read waits out the owner's cooldown with no send, and a refused or unchecked owner is told from a failed file", async () => {
  const limited = setup({ respond: () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }) });
  assert.deepEqual(await readKeelFile(limited.reader), { result: failedKeel("rate-limited-sent"), record: true });
  assert.deepEqual(await readKeelFile(limited.reader), { result: failedKeel("rate-limited"), record: false });
  assert.equal(limited.calls.length, 1);
  for (const [access, failure, record] of [[{ kind: "no-access", reason: "denied" }, "no-access", true], [{ kind: "unchecked" }, "access-unchecked", false]] as const) {
    const { reader, calls } = setup({ access: () => access });
    assert.deepEqual(await readKeelFile(reader), { result: failedKeel(failure), record });
    assert.equal(calls.length, 0);
  }
});

const NOT_VISIBLE: Reply = { data: { pr0: null }, errors: [{ type: "NOT_FOUND", path: ["pr0"], message: "Could not resolve to a Repository" }] };
const MOVED_REF = ref("old-owner/cairn#2708");
const MOVED_OWNERS = ["old-owner", "trig-point"];
const tokenOf = (owner: string): string => `token-${owner}`;
/** Whose token a call carried: a retry still queries the URL owner's name, so `variables.owner` cannot say. */
const askedAs = (call: Call): string => call.authorization!.slice("Bearer token-".length);
const ownerTokens = (generation = () => "generation-1") => (owner: string): OwnerAccess => ({ kind: "ready", token: tokenOf(owner), generation: generation() });
/** `old-owner` is the URL owner whose token cannot see the repository; GraphQL follows its transfer to `trig-point` for a token that sees it. */
const movedRespond = (visibleTo: readonly string[], change: (body: Reply) => Reply = (body) => body) => (call: Call): Response =>
  Response.json(visibleTo.includes(askedAs(call)) ? answer(call, change) : { ...NOT_VISIBLE, data: { ...NOT_VISIBLE.data, rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-08T01:00:00Z" } } });
const failureOf = (reads: Awaited<ReturnType<ReturnType<typeof setup>["read"]>>, target: ExternalRef) => (outcomeOf(reads, target).result as Fields).failure;

void test("CAI-6013: a PR whose repository moved to another owner is read under the owner whose token sees it, with the canonical repository", async () => {
  const head = "c".repeat(40);
  const { read, calls } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"], (body) => { Object.assign(pull(body), { headRefOid: head }); return body; }), access: ownerTokens() });
  const reads = await read([MOVED_REF]);
  assert.deepEqual(calls.map((call) => [askedAs(call), call.variables.owner]), [["old-owner", "old-owner"], ["trig-point", "old-owner"]]);
  assert.deepEqual(outcomeOf(reads, MOVED_REF), { terminal: true, result: { outcome: "read", readAt: "2026-12-08T00:00:00.000Z", sourceChangedAt: "2026-12-07T23:35:06.000Z",
    snapshot: { repositoryRef: { connectionId: "github-work", externalId: "trig-point/cairn" }, state: "merged", deliveredRevision: "cd4ec82337ab264c70102e0d6aab73f9ad0253c7", headOid: head } } });
  assert.equal(reads.reads.get(refKey(MOVED_REF))?.sent, true);
});

void test("CAI-6013: a retry asks for the URL owner's repository, so another owner's same-named repository is never read as the moved one", async () => {
  const { read, calls } = setup({ readyOwners: MOVED_OWNERS, access: ownerTokens(),
    respond: (call) => Response.json(askedAs(call) === "trig-point" && call.variables.owner === "trig-point" ? answer(call) : { ...NOT_VISIBLE, data: { ...NOT_VISIBLE.data, rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-08T01:00:00Z" } } }) });
  assert.equal(failureOf(await read([MOVED_REF]), MOVED_REF), "repository-unreadable");
  assert.deepEqual(calls.map((call) => call.variables.owner), ["old-owner", "old-owner"]);
});

void test("CAI-6013: a repository no ready owner can see stays repository-unreadable, and an owner without access is never tried", async () => {
  const { read, calls } = setup({ readyOwners: [...MOVED_OWNERS, "third-owner", "denied-owner"], respond: movedRespond([]),
    access: (owner) => (owner === "denied-owner" ? { kind: "no-access", reason: "denied" } : ownerTokens()(owner)) });
  assert.equal(failureOf(await read([MOVED_REF]), MOVED_REF), "repository-unreadable");
  assert.deepEqual(calls.map(askedAs), ["old-owner", "trig-point", "third-owner"]);
  const refused = setup({ readyOwners: MOVED_OWNERS, access: ownerTokens(), respond: (call) => askedAs(call) === "old-owner" ? movedRespond([])(call)
    : Response.json(answer(call, (body) => { body.data.pr0 = null; body.errors = [{ type: "FORBIDDEN", path: ["pr0"], message: "Resource not accessible by personal access token" }]; return body; })) });
  assert.equal(failureOf(await refused.read([MOVED_REF]), MOVED_REF), "repository-unreadable");
});

void test("CAI-6013: a reply that names a third owner is repository-mismatch, and a permission error is never retried under another owner", async () => {
  const third = setup({ readyOwners: MOVED_OWNERS, access: ownerTokens(), respond: movedRespond(["trig-point"], (body) => { repo(body).nameWithOwner = "third-owner/cairn"; return body; }) });
  assert.equal(failureOf(await third.read([MOVED_REF]), MOVED_REF), "repository-mismatch");
  const forbidden = setup({ readyOwners: MOVED_OWNERS, access: ownerTokens(), respond: (call) => Response.json(answer(call, (body) => {
    body.data.pr0 = null; body.errors = [{ type: "FORBIDDEN", path: ["pr0"], message: "Resource not accessible by personal access token" }]; return body; })) });
  assert.equal(failureOf(await forbidden.read([MOVED_REF]), MOVED_REF), "forbidden");
  assert.equal(forbidden.calls.length, 1);
});

void test("CAI-6013: a learned move is read first on later polls until that credential generation changes", async () => {
  let generation = "generation-1";
  const { read, calls } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]),
    access: (owner) => (owner === "trig-point" ? ownerTokens(() => generation)(owner) : ownerTokens()(owner)) });
  await read([MOVED_REF]);
  assert.deepEqual(calls.map(askedAs), ["old-owner", "trig-point"]);
  assert.equal(outcomeOf(await read([MOVED_REF]), MOVED_REF).result.outcome, "read");
  assert.deepEqual(calls.slice(2).map(askedAs), ["trig-point"]);
  generation = "generation-2";
  await read([MOVED_REF]);
  assert.deepEqual(calls.slice(3).map(askedAs), ["old-owner", "trig-point"]);
});

void test("CAI-6013: a retry spends the read's request budget, so an over-budget retry leaves the first failure", async () => {
  const { read, calls } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]), access: ownerTokens(), sendsPerRead: 1 });
  assert.equal(failureOf(await read([MOVED_REF]), MOVED_REF), "repository-unreadable");
  assert.deepEqual(calls.map(askedAs), ["old-owner"]);
  const room = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]), access: ownerTokens(), sendsPerRead: 2 });
  assert.equal(outcomeOf(await room.read([MOVED_REF]), MOVED_REF).result.outcome, "read");
});

void test("CAI-6013: PRs of two URL owners read under one token go out in separate calls, each querying its own URL owner, on a retry and on a learned move", async () => {
  const other = ref("older-owner/cairn#2710");
  const { read, calls } = setup({ readyOwners: ["old-owner", "older-owner", "trig-point"], respond: movedRespond(["trig-point"]), access: ownerTokens() });
  const reads = await read([MOVED_REF, other]);
  assert.deepEqual([MOVED_REF, other].map((target) => outcomeOf(reads, target).result.outcome), ["read", "read"]);
  assert.deepEqual(calls.filter((call) => askedAs(call) === "trig-point").map((call) => call.variables.owner), ["old-owner", "older-owner"]);
  const seen = calls.length;
  const again = await read([MOVED_REF, other]);
  assert.deepEqual([MOVED_REF, other].map((target) => outcomeOf(again, target).result.outcome), ["read", "read"]);
  assert.deepEqual(calls.slice(seen).map((call) => [askedAs(call), call.variables.owner]), [["trig-point", "old-owner"], ["trig-point", "older-owner"]]);
});

void test("CAI-6013: a read looks up the ready owners once and each owner's access once, however many PRs moved", async () => {
  const refs = [2708, 2710, 2660].map((number) => ref(`old-owner/cairn#${number}`));
  const { read, lookups } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]), access: ownerTokens() });
  await read(refs);
  assert.deepEqual([lookups.owners, lookups.access], [1, 2]);
  const learned = lookups.access;
  await read(refs);
  assert.equal(lookups.access - learned, 1);
});

void test("CAI-6013: an owner the gate refuses does not stop the retry from reaching the next ready owner", async () => {
  const limited = ref("alpha-org/tool#1");
  const { read, calls } = setup({ readyOwners: ["alpha-org", "old-owner", "trig-point"], access: ownerTokens(), caps: { aliasesPerCall: 1 },
    respond: (call) => askedAs(call) === "alpha-org" ? new Response("{}", { status: 429, headers: { "retry-after": "120" } }) : movedRespond(["trig-point"])(call) });
  await read([limited]);
  const reads = await read([MOVED_REF]);
  assert.equal(outcomeOf(reads, MOVED_REF).result.outcome, "read");
  assert.deepEqual(calls.map(askedAs), ["alpha-org", "old-owner", "trig-point"]);
});

void test("CAI-6013: a later PR of the URL owner that is still unreadable does not drop the move another PR just learned", async () => {
  const first = ref("old-owner/cairn#2708");
  const second = ref("old-owner/cairn#2710");
  const { read, calls } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]), access: ownerTokens(), caps: { aliasesPerCall: 1 }, sendsPerRead: 3 });
  const reads = await read([first, second]);
  assert.deepEqual([outcomeOf(reads, first).result.outcome, failureOf(reads, second)], ["read", "repository-unreadable"]);
  const seen = calls.length;
  await read([second]);
  assert.deepEqual(calls.slice(seen).map(askedAs), ["trig-point"]);
});

void test("CAI-6013: a retried PR keeps its priority against the later PRs already waiting for the retrying owner", async () => {
  const waiting = cairn(2710);
  const { read } = setup({ readyOwners: MOVED_OWNERS, respond: movedRespond(["trig-point"]), access: ownerTokens(), caps: { aliasesPerCall: 1 }, sendsPerRead: 2 });
  const reads = await read([MOVED_REF, waiting]);
  assert.deepEqual([outcomeOf(reads, MOVED_REF).result.outcome, failureOf(reads, waiting)], ["read", "request-budget"]);
});

/** Holds every call until released, so a test sees what is in flight. */
function heldSetup(options: Parameters<typeof setup>[0] = {}, limit: Fields = {}) {
  const releases: (() => void)[] = [];
  const failures: ((reason: unknown) => void)[] = [];
  const mock = setup({ ...options, respond: async (call) => {
    const held = Promise.withResolvers<void>();
    releases.push(held.resolve);
    failures.push(held.reject);
    await held.promise;
    return Response.json(answer(call, undefined, limit));
  } });
  /** Every step before a send is a resolved promise, so one turn of the event loop runs all of them. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const release = async (index: number) => { releases[index]!(); await settle(); };
  const drop = async (index: number) => { failures[index]!(new DOMException("aborted", "AbortError")); await settle(); };
  const single = (number: number, signal = new AbortController().signal, owner = "trig-point") =>
    mock.reader.sendCall(owner, { query: "query Single($number0: Int!) { rateLimit { cost } }", variables: { number0: number } }, signal);
  return { ...mock, settle, release, drop, single };
}
const sentNumbers = (calls: readonly Call[]) => calls.map((call) => call.variables.number0);
const failureIn = (reply: Awaited<ReturnType<GitHubMergeReader["sendCall"]>>) => "failure" in reply ? reply.failure : null;

void test("a single call asked for during a sweep of three chunks is sent after the chunk in progress and before the last one", async () => {
  const { reader, calls, settle, release, single } = heldSetup({ caps: { aliasesPerCall: 1 } });
  const sweep = reader.readMerges([cairn(2708), cairn(2710), cairn(2660)], new AbortController().signal);
  await settle();
  const lookup = single(99999999);
  await settle();
  assert.deepEqual(sentNumbers(calls), [2708]);
  for (const index of [0, 1, 2, 3]) await release(index);
  assert.deepEqual(sentNumbers(calls), [2708, 99999999, 2710, 2660]);
  assert.equal(failureIn(await lookup), null);
  assert.equal((await sweep).sends.length, 3);
});

void test("with the points window unknown, two calls for one owner go one after the other and both costs count against the share", async () => {
  const { calls, settle, release, single, concurrent } = heldSetup({}, { cost: 4, limit: 100, remaining: 90 });
  const first = single(1);
  const second = single(2);
  await settle();
  assert.deepEqual(sentNumbers(calls), [1]);
  await release(0);
  await release(1);
  assert.deepEqual([failureIn(await first), failureIn(await second), concurrent()], [null, null, 1]);
  const third = single(3);
  await settle();
  assert.deepEqual(sentNumbers(calls), [1, 2]);
  assert.equal(failureIn(await third), "points-budget");
});

void test("a waiting call the budget refuses is answered without being sent", async () => {
  const { calls, settle, release, single } = heldSetup({}, { cost: 6, limit: 100, remaining: 90 });
  const first = single(1);
  const second = single(2);
  await settle();
  await release(0);
  assert.deepEqual(sentNumbers(calls), [1]);
  assert.deepEqual(await second, { failure: "points-budget", record: false });
  await first;
});

void test("an aborted waiting call ends at once and sends nothing, and the call behind it waits for the one in flight and then goes", async () => {
  const { calls, settle, release, drop, single } = heldSetup();
  const first = single(1);
  const removal = new AbortController();
  const abandoned = single(2, removal.signal);
  const next = single(3);
  await settle();
  removal.abort();
  assert.deepEqual(await abandoned, { failure: "aborted", record: false });
  await settle();
  assert.deepEqual(sentNumbers(calls), [1]);
  await release(0);
  await release(1);
  assert.deepEqual(sentNumbers(calls), [1, 3]);
  await Promise.all([first, next]);
  const midway = new AbortController();
  const sending = single(4, midway.signal);
  await settle();
  midway.abort();
  await drop(2);
  assert.deepEqual(await sending, { failure: "aborted", record: false });
});

void test("a send that throws frees its owner's slot", async () => {
  let lookups = 0;
  const { calls, settle, release, single } = heldSetup({ access: () => { if (lookups++ === 0) throw new Error("vault crashed"); return ready; } });
  const failing = assert.rejects(single(1), /vault crashed/u);
  const next = single(2);
  await settle();
  assert.deepEqual(sentNumbers(calls), [2]);
  await release(0);
  await Promise.all([failing, next]);
});

void test("two owners send at the same time", async () => {
  const { calls, settle, release, single, concurrent } = heldSetup();
  const both = [single(1), single(2, undefined, "contoso")];
  await settle();
  assert.deepEqual([sentNumbers(calls), concurrent()], [[1, 2], 2]);
  await release(0);
  await release(1);
  await Promise.all(both);
});

void test("a credential rejected by a single call is not sent again by the sweep it went between", async () => {
  const release = Promise.withResolvers<void>();
  const { reader, calls } = setup({ caps: { aliasesPerCall: 1 }, respond: async (call, count) => {
    if (count === 1) await release.promise;
    return count === 2 ? new Response("{}", { status: 401 }) : Response.json(answer(call));
  } });
  const signal = new AbortController().signal;
  const sweep = reader.readMerges([cairn(2708), cairn(2710)], signal);
  await new Promise((resolve) => setImmediate(resolve));
  const lookup = reader.sendCall("trig-point", { query: "query Single { rateLimit { cost } }", variables: {} }, signal);
  release.resolve();
  assert.equal(failureIn(await lookup), "no-access");
  assert.equal(failureOf(await sweep, cairn(2710)), "no-access");
  assert.equal(calls.length, 2);
});

const RENAMED = { githubId: 7, present: "new-owner/engine", first: "trig-point/cairn", names: ["trig-point/cairn", "new-owner/engine"] };
function renamedSetup(databaseId = 7) {
  const run = setup({ access: ownerTokens(), readyOwners: ["trig-point", "new-owner"], respond: (call) => Response.json(answer(call, (body) => {
    Object.assign(body.data.pr0!, { nameWithOwner: "new-owner/engine", databaseId });
    return body;
  })) });
  run.reader.followRepositoryNames(() => repositoryNames([RENAMED]));
  return run;
}

void test("a renamed repository is asked by its present name with the present owner's key and filed under the first name", async () => {
  const target = cairn(2708);
  const { read, calls } = renamedSetup();
  const { result } = outcomeOf(await read([target]), target);
  assert.deepEqual(calls.map((call) => [askedAs(call), call.variables.owner, call.variables.name0]), [["new-owner", "new-owner", "engine"]]);
  assert.match(calls[0]!.query, /databaseId/u);
  assert.equal(result.outcome === "read" ? result.snapshot.repositoryRef.externalId : result.outcome, "trig-point/cairn");
});

void test("an answer under the present name with another repository's number is refused", async () => {
  const target = cairn(2708);
  assert.equal(failureOf(await renamedSetup(8).read([target]), target), "repository-mismatch");
});

void test("a missing pull request of a renamed repository still reads as absent", async () => {
  const [seen, gone] = [cairn(2708), cairn(5)];
  const run = setup({ access: ownerTokens(), respond: (call, count) => Response.json(answer(call, (body) => {
    Object.assign(body.data.pr0!, { nameWithOwner: "new-owner/engine", databaseId: 7 });
    if (count === 1) return body;
    repo(body).pullRequest = null;
    return { ...body, errors: [{ type: "NOT_FOUND", path: ["pr0", "pullRequest"], message: "Could not resolve to a PullRequest" }] };
  })) });
  run.reader.followRepositoryNames(() => repositoryNames([RENAMED]));
  await run.read([seen]);
  assert.equal(outcomeOf(await run.read([gone]), gone).result.outcome, "absent");
});

void test("an address that did not join is never sent to GitHub and reads as a mismatch", async () => {
  const target = ref(unjoinedExternalId("trig-point/cairn#2708", "mismatch"));
  const { read, calls } = renamedSetup();
  const reads = await read([target]);
  assert.deepEqual([failureOf(reads, target), reads.reads.get(refKey(target))!.sent, calls.length], ["repository-mismatch", true, 0]);
});

void test("a plan of a renamed repository is read by the present name and refused under another number", async () => {
  const asked = async (databaseId: number) => {
    const { reader, calls } = setup({ access: ownerTokens(), respond: () => {
      const reply = keelReply(blob()) as { data: { repository: Fields } };
      Object.assign(reply.data.repository, { nameWithOwner: "new-owner/engine", databaseId });
      return Response.json(reply);
    } });
    reader.followRepositoryNames(() => repositoryNames([RENAMED]));
    const { result } = await readKeelFile(reader);
    return [calls[0]!.variables.owner, calls[0]!.variables.name, result.outcome === "failed" ? result.failure : result.outcome];
  };
  assert.deepEqual([await asked(7), await asked(8)], [["new-owner", "engine", "read"], ["new-owner", "engine", "repository-mismatch"]]);
});

void test("Keeps a longer GitHub pause when a shorter pause arrives", () => {
  let now = START;
  const gate = new SendGate(() => new Date(now));
  gate.coolDown({ refusal: null }, now + 300_000);
  gate.coolDown({ refusal: null }, now + 60_000);
  now += 120_000;
  assert.equal(gate.admit({ refusal: null }, () => null), "rate-limited");
  now += 180_000;
  assert.equal(gate.admit({ refusal: null }, () => null), null);
});

void test("Pauses the GraphQL owner when a forbidden response body is interrupted", async () => {
  const { promise: bodyStarted, resolve: startBody } = Promise.withResolvers<void>();
  const world = setup({ respond: (call) => new Response(new ReadableStream({
    start(controller) {
      call.signal?.addEventListener("abort", () => controller.error(call.signal?.reason), { once: true });
      startBody();
    },
  }), { status: 403 }) });
  const abort = new AbortController();
  const call = { query: "query { rateLimit { cost } }", variables: {} };
  const running = world.reader.freshSource("trig-point", abort.signal).query(call);
  await bodyStarted;
  await new Promise<void>((resolve) => setImmediate(resolve));
  abort.abort();
  await running;
  const next = await world.reader.sendCall("trig-point", call, new AbortController().signal);
  assert.ok("failure" in next);
  assert.equal(next.failure, "rate-limited");
  assert.equal(world.calls.length, 1);
});

void test("Caps a GraphQL cooldown at an hour and falls back for an invalid reset", () => {
  let now = START;
  const gate = new SendGate(() => new Date(now));
  gate.coolDown({ refusal: null }, now + 2 * GITHUB_HOUR_MS);
  now += GITHUB_HOUR_MS;
  assert.equal(gate.admit({ refusal: null }, () => null), null);
  gate.coolDown({ refusal: null }, Number.POSITIVE_INFINITY);
  assert.equal(gate.admit({ refusal: null }, () => null), "rate-limited");
  now += RATE_LIMIT_FALLBACK_MS;
  assert.equal(gate.admit({ refusal: null }, () => null), null);
});

void test("Counts two replies with the same reset slightly over an hour away in one window", async () => {
  const resetAt = new Date(START + GITHUB_HOUR_MS + 30_000).toISOString();
  const world = setup({ respond: (call) => Response.json(answer(call, undefined, { cost: 3, limit: 100, remaining: 90, resetAt })) });
  const signal = new AbortController().signal;
  const send = () => world.reader.sendCall("trig-point", { query: "query { rateLimit { cost } }", variables: {} }, signal);
  assert.ok("data" in await send());
  world.clock.now += 1_000;
  assert.ok("data" in await send());
  world.clock.now += 1_000;
  assert.ok("data" in await send());
  assert.deepEqual(await send(), { failure: "points-budget", record: false });
  assert.equal(world.calls.length, 3);
});

void test("Both final verifications can send while the owner's fresh slot is held", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const world = setup({ respond: async (call, index) => {
    if (index === 1) {
      entered.resolve();
      await release.promise;
    }
    return Response.json(answer(call));
  } });
  const signal = new AbortController().signal;
  const query = { query: "query { rateLimit { cost } }", variables: {} };
  const held = world.reader.freshSource("trig-point", signal).query(query);
  await entered.promise;
  const answers = Promise.all([
    world.reader.verifyPullHead("trig-point", query, signal),
    world.reader.verifyPullHead("trig-point", query, signal),
  ]);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(world.calls.length, 3);
  } finally {
    release.resolve();
    await held;
    await answers;
  }
  assert.ok((await answers).every((reply) => "data" in reply));
});
