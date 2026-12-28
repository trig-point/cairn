import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provisionReviewAdmission } from "@cairn/critic-harness";
import { USAGE_REQUEST_DEADLINE_MS } from "@cairn/contract";
import type { UsageProviderState, UsageSnapshot } from "@cairn/contract/fleet";
import { codexJudgeIdentity, nativeJudgeIdentity } from "@cairn/critic-harness/judge-execution";
import type { SubscriptionJudgeAdmission } from "@cairn/review-store/judge-round";
import { reviewJudge } from "../src/bin.ts";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, openReviewCodexRoute, type ReviewCodexRoute } from "../src/model-gateway/launch-route.ts";
import { createChoosingJudge, createClaudeJudge, judgeRoomFloor, judgeRouteLimitMs, createCodexJudge, withJudgeRoute, type OpenCodexJudgeRoute } from "../src/subscription-judge.ts";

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
    launchUntil: () => until, endStart: () => {}, schedule: () => () => {} };
  const admission = judge(context.signal, { plan: () => window } as unknown as Parameters<typeof judge>[1]);
  await assert.rejects(admission.withSeat("phase", 1, () => assert.fail("no seat, no round")));
  assert.ok(lines.some(line => line.includes("gateway route ok")), lines.join("\n"));
  assert.ok(lines.some(line => line.includes("seat checks failed")), lines.join("\n"));
});

void test("a subscription round gives its spare time to the start and ends the start when no seat is had", context => {
  const planned: unknown[] = [];
  const judge = createCodexJudge({ command: "/unused", registryPath: "/unused" }, {} as Parameters<typeof createCodexJudge>[1],
    () => assert.fail("No route here"), { seat: () => Promise.reject(new Error("No seat here")), diagnostic: () => {} });
  let ended = 0;
  const window = { now: () => 0, endStart: () => { ended++; } };
  const admission = judge(context.signal, { plan: (...args: unknown[]) => { planned.push(args); return window; } } as unknown as Parameters<typeof judge>[1]);
  const round = admission.withSeat("spare", 2, () => assert.fail("no seat, no round"));
  return assert.rejects(round, /No seat here/u).then(() => assert.deepEqual([planned, ended], [[[2, true]], 1]));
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
    launchUntil: () => until, endStart: () => {}, schedule: () => () => {} };
  const admission = judge(context.signal, { plan: () => window } as unknown as Parameters<typeof judge>[1]);
  await assert.rejects(admission.withSeat("phase", 1, () => assert.fail("no seat, no round")));
  assert.deepEqual(events, ["closed"]);
  assert.ok(lines.some(line => line.includes("gateway route ok")), lines.join("\n"));
  assert.ok(lines.some(line => line.includes("seat checks failed")), lines.join("\n"));
});

const unread = () => assert.fail("Building a judge reads no usage");

void test("each judge setting builds its own judge, and the pooled Claude judge claims as the Sonnet judge", context => {
  const paths = { command: "/unused", registryPath: "/unused" };
  const service = {} as Parameters<typeof createClaudeJudge>[1];
  const opened: string[] = [];
  const opener = (name: string) => () => { opened.push(name); return Promise.resolve({ refusal: name }); };
  for (const [judges, identity] of [[{ claudeJudge: paths }, nativeJudgeIdentity], [{ codexJudge: paths }, codexJudgeIdentity],
    [{ subscriptionJudge: { ...paths, profile: "/unused" } }, nativeJudgeIdentity]] as const) {
    const { subscriptionJudge } = reviewJudge(opener("codex"), opener("claude"),
      { dataHostNodeId: "host", ...judges }, service, () => {}, unread);
    assert.equal(subscriptionJudge!.account, undefined);
    const admission = subscriptionJudge!(context.signal, {} as Parameters<NonNullable<typeof subscriptionJudge>>[1]);
    assert.deepEqual("identity" in admission && admission.identity, identity);
  }
  const both = reviewJudge(opener("codex"), opener("claude"), { dataHostNodeId: "host", claudeJudge: paths, codexJudge: paths },
    service, () => {}, unread).subscriptionJudge!(context.signal, {} as Parameters<ReturnType<typeof createChoosingJudge>>[1]);
  assert.deepEqual("judges" in both && both.judges.map(judge => judge.identity), [nativeJudgeIdentity, codexJudgeIdentity]);
  assert.deepEqual(reviewJudge(opener("codex"), opener("claude"), { dataHostNodeId: "host" }, service, () => {}, unread), {});
  assert.deepEqual(opened, []);
});

type Used = number | Partial<{ state: "active" | "refused"; five: number | null; weekly: number | null; stale: boolean; staleFive: boolean }>;
const label = "Private Account Label";
function provider(...accounts: Used[]): UsageProviderState {
  const observedAt = "2026-01-01T00:00:00.000Z";
  return { status: "fresh", observedAt, accounts: accounts.map(used => {
    const { state = "active", five = 0, weekly = 0, stale = false, staleFive = false } = typeof used === "number" ? { five: used } : used;
    const window = (percentUsed: number | null, old = stale) => percentUsed === null ? { status: "unavailable" as const }
      : { status: "available" as const, percentUsed, resetAt: null, measuredAt: null, stale: old };
    return { provider: "claude" as const, displayLabel: label, observedAt, accountState: state,
      fiveHour: window(five, stale || staleFive), weekly: window(weekly) };
  }) };
}
const unmeasured: UsageProviderState = { status: "unconfigured" };

