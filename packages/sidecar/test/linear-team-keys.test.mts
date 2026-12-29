import assert from "node:assert/strict";
import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import test from "node:test";
import { LINEAR_TEAM_KEYS_PATH, linearTeamKeysResponseSchema, type LinearTeamKeysResponse } from "@cairn/contract";
import { LinearTeamKeys, type TeamKeysRead } from "../src/linear-team-keys.ts";
import { startLocalSignInTestSidecar, VALID_TOKEN, localPageCredentials } from "./helpers.mts";

void test("team keys answer only an operator's GET, matched on the pathname", async (context) => {
  const sample: LinearTeamKeysResponse = { teams: [{ key: "CAI", workspace: "cairn", shared: false }], incomplete: "unread" };
  const handle = await startLocalSignInTestSidecar(context, { readTeamKeys: () => sample });
  const { origin, signIn } = await localPageCredentials(handle.address.port, VALID_TOKEN);
  const url = origin + LINEAR_TEAM_KEYS_PATH;
  const headers = { [LOCAL_SIGN_IN_HEADER]: signIn };
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers })).status, 405);
  const ok = await fetch(`${url}?fresh`, { headers });
  assert.deepEqual([ok.status, ok.headers.get("cache-control"), linearTeamKeysResponseSchema.parse(await ok.json())], [200, "no-store", sample]);
});

void test("a team key read that answers after its connection is forgotten adds nothing", async () => {
  const keys = new LinearTeamKeys(() => {});
  const answer = Promise.withResolvers<TeamKeysRead>();
  const reading = keys.read("work", { readTeamKeys: () => answer.promise }, new AbortController().signal);
  const forgotten = keys.forget("work");
  answer.resolve({ kind: "read", workspace: "cairn", teamKeys: ["CAI"] });
  await Promise.all([reading, forgotten]);
  assert.deepEqual(keys.list(["work"]), { teams: [], unread: true });
});

const reads = (...teamKeys: string[]) => ({ readTeamKeys: () => Promise.resolve({ kind: "read", workspace: "work", teamKeys } as const) });
const fails = { readTeamKeys: () => Promise.resolve({ kind: "failed", reason: "refused" } as const) };
const hangs = { readTeamKeys: () => new Promise<never>(() => undefined) };

void test("a team is ruled out only when a second read of every connection, in time, still lacks it", async () => {
  const shutdown = new AbortController().signal;
  for (const [label, again, expected] of [["the second read finds it", reads("ABC", "OLD"), false], ["still not there", reads("OLD"), true],
    ["the second read failed", fails, false], ["the second read was too slow", hangs, false]] as const) {
    const keys = new LinearTeamKeys(() => {});
    await keys.read("linear", reads("OLD"), shutdown);
    const limit = new AbortController();
    const answer = keys.lacks("ABC", [["linear", again]], shutdown, limit.signal);
    if (again === hangs) limit.abort();
    assert.equal(await answer, expected, label);
  }
  const keys = new LinearTeamKeys(() => {});
  await keys.read("first", reads("OLD"), shutdown);
  await keys.read("second", reads("WEB"), shutdown);
  assert.equal(await keys.lacks("ABC", [["first", reads("OLD")], ["second", fails]], shutdown, new AbortController().signal), false,
    "one of two second reads failed");
});

void test("a team is not ruled out, and Linear is not asked, when it is held, a connection was never read, or none is connected", async () => {
  const shutdown = new AbortController().signal;
  const keys = new LinearTeamKeys(() => {});
  await keys.read("linear", reads("OLD"), shutdown);
  const asked = { readTeamKeys: () => assert.fail("read again") };
  const limit = new AbortController().signal;
  assert.deepEqual([await keys.lacks("OLD", [["linear", asked]], shutdown, limit),
    await keys.lacks("ABC", [["linear", asked], ["new", asked]], shutdown, limit),
    await keys.lacks("ABC", [], shutdown, limit)], [false, false, false]);
});
