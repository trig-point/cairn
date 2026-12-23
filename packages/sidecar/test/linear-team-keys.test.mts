import assert from "node:assert/strict";
import test from "node:test";
import { LINEAR_TEAM_KEYS_PATH, linearTeamKeysResponseSchema, type LinearTeamKeysResponse } from "@cairn/contract";
import { LinearTeamKeys, type TeamKeysRead } from "../src/linear-team-keys.ts";
import { closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";

void test("team keys answer only an operator's GET, matched on the pathname", async (context) => {
  const sample: LinearTeamKeysResponse = { teams: [{ key: "CAI", workspace: "cairn", shared: false }], incomplete: "unread" };
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { readTeamKeys: () => sample });
  context.after(() => closeTestSidecar(handle));
  const url = `http://${handle.address.host}:${handle.address.port}${LINEAR_TEAM_KEYS_PATH}`;
  const headers = { authorization: `Bearer ${VALID_TOKEN}` };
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
