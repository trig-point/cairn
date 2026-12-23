import assert from "node:assert/strict";
import test from "node:test";

import { GITHUB_WEB_ORIGIN } from "../src/config-values.ts";
import { normalizeRepositoryKey, REPOSITORY_LIST_PATH, REPOSITORY_MAP_PATH, requestRepositoryList, requestRepositoryMap, repositoryListResponseSchema, repositoryMapResponseSchema, REPOSITORY_LAYOUT_PATH, saveRepositoryLayout, startRepositoryOnboarding, releaseRepositoryOnboarding, REPOSITORY_ONBOARDING_PATH, REPOSITORY_ONBOARDING_RELEASE_PATH } from "../src/index.ts";

void test("mixed-case slugs and https and ssh addresses give one repository key", () => {
  const host = new URL(GITHUB_WEB_ORIGIN).host;
  for (const input of [
    "Octo-Org/Hello.World",
    "octo-org/hello.world.git",
    `${GITHUB_WEB_ORIGIN}/OCTO-ORG/Hello.World`,
    `HTTPS://${host.toUpperCase()}/Octo-Org/Hello.World.git`,
    `ssh://git@${host}/Octo-Org/Hello.World.git`,
    `git@${host}:Octo-Org/Hello.World`,
  ]) assert.equal(normalizeRepositoryKey(input), "octo-org/hello.world", input);
});

void test("another host or a form that names no repository gives no key", () => {
  for (const input of [
    `${GITHUB_WEB_ORIGIN.replace("//", "//forge.")}/owner/repo`,
    "git@forge.invalid:owner/repo.git",
    `${GITHUB_WEB_ORIGIN}.forge.invalid/owner/repo`,
    `${GITHUB_WEB_ORIGIN.replace("https:", "http:")}/owner/repo`,
    `${GITHUB_WEB_ORIGIN}/owner`,
    "owner/repo/tree",
    "owner/..",
    "owner/...git",
    "owner/.git",
    "owner/repo.git.git",
    "-owner/repo",
    "o\u212Aner/repo",
    "owner/repo\n",
  ]) assert.equal(normalizeRepositoryKey(input), undefined, JSON.stringify(input));
});

const row = {
  repository: "owner/repo",
  onboarding: { state: "onboarding", step: "Drafting", pullRequest: `${GITHUB_WEB_ORIGIN}/owner/repo/pull/1` },
  map: { state: "invalid", reason: "box \"a\": has no name" },
  lastReadAt: "2026-01-02T03:04:05Z",
  lastSeenAt: "2026-01-02T03:04:05.678Z",
};

void test("the repository list response takes every status and refuses a row outside its shape", () => {
  const accepts = (change: object) => repositoryListResponseSchema.safeParse({ repositories: [{ ...row, ...change }], refreshing: false }).success;
  for (const change of [
    {},
    { onboarding: { state: "onboarding", step: "Drafting" } },
    ...["onboarded", "not-onboarded", "unread"].map((state) => ({ onboarding: { state } })),
    ...["unread", "no-map", "accepted"].map((state) => ({ map: { state } })),
    { map: { state: "could-not-check", reason: "rate limited" } },
    { outdatedLinks: 2 },
    { lastReadAt: null },
    { closedPullRequest: `${GITHUB_WEB_ORIGIN}/owner/repo/pull/2` },
    { startFailure: { code: "start-failed", message: "The lane did not start" } },
  ]) assert.equal(accepts(change), true, JSON.stringify(change));
  for (const change of [
    { extra: true },
    { startFailure: { code: "start-failed" } },
    { repository: "Owner/Repo" },
    { onboarding: { state: "onboarding", step: "Drafting", pullRequest: `${GITHUB_WEB_ORIGIN.replace("https:", "http:")}/owner/repo/pull/1` } },
    { onboarding: { state: "onboarded", step: "Drafting" } },
    { onboarding: { state: "onboarding" } },
    { map: { state: "invalid" } },
    { map: { state: "could-not-check" } },
    { outdatedLinks: 0 },
    { closedPullRequest: "#2" },
    { lastReadAt: "2026-01-02T03:04:05-05:00" },
    { lastSeenAt: null },
  ]) assert.equal(accepts(change), false, JSON.stringify(change));
});

void test("the map response carries a model with its commit, or neither", () => {
  const pointers = [{ path: "a.ts", symbol: "start(" }];
  const model = {
    boxes: [{ id: "cairn", kind: "system", name: "Cairn", technology: "TypeScript", description: "d", details: "d", parent: null, pointers }],
    connections: [],
    levels: [{ level: null, groups: [{ name: "All", boxes: ["cairn"] }] }],
  };
  const commit = "0".repeat(40);
  const accepts = (response: object) => repositoryMapResponseSchema.safeParse(response).success;
  assert.equal(accepts({ model, commit, refreshing: false, layout: "layered" }), true);
  assert.equal(accepts({ model: null, commit: null, refreshing: true, layout: "force" }), true);
  assert.equal(accepts({ model, commit, refreshing: false, layout: "layered", outdated: pointers, repository: "owner/repo" }), true);
  assert.equal(accepts({ model: null, commit: null, refreshing: false, layout: "layered", outdated: pointers }), false);
  assert.equal(accepts({ model, commit: null, refreshing: false, layout: "layered" }), false);
  assert.equal(accepts({ model: null, commit, refreshing: false, layout: "layered" }), false);
  for (const wrong of ["0".repeat(39), "0".repeat(41), "A".repeat(40), "g".repeat(40), "main"]) {
    assert.equal(accepts({ model, commit: wrong, refreshing: false, layout: "layered" }), false, wrong);
  }
  for (const layout of [undefined, "radial"]) assert.equal(accepts({ model: null, commit: null, refreshing: false, layout }), false, String(layout));
  assert.equal(accepts({ model: { ...model, extra: 1 }, commit, refreshing: false, layout: "layered" }), false);
});

