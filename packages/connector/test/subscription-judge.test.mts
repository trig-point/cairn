import assert from "node:assert/strict";
import test from "node:test";
import { codexJudgeIdentity } from "@cairn/critic-harness/judge-execution";
import { CODEX_ROUTE_STOPPED, type ReviewCodexRoute } from "../src/model-gateway/launch-route.ts";
import { codexRouteLimitMs, createCodexJudge, withCodexRoute, type OpenCodexJudgeRoute } from "../src/subscription-judge.ts";

const gateway = { flags: ["-c", "stand-in"], pool: "codex-cap", metered: false } as const;

/** A route opener that binds when the test says so, and a clock the test steps. */
function routeRig() {
  const events: string[] = [];
  const bound = Promise.withResolvers<ReviewCodexRoute>();
  let expire = () => {};
  let deadline = 0;
  const window = { now: () => 5, schedule: (at: number, callback: () => void) => { deadline = at; expire = callback; return () => {}; } };
  const open: OpenCodexJudgeRoute = () => bound.promise;
  const route = { route: gateway, release: () => { events.push("closed"); } };
  const run = (signal: AbortSignal) => withCodexRoute(open, window, signal, async () => {
    await Promise.resolve();
    events.push("children ended");
  });
  return { events, run, bind: (reply: ReviewCodexRoute = route) => bound.resolve(reply), expire: () => expire(), deadline: () => deadline };
}

void test("the judge's Codex route closes after the work inside it has ended", async context => {
  const rig = routeRig();
  const round = rig.run(context.signal);
  rig.bind();
  await round;
  assert.deepEqual(rig.events, ["children ended", "closed"]);
});

void test("a route that binds after the round stopped is closed and runs nothing", async () => {
  const rig = routeRig(), stop = new AbortController();
  const round = rig.run(stop.signal);
  stop.abort();
  rig.bind();
  await assert.rejects(round, { code: "transport_failed", message: CODEX_ROUTE_STOPPED });
  assert.deepEqual(rig.events, ["closed"]);
});

void test("a refused route keeps its reason, and a stop or the route's time limit is reported as such", async context => {
  for (const [name, act, message] of [
    ["a refusal", () => {}, "The Codex gateway refused this machine's key"],
    ["the time limit", (rig: ReturnType<typeof routeRig>) => rig.expire(), "The Codex gateway did not answer in time"],
  ] as const) {
    const rig = routeRig();
    const round = rig.run(context.signal);
    assert.equal(rig.deadline(), 5 + codexRouteLimitMs, name);
    act(rig);
    rig.bind({ refusal: name === "a refusal" ? message : CODEX_ROUTE_STOPPED });
    await assert.rejects(round, { code: "transport_failed", message }, name);
    assert.deepEqual(rig.events, [], name);
  }
});

void test("the Codex judge claims as JUDGE_CODEX and names no account", async context => {
  const judge = createCodexJudge({ command: "/unused", registryPath: "/unused" }, {} as Parameters<typeof createCodexJudge>[1],
    () => assert.fail("No route before a round"), { seat: () => assert.fail("No seat before a round") });
  assert.equal(judge.account, undefined);
  const admission = judge(context.signal, {} as Parameters<typeof judge>[1]);
  assert.deepEqual(admission.identity, codexJudgeIdentity);
  assert.equal(admission.identity.role, "JUDGE_CODEX");
});
