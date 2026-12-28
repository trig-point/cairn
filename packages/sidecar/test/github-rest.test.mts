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