void test("the repository list request presents the token and refuses a failed or malformed answer", async (context) => {
  const sent: unknown[] = [];
  let answer = Response.json({ repositories: [row], refreshing: true });
  const original = fetch;
  context.after(() => { globalThis.fetch = original; });
  globalThis.fetch = ((path: string, init: { headers: Headers }) => {
    sent.push([path, init.headers.get("authorization")]);
    return Promise.resolve(answer);
  }) as typeof fetch;
  assert.deepEqual(await requestRepositoryList({ accessToken: "token" }), { repositories: [row], refreshing: true });
  assert.deepEqual(sent, [[REPOSITORY_LIST_PATH, "Bearer token"]]);
  answer = Response.json({ error: "Repository record unreadable" }, { status: 503 });
  await assert.rejects(requestRepositoryList({ accessToken: undefined }), /failed \(503\)/u);
  answer = Response.json({ repositories: [{}] });
  await assert.rejects(requestRepositoryList({ accessToken: undefined }));
});

void test("the repository map request asks for one encoded repository and refuses a failed or malformed answer", async (context) => {
  const sent: unknown[] = [];
  const reply = { model: null, commit: null, refreshing: true, layout: "force" };
  let answer = Response.json(reply);
  const original = fetch;
  context.after(() => { globalThis.fetch = original; });
  globalThis.fetch = ((path: string, init: RequestInit & { headers: Headers }) => {
    sent.push([path, init.headers.get("authorization"), init.mode, init.cache]);
    return Promise.resolve(answer);
  }) as typeof fetch;
  assert.deepEqual(await requestRepositoryMap({ repository: "owner/a.b_c-d", accessToken: "token" }), reply);
  assert.deepEqual(sent, [[`${REPOSITORY_MAP_PATH}?repo=owner%2Fa.b_c-d`, "Bearer token", "same-origin", "no-store"]]);
  answer = Response.json({ error: "Unknown repository" }, { status: 404 });
  await assert.rejects(requestRepositoryMap({ repository: "owner/repo", accessToken: undefined }), /failed \(404\)/u);
  answer = Response.json({ model: null, commit: "0".repeat(40), refreshing: false, layout: "layered" });
  await assert.rejects(requestRepositoryMap({ repository: "owner/repo", accessToken: undefined }));
});

void test("a layout save is a same-origin POST with the token, and a refused one rejects", async (context) => {
  const sent: unknown[] = [];
  let answer = Response.json({ saved: true });
  const original = fetch;
  context.after(() => { globalThis.fetch = original; });
  globalThis.fetch = ((path: string, init: RequestInit & { headers: Headers }) => {
    sent.push([path, init.method, init.headers.get("authorization"), init.headers.get("content-type"), init.mode, init.body]);
    return Promise.resolve(answer);
  }) as typeof fetch;
  await saveRepositoryLayout({ repository: "owner/repo", layout: "force", accessToken: "token" });
  assert.deepEqual(sent, [[REPOSITORY_LAYOUT_PATH, "POST", "Bearer token", "application/json", "same-origin", JSON.stringify({ repository: "owner/repo", layout: "force" })]]);
  answer = Response.json({ error: "Unknown repository" }, { status: 404 });
  await assert.rejects(saveRepositoryLayout({ repository: "owner/repo", layout: "force", accessToken: undefined }), /failed \(404\)/u);
});

void test("an onboarding request gives the host's answer, its refusal in its own line, or says that no answer arrived", async (context) => {
  const sent: unknown[] = [];
  let answer: () => Response | Promise<Response> = () => Response.json({ started: true }, { status: 202 });
  const original = fetch;
  context.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (path: string, init: RequestInit & { headers: Headers }) => {
    sent.push([path, init.method, init.headers.get("authorization"), init.mode, init.body]);
    return answer();
  }) as typeof fetch;
  const start = { repository: "owner/repo", machine: "node", folder: "/work", kind: "claude" } as const;
  const ask = () => startRepositoryOnboarding({ start, accessToken: "token" });
  assert.deepEqual(await ask(), { kind: "answered", reply: { started: true } });
  answer = () => Response.json({ released: false });
  assert.deepEqual(await releaseRepositoryOnboarding({ repository: "owner/repo", accessToken: undefined }), { kind: "answered", reply: { released: false } });
  assert.deepEqual(sent, [
    [REPOSITORY_ONBOARDING_PATH, "POST", "Bearer token", "same-origin", JSON.stringify(start)],
    [REPOSITORY_ONBOARDING_RELEASE_PATH, "POST", null, "same-origin", JSON.stringify({ repository: "owner/repo" })],
  ]);
  for (const status of [403, 404, 409, 503]) {
    answer = () => Response.json({ code: "any", error: "The host's line" }, { status });
    assert.deepEqual(await ask(), { kind: "refused", line: "The host's line" }, String(status));
  }
  for (const lost of [() => Promise.reject(new TypeError("Failed to fetch")), () => new Response("<html>", { status: 502 }), () => Response.json({}, { status: 503 }), () => Response.json({}, { status: 202 })]) {
    answer = lost;
    assert.equal((await ask()).kind, "lost");
  }
});
