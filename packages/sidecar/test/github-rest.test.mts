import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubRest } from "../src/github-rest.ts";

void test("CAI-7434: a refused Actions read does not pause the branch read, and a rate limit pauses both", async () => {
  let response = new Response("{}", { status: 403 });
  const rest = new GitHubRest(() => Promise.resolve(response), () => new Date(0));
  const signal = new AbortController().signal;
  const held = () => [rest.held("trig-point", "actions"), rest.held("trig-point", "branches")];

  await rest.get("trig-point", "token", "actions", "/refused", signal);
  assert.deepEqual(held(), ["http-403", undefined]);

  response = new Response("{}", { status: 429 });
  await rest.get("trig-point", "token", "branches", "/limited", signal);
  assert.deepEqual(held(), ["rate-limited", "rate-limited"]);
});

void test("CAI-7434: a 403 that names a rate limit pauses the owner, not one kind of request", async () => {
  const body = JSON.stringify({ message: "You have exceeded a secondary rate limit." });
  const rest = new GitHubRest(() => Promise.resolve(new Response(body, { status: 403 })), () => new Date(0));
  await rest.get("trig-point", "token", "actions", "/limited", new AbortController().signal);
  assert.deepEqual([rest.held("trig-point", "actions"), rest.held("trig-point", "branches")], ["rate-limited", "rate-limited"]);
});

void test("Keeps the later REST cooldown when a shorter reply arrives", async () => {
  let now = 0;
  let retryAfter = 300;
  const rest = new GitHubRest(() => Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": String(retryAfter) } })),
    () => new Date(now));
  const signal = new AbortController().signal;
  await rest.get("trig-point", "fixture", "branches", "/limited", signal);
  retryAfter = 60;
  await rest.get("trig-point", "fixture", "actions", "/limited", signal);
  now = 120_000;
  assert.equal(rest.held("trig-point", "actions"), "rate-limited");
  now = 300_000;
  assert.equal(rest.held("trig-point", "branches"), undefined);
});

void test("Pauses both REST resources when a forbidden response body is unreadable", async () => {
  const rest = new GitHubRest(() => Promise.resolve(new Response(new ReadableStream({ start: (controller) => controller.error(new Error("Interrupted response")) }), { status: 403 })), () => new Date(0));
  assert.deepEqual(await rest.get("trig-point", "fixture", "branches", "/limited", new AbortController().signal), { failure: "rate-limited" });
  assert.equal(rest.held("trig-point", "actions"), "rate-limited");
  assert.equal(rest.held("trig-point", "branches"), "rate-limited");
});

void test("A complete plain-text 403 is a resource refusal", async () => {
  const rest = new GitHubRest(() => Promise.resolve(new Response("no", { status: 403 })), () => new Date(0));
  assert.deepEqual(await rest.get("trig-point", "fixture", "branches", "/refused", new AbortController().signal), { failure: "http-403" });
  assert.equal(rest.held("trig-point", "branches"), "http-403");
  assert.equal(rest.held("trig-point", "actions"), undefined);
});