function chooser(context: { signal: AbortSignal }, read: (signal: AbortSignal) => Promise<UsageSnapshot>) {
  const lines: string[] = [];
  let expire = () => {};
  let limit = 0;
  const stand = (identity: SubscriptionJudgeAdmission["identity"]) => () => ({ identity, withSeat: () => assert.fail("No seat here") });
  const scorer = createChoosingJudge(stand(nativeJudgeIdentity), stand(codexJudgeIdentity), read, {
    diagnostic: line => lines.push(line),
    schedule: (milliseconds, callback) => { limit = milliseconds; expire = callback; return () => {}; },
  });
  const choose = (signal = context.signal) => {
    const admission = scorer(signal, {} as Parameters<typeof scorer>[1]);
    assert.ok("choose" in admission);
    return admission.choose();
  };
  return { choose, lines, expire: () => expire(), limit: () => limit };
}

const reading = (claude: UsageProviderState, codex: UsageProviderState) => () => Promise.resolve(
  { providers: { claude, codex } } as UsageSnapshot);

void test("a new round takes the judge whose best account has the most room", async context => {
  for (const [name, claude, codex, expected, choice] of [
    ["the larger room", provider(60), provider(20), codexJudgeIdentity, { claude: 40, codex: 80 }],
    ["exactly the floor", provider(100 - judgeRoomFloor), provider(101 - judgeRoomFloor), nativeJudgeIdentity,
      { claude: judgeRoomFloor, codex: judgeRoomFloor - 1 }],
    ["a tie", provider(20), provider(20), nativeJudgeIdentity, { claude: 80, codex: 80 }],
    ["a fraction used", provider(44), provider(0.56), codexJudgeIdentity, { claude: 56, codex: 99 }],
    ["rounded before compared", provider(20.4), provider(19.6), nativeJudgeIdentity, { claude: 80, codex: 80 }],
    ["the fuller window", provider({ five: 1, weekly: 90 }), provider(50), codexJudgeIdentity, { claude: 10, codex: 50 }],
    ["the best account", provider(95, 30), provider(50), nativeJudgeIdentity, { claude: 70, codex: 50 }],
    ["an account that is not active", provider({ state: "refused" }, 90), provider(50), codexJudgeIdentity, { claude: 10, codex: 50 }],
    ["a stale window", provider({ stale: true }), provider(50), codexJudgeIdentity, { claude: null, codex: 50 }],
    ["only Claude measured", provider(90), unmeasured, nativeJudgeIdentity, { claude: 100 - 90, codex: null }],
  ] as const) {
    const chosen = await chooser(context, reading(claude, codex)).choose();
    assert.deepEqual([chosen.judge.identity, chosen.choice], [expected, choice], name);
  }
});

void test("an account with no five-hour window counts on its weekly figure", async context => {
  for (const [name, codex, expected, room] of [
    ["week only", provider({ five: null, weekly: 20 }), codexJudgeIdentity, 80],
    ["both windows, the fuller one", provider({ five: 70, weekly: 20 }), nativeJudgeIdentity, 30],
    ["week missing", provider({ five: 0, weekly: null }), nativeJudgeIdentity, null],
    ["five hours stale", provider({ staleFive: true, weekly: 20 }), nativeJudgeIdentity, null],
  ] as const) {
    const chosen = await chooser(context, reading(provider(50), codex)).choose();
    assert.deepEqual([chosen.judge.identity, chosen.choice], [expected, { claude: 50, codex: room }], name);
  }
});

void test("a round with no judge to take says what each had, in fixed words", async context => {
  const under = 100 - judgeRoomFloor + 1;
  const secret = "token-value in a credential file of the account owner";
  for (const [name, read, message] of [
    ["both under the floor", reading(provider(under), provider(under)),
      `No review judge has room: Claude ${judgeRoomFloor - 1}%, Codex ${judgeRoomFloor - 1}%`],
    ["one unknown", reading(provider(96), unmeasured), "No review judge has room: Claude 4%, Codex unknown"],
    ["neither measured", reading(unmeasured, unmeasured), "Account usage could not be read"],
    ["a failed read", () => Promise.reject(new Error(secret)), "Account usage could not be read"],
  ] as const) {
    const rig = chooser(context, read);
    await assert.rejects(rig.choose(), { code: "transport_failed", message }, name);
    assert.ok([label, secret].every(text => !rig.lines.join("\n").includes(text)), name);
  }
});

void test("a usage read past its limit counts as no numbers, and a stopped round ends", async context => {
  const hanging = (signal: AbortSignal) => new Promise<UsageSnapshot>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const late = chooser(context, hanging);
  const waiting = late.choose();
  assert.equal(late.limit(), USAGE_REQUEST_DEADLINE_MS);
  late.expire();
  await assert.rejects(waiting, { message: "Account usage could not be read" });
  const stop = new AbortController();
  const stopped = chooser(context, hanging).choose(stop.signal);
  stop.abort();
  await assert.rejects(stopped, { message: "aborted" });
});
