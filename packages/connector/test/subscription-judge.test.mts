import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provisionReviewAdmission } from "@cairn/critic-harness";
import { codexJudgeIdentity, nativeJudgeIdentity } from "@cairn/critic-harness/judge-execution";
import { reviewJudge } from "../src/bin.ts";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, openReviewClaudeRoute, openReviewCodexRoute, type ReviewCodexRoute } from "../src/model-gateway/launch-route.ts";
import { createClaudeJudge, judgeRouteLimitMs, createCodexJudge, withJudgeRoute, type OpenCodexJudgeRoute } from "../src/subscription-judge.ts";

const posix = { skip: process.platform === "win32" };
const gateway = { flags: ["-c", "stand-in"] } as const;

/** A route opener that binds when the test says so, and a clock the test steps. */
function routeRig() {
  const events: string[] = [];
  const bound = Promise.withResolvers<ReviewCodexRoute>();
  let expire = () => {};
  let deadline = 0;
  const window = { now: () => 5, schedule: (at: number, callback: () => void) => { deadline = at; expire = callback; return () => {}; } };
  let asked: Parameters<OpenCodexJudgeRoute>[0] | undefined;
  const open: OpenCodexJudgeRoute = options => { asked = options; return bound.promise; };
  const route = { route: gateway, release: () => { events.push("closed"); } };
  const run = (signal: AbortSignal) => withJudgeRoute("Codex", open, window, signal, async () => {
    await Promise.resolve();
    events.push("children ended");
  });
  return { events, run, bind: (reply: ReviewCodexRoute = route) => bound.resolve(reply), expire: () => expire(), deadline: () => deadline,
    opener: () => asked!.signal! };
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
  assert.ok(rig.opener().aborted, "the opener is told to stop");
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
    assert.equal(rig.deadline(), 5 + judgeRouteLimitMs, name);
    assert.equal(rig.opener().aborted, false, name);
    act(rig);
    assert.equal(rig.opener().aborted, name === "the time limit", name);
    rig.bind({ refusal: name === "a refusal" ? message : CODEX_ROUTE_STOPPED });
    await assert.rejects(round, { code: "transport_failed", message }, name);
    assert.deepEqual(rig.events, [], name);
  }
});

void test("a gateway that accepts and says nothing is reported by the route's own time limit", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-judge-route-")));
  const accepted: Socket[] = [];
  const connected = Promise.withResolvers<void>();
  const silent = createServer(socket => { accepted.push(socket); connected.resolve(); });
  context.after(() => {
    for (const socket of accepted) socket.destroy();
    silent.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => silent.listen(0, "127.0.0.1", resolve));
  const clientKeyPath = join(root, "client-keys.env");
  const filler = "stand-in".repeat(8);
  writeFileSync(clientKeyPath, filler, { mode: 0o600 });
  let expire = () => {};
  const window = { now: () => 0, schedule: (_at: number, callback: () => void) => { expire = callback; return () => {}; } };
  const connector = { paths: { stateRoot: root },
    modelGateway: { codex: { port: (silent.address() as AddressInfo).port }, clientKeyPath } };
  let probeLimit = 0;
  const round = withJudgeRoute("Codex", options => {
    probeLimit = options.timeoutMs ?? 0;
    return openReviewCodexRoute(connector as Parameters<typeof openReviewCodexRoute>[0], options);
  }, window, context.signal, () => assert.fail("no route, no work"));
  await connected.promise;
  expire();
  await assert.rejects(round, { message: "The Codex gateway did not answer in time" });
  assert.ok(probeLimit > judgeRouteLimitMs, "the probe's own limit ends after the route's");
});

void test("a seat that cannot be qualified fails in its own phase, not in the gateway route", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-judge-phase-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "admission");
  await provisionReviewAdmission("judge-phase", directory);
  const lines: string[] = [];
  const judge = createCodexJudge({ command: join(root, "absent"), registryPath: join(root, "absent.env") },
    { directory, nodeId: "judge-phase", uid: process.geteuid!() },
    () => Promise.resolve({ route: gateway, release: () => {} }), { diagnostic: line => lines.push(line) });
  const until = readTestTimeout(undefined, "hangCeilingMs");
  const window = { now: () => 0, executeUntil: until, drainUntil: until + 2_000, drainDeadline: () => until + 2_000,
    launchUntil: () => until, schedule: () => () => {} };
  const admission = judge(context.signal, { plan: () => window } as unknown as Parameters<typeof judge>[1]);
  await assert.rejects(admission.withSeat("phase", 1, () => assert.fail("no seat, no round")));
  assert.ok(lines.some(line => line.includes("gateway route ok")), lines.join("\n"));
  assert.ok(lines.some(line => line.includes("seat checks failed")), lines.join("\n"));
});

