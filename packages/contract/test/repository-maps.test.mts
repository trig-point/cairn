import assert from "node:assert/strict";
import test from "node:test";

import { GITHUB_WEB_ORIGIN } from "../src/config-values.ts";
import { parseConnectorFrame } from "../src/fleet/uplink-wire.ts";
import { normalizeRepositoryKey, repositoryListResponseSchema, repositoryMapResponseSchema } from "../src/index.ts";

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
  const accepts = (change: object) => repositoryListResponseSchema.safeParse({ repositories: [{ ...row, ...change }] }).success;
  for (const change of [
    {},
    { onboarding: { state: "onboarding", step: "Drafting" } },
    ...["onboarded", "not-onboarded", "unread"].map((state) => ({ onboarding: { state } })),
    ...["unread", "no-map", "could-not-check", "accepted"].map((state) => ({ map: { state } })),
    { lastReadAt: null },
  ]) assert.equal(accepts(change), true, JSON.stringify(change));
  for (const change of [
    { extra: true },
    { repository: "Owner/Repo" },
    { onboarding: { state: "onboarded", step: "Drafting" } },
    { onboarding: { state: "onboarding" } },
    { map: { state: "invalid" } },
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
  assert.equal(accepts({ model, commit, refreshing: false }), true);
  assert.equal(accepts({ model: null, commit: null, refreshing: true }), true);
  assert.equal(accepts({ model, commit: null, refreshing: false }), false);
  assert.equal(accepts({ model: null, commit, refreshing: false }), false);
  assert.equal(accepts({ model: { ...model, extra: 1 }, commit, refreshing: false }), false);
});

void test("an agent.start result keeps a repository key, parses without one and refuses a malformed one", () => {
  const parse = (result: object) => parseConnectorFrame(JSON.stringify({
    type: "connector.action.reply", requestId: "request-1", action: "agent.start", outcome: "ok",
    result: { agentId: "term-1", sessionId: null, paneId: "w1:p1", ...result },
  }));
  const resultOf = (result: object) => (parse(result) as { result: Record<string, unknown> }).result;
  assert.equal(resultOf({ repository: "owner/repo" }).repository, "owner/repo");
  assert.equal(Object.hasOwn(resultOf({}), "repository"), false);
  for (const repository of ["Owner/Repo", "owner/repo.git", `${GITHUB_WEB_ORIGIN}/owner/repo`, "owner", 7, null]) {
    assert.throws(() => parse({ repository }), /field repository/u, String(repository));
  }
});
