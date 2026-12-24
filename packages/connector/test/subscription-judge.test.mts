import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provisionReviewAdmission } from "@cairn/critic-harness";
import { codexJudgeIdentity } from "@cairn/critic-harness/judge-execution";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { CODEX_ROUTE_STOPPED, openReviewCodexRoute, type ReviewCodexRoute } from "../src/model-gateway/launch-route.ts";
import { codexRouteLimitMs, createCodexJudge, withCodexRoute, type OpenCodexJudgeRoute } from "../src/subscription-judge.ts";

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
  const run = (signal: AbortSignal) => withCodexRoute(open, window, signal, async () => {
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
    assert.equal(rig.deadline(), 5 + codexRouteLimitMs, name);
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
  const round = withCodexRoute(options => {
    probeLimit = options.timeoutMs ?? 0;
    return openReviewCodexRoute(connector as Parameters<typeof openReviewCodexRoute>[0], options);
  }, window, context.signal, () => assert.fail("no route, no work"));
  await connected.promise;
  expire();
  await assert.rejects(round, { message: "The Codex gateway did not answer in time" });
  assert.ok(probeLimit > codexRouteLimitMs, "the probe's own limit ends after the route's");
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