void test("the Codex judge claims as JUDGE_CODEX and names no account", context => {
  const judge = createCodexJudge({ command: "/unused", registryPath: "/unused" }, {} as Parameters<typeof createCodexJudge>[1],
    () => assert.fail("No route before a round"), { seat: () => assert.fail("No seat before a round") });
  assert.equal(judge.account, undefined);
  const admission = judge(context.signal, {} as Parameters<typeof judge>[1]);
  assert.deepEqual(admission.identity, codexJudgeIdentity);
  assert.equal(admission.identity.role, "JUDGE_CODEX");
});

void test("the Claude gateway route reports its refusal, its stop and its time limit as its own", async context => {
  for (const [name, message] of [["a refusal", "The gateway answered HTTP 403"], ["a stop", CLAUDE_ROUTE_STOPPED],
    ["the time limit", "The Claude gateway did not answer in time"]] as const) {
    const bound = Promise.withResolvers<{ refusal: string }>(), stop = new AbortController();
    let expire = () => {};
    const window = { now: () => 0, schedule: (_at: number, callback: () => void) => { expire = callback; return () => {}; } };
    const round = withJudgeRoute("Claude", () => bound.promise, window, AbortSignal.any([context.signal, stop.signal]),
      () => assert.fail("no route, no work"));
    if (name === "a stop") stop.abort();
    if (name === "the time limit") expire();
    bound.resolve({ refusal: message });
    await assert.rejects(round, { code: "transport_failed", message }, name);
  }
});

void test("the Claude judge on the pool opens its route inside the permit and closes it when the seat fails", posix, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-judge-phase-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "admission");
  await provisionReviewAdmission("judge-phase", directory);
  const lines: string[] = [], events: string[] = [];
  const judge = createClaudeJudge({ command: join(root, "absent"), registryPath: join(root, "absent.env") },
    { directory, nodeId: "judge-phase", uid: process.geteuid!() },
    () => Promise.resolve({ env: {}, release: () => { events.push("closed"); } }), { diagnostic: line => lines.push(line) });
  const until = readTestTimeout(undefined, "hangCeilingMs");
  const window = { now: () => 0, executeUntil: until, drainUntil: until + 2_000, drainDeadline: () => until + 2_000,
    launchUntil: () => until, schedule: () => () => {} };
  const admission = judge(context.signal, { plan: () => window } as unknown as Parameters<typeof judge>[1]);
  await assert.rejects(admission.withSeat("phase", 1, () => assert.fail("no seat, no round")));
  assert.deepEqual(events, ["closed"]);
  assert.ok(lines.some(line => line.includes("gateway route ok")), lines.join("\n"));
  assert.ok(lines.some(line => line.includes("seat checks failed")), lines.join("\n"));
});

void test("each judge setting builds its own judge, and the pooled Claude judge claims as the Sonnet judge", async context => {
  const paths = { command: "/unused", registryPath: "/unused" };
  const service = {} as Parameters<typeof createClaudeJudge>[1];
  const opened: string[] = [];
  const opener = (name: string) => () => { opened.push(name); return Promise.resolve({ refusal: name }); };
  for (const [judges, identity] of [[{ claudeJudge: paths }, nativeJudgeIdentity], [{ codexJudge: paths }, codexJudgeIdentity],
    [{ subscriptionJudge: { ...paths, profile: "/unused" } }, nativeJudgeIdentity]] as const) {
    const { subscriptionJudge } = reviewJudge(opener("codex"), opener("claude"),
      { dataHostNodeId: "host", ...judges }, service, () => {});
    assert.equal(subscriptionJudge!.account, undefined);
    assert.deepEqual(subscriptionJudge!(context.signal, {} as Parameters<NonNullable<typeof subscriptionJudge>>[1]).identity, identity);
  }
  assert.deepEqual(reviewJudge(opener("codex"), opener("claude"), { dataHostNodeId: "host" }, service, () => {}), {});
  assert.deepEqual(opened, []);
});
