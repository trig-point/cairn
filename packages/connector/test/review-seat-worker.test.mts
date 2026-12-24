import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkoutGit, COMMITTED_VIEW_DIRECTORY, DRAIN_MS, DRAIN_PROBE_MS, OPERATOR_RULES_PATH, preparationGroupGone,
  reviewBootIdentity, reviewDigest, reviewProcessIdentity, REVIEW_SEAT_SCRATCH_PREFIX, REVIEW_SEAT_SLOT,
  runReviewPreparation, setViewDirectories, VIEW_GROUP_DIRECTORY,
  signedInReviewSeatPins } from "@cairn/critic-harness";
import { REVIEW_CODEX_FLOOR } from "@cairn/contract/fleet";
import { GITHUB_HOST } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { FleetConnector } from "../src/connector.ts";
import { runReviewSeatWorker, sweepReviewSeatWorker } from "../src/review-seat-worker.ts";
import { awaitWithDeadline, CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";
import { fakeSockets } from "./support/fake-socket.mts";

const macOnly = { skip: process.platform !== "darwin" };
const posix = { skip: process.platform === "win32" };
const rules = "Fixture operator rules read through committed_view.\n";
const request = () => {
  const oid = "0".repeat(40);
  return { requestId: "ticket", seatId: "codex", head: oid, baseTip: oid, mergeBase: oid,
    baseBranch: "main", repository: "fixture/repo", pr: 1,
    deadlineAt: Date.now() + CONNECTOR_TEST_HANG_CEILING_MILLISECONDS, prompt: "Review" };
};

function scratch(context: TestContext) {
  const state = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-worker-")));
  context.after(() => rmSync(state, { recursive: true, force: true }));
  return state;
}

void test("worker refuses a busy slot before preparing a route", posix, async context => {
  const state = scratch(context);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<{ refusal: "gateway-unqualified"; reason: string }>();
  const signal = new AbortController().signal;
  const active = runReviewSeatWorker(state, request(), () => { entered.resolve(); return released.promise; }, signal);
  try {
    await awaitWithDeadline(entered.promise, "worker route admission");
    assert.deepEqual(await runReviewSeatWorker(state, request(), () => assert.fail("Busy worker prepared a route"), signal),
      { refusal: "worker-busy" });
  } finally { released.resolve({ refusal: "gateway-unqualified", reason: "fixture" }); }
  assert.deepEqual(await active, { refusal: "gateway-unqualified", reason: "fixture" });
  assert.equal(existsSync(join(state, REVIEW_SEAT_SLOT, "ticket.codex")), false);
});

void test("worker refuses a request with a missing base pin", posix, async context => {
  const state = scratch(context);
  const stop = new AbortController();
  const missingPin = { ...request(), mergeBase: "" };
  assert.deepEqual(await runReviewSeatWorker(state, missingPin, () => assert.fail("Invalid request reached the route"), stop.signal),
    { refusal: "invalid-request" });
  assert.deepEqual(readdirSync(state), []);
});

void test("worker keeps a round with invalid intent and refuses the next seat", posix, async context => {
  const state = scratch(context);
  const round = join(state, REVIEW_SEAT_SLOT, "ticket.codex");
  mkdirSync(round, { recursive: true, mode: 0o700 });
  writeFileSync(join(round, "intent.json"), "null", { mode: 0o600 });
  await assert.rejects(sweepReviewSeatWorker(state), /Review intent is invalid/u);
  assert.deepEqual(await runReviewSeatWorker(state, request(), () => assert.fail("Unknown intent admitted a seat"), new AbortController().signal),
    { refusal: "drain-unverified" });
  assert.equal(existsSync(round), true);
});

void test("an intent write failure leaves the worker ready for another seat", posix, async context => {
  const state = scratch(context);
  const stop = new AbortController();
  const original = fs.writeSync;
  const failure = context.mock.method(fs, "writeSync", (...args: Parameters<typeof original>) => {
    if (Buffer.isBuffer(args[1]) && args[1].toString("utf8").startsWith('{"boot":')) {
      throw Object.assign(new Error("Intent write refused"), { code: "EIO" });
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await runReviewSeatWorker(state, request(), () => assert.fail("Failed intent reached the route"), stop.signal),
      { refusal: "worker-failed" });
  } finally { failure.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await runReviewSeatWorker(state, request(), () => Promise.resolve({ refusal: "gateway-unqualified", reason: "fixture" } as const), stop.signal),
    { refusal: "gateway-unqualified", reason: "fixture" });
});

function waitFor(directory: string, matches: () => boolean, description: string) {
  const current = Promise.withResolvers<void>();
  const inspect = () => { if (matches()) current.resolve(); };
  const watcher = watch(directory, inspect);
  watcher.once("error", current.reject);
  inspect();
  return awaitWithDeadline(current.promise, description).finally(() => watcher.close());
}

async function fixtureCheckout(root: string) {
  const source = join(root, "source");
  mkdirSync(source);
  const git = (...args: string[]) => checkoutGit(source, Date.now() + CONNECTOR_TEST_HANG_CEILING_MILLISECONDS, args);
  await git("init", "--initial-branch=main");
  const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
    "-c", "commit.gpgSign=false", "commit", "-m", message);
  writeFileSync(join(source, "tracked.txt"), "Base fixture\n");
  await git("add", "tracked.txt");
  await commit("Base");
  const base = await git("rev-parse", "HEAD");
  writeFileSync(join(source, "tracked.txt"), "Updated fixture\n");
  await git("add", "tracked.txt");
  await commit("Head");
  const head = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/pull/1/head", head);
  await git("update-ref", "refs/heads/main", base);
  return { source, head, base };
}

function writeCodexFixture(bin: string, ready: string, preload?: string) {
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
const { startToolProcess } = require(${JSON.stringify(fileURLToPath(new URL("seat-stdio.js", import.meta.resolve("@cairn/critic-harness"))))});
const { writeFileSync, renameSync } = require("node:fs");
const args = process.argv.slice(2);
const finish = review => {
  writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
};
if (args[0] === "--version") console.log("codex-cli ${REVIEW_CODEX_FLOOR}");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: ${JSON.stringify(signedInReviewSeatPins.codex.model)} }] }));
else if (args.includes("mcp_servers={}")) finish("Cairn gateway ready");
else {
  const spec = args.find(argument => argument.startsWith("mcp_servers={committed_view="));
  const argv = JSON.parse(spec.match(/args=(\\[.*\\]),required=true/)[1]);
  const preload = ${JSON.stringify(preload)};
  const send = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const protocol = [
    send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } }),
    send(undefined, "notifications/initialized"),
    send(2, "tools/call", { name: "read_file", arguments: { path: ${JSON.stringify(OPERATOR_RULES_PATH)} } })
  ].join("\\n") + "\\n";
  const path = ${JSON.stringify(ready)};
  let viewPid;
  let buffer = "";
  const view = startToolProcess({ command: process.execPath, args: argv, cwd: process.cwd(),
    signal: new AbortController().signal, record: pid => { viewPid = pid; },
    env: { ...process.env, ...(preload && { NODE_OPTIONS: "--require " + preload, FIXTURE_CODEX_PID: String(process.pid) }) },
    disconnected() {},
    receive(chunk) {
      buffer += chunk.toString();
      for (let end; (end = buffer.indexOf("\\n")) >= 0;) {
        const { id, result } = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (id !== 2) continue;
        writeFileSync(path + ".pending", JSON.stringify({ codex: process.pid, view: viewPid, rules: result?.content?.[0]?.text }));
        renameSync(path + ".pending", path);
      }
    } });
  process.once("SIGUSR2", () => {
    finish("The committed view contained the fixture change and the complete operator rules.");
    void view.drain();
  });
  view.send(protocol);
}
`, { mode: 0o700 });
}

async function launchFixture(context: TestContext, stopBeforeRegistering = false, defaultLayout = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-worker-")));
  const cleanup: { stop?: () => Promise<void> } = {};
  context.after(async () => {
    try { await cleanup.stop?.(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const { source, head, base } = await fixtureCheckout(root);
  const bin = join(root, "bin");
  const home = join(root, "home");
  const defaultConnector = buildInstallConfig({ role: "member", nodeId: "m1", uplinkUrl: "ws://127.0.0.1:1", environment: { HOME: home } }).connector;
  assert.ok(defaultConnector);
  const state = defaultLayout ? defaultConnector.paths.stateRoot : join(root, "state");
  const ready = join(root, "ready");
  const released = join(root, "released");
  mkdirSync(bin);
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "AGENTS.md"), rules);
  const rewrite = `url.${pathToFileURL(source).href}.insteadOf=https://${GITHUB_HOST}/${request().repository}.git`;
  const gitModule = fileURLToPath(new URL("../src/github-relay-git.ts", import.meta.url));
  writeFileSync(join(bin, "git"), `#!${process.execPath}
const { invokeRelayGit } = require(${JSON.stringify(gitModule)});
const argumentsList = process.argv.slice(2);
const git = invokeRelayGit("/usr/bin/git", ["-c", ${JSON.stringify(rewrite)}, ...argumentsList],
  { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, process.cwd());
git.stdout.pipe(process.stdout);
git.stderr.pipe(process.stderr);
void git.closed.then(code => { process.exitCode = code; });\n`, { mode: 0o700 });
  const preload = join(root, "hold.cjs");
  writeFileSync(preload, stopBeforeRegistering ? `
    const { writeFileSync, renameSync } = require("node:fs");
    const path = ${JSON.stringify(ready)};
    writeFileSync(path + ".pending", JSON.stringify({ codex: Number(process.env.FIXTURE_CODEX_PID), view: process.pid }));
    renameSync(path + ".pending", path);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  ` : `
    const hold = require("node:net").createServer();
    hold.listen(${JSON.stringify(join(root, "view.sock"))});
    const exit = process.exit;
    process.exit = code => { if (code !== 0) exit(code); };
  `);
  writeCodexFixture(bin, ready, preload);

  const stop = new AbortController();
  const started = Promise.withResolvers<number>();
  const input = { ...request(), head, baseTip: base, mergeBase: base };
  const module = new URL("../src/review-seat-worker.ts", import.meta.url).href;
  const code = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { runReviewSeatWorker } from ${JSON.stringify(module)};
    const stop = new AbortController();
    process.on("SIGTERM", () => stop.abort());
    const reply = await runReviewSeatWorker(${JSON.stringify(state)}, ${JSON.stringify(input)},
      async () => ({ route: { flags: [], pool: "codex-cap", metered: false }, release: () => {
        if (!existsSync(${JSON.stringify(ready)})) return;
        const { codex, view } = JSON.parse(readFileSync(${JSON.stringify(ready)}, "utf8"));
        const gone = pid => {
          try { process.kill(-pid, 0); return false; }
          catch (error) { return error.code === "ESRCH"; }
        };
        writeFileSync(${JSON.stringify(released)}, JSON.stringify([gone(codex), gone(view)]));
      } }), stop.signal);
    console.log(JSON.stringify(reply));
  `;
  const worker = runReviewPreparation({ command: process.execPath, args: ["--input-type=module", "-e", code],
    cwd: root, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, limit: 64 * 1024, stderrFallback: true },
  stop.signal, start => Promise.resolve(start(pid => { assert.ok(pid); started.resolve(pid); })));
  const result = worker.then(output => ({ output: output.toString() }), (error: unknown) =>
    ({ error: error instanceof Error ? error.message : String(error) }));
  const observed: { groups?: { codex: number; view: number; rules: string } } = {};
  const round = join(state, REVIEW_SEAT_SLOT, "ticket.codex");
  cleanup.stop = async () => {
    stop.abort();
    if (observed.groups) for (const pid of [observed.groups.codex, observed.groups.view]) {
      if (!preparationGroupGone(pid)) process.kill(-pid, "SIGKILL");
    }
    await result;
    const workspace = existsSync(round) ? readWorkerIntent(round).workspace ?? round : undefined;
    if (workspace && existsSync(workspace)) {
      for (const name of readdirSync(workspace)) {
        if (name.startsWith(REVIEW_SEAT_SCRATCH_PREFIX)) setViewDirectories(join(workspace, name, COMMITTED_VIEW_DIRECTORY), 0o700);
      }
      if (workspace !== round) rmSync(workspace, { recursive: true });
    }
  };
  await Promise.race([
    waitFor(root, () => existsSync(ready), "Codex fixture reads committed rules"),
    result.then(outcome => assert.fail(`Fixture stopped before MCP ready: ${JSON.stringify(outcome)}`)),
  ]);
  const groups = JSON.parse(readFileSync(ready, "utf8")) as NonNullable<typeof observed.groups>;
  observed.groups = groups;
  return { result, groups, state, round, workspace: readWorkerIntent(round).workspace ?? round,
    released, root, worker: await started.promise, deadline: input.deadlineAt };
}

function readWorkerIntent(round: string) {
  return JSON.parse(readFileSync(join(round, "intent.json"), "utf8")) as {
    groups: { pid: number }[]; expiresAt: number; workspace?: string;
  };
}

function verifyRegistered(run: Awaited<ReturnType<typeof launchFixture>>) {
  const { codex, view } = run.groups;
  assert.notEqual(codex, view);
  assert.equal(preparationGroupGone(codex), false);
  assert.equal(preparationGroupGone(view), false);
  const intent = readWorkerIntent(run.round);
  assert.equal(intent.groups.some(group => group.pid === codex), true);
  assert.ok(intent.expiresAt > run.deadline);
  const registration = JSON.parse(readFileSync(join(run.workspace, VIEW_GROUP_DIRECTORY, `${view}.json`), "utf8")) as {
    pid: number; operatorRulesDigest: string;
  };
  assert.equal(registration.pid, view);
  assert.equal(registration.operatorRulesDigest, reviewDigest(rules));
  assert.equal(run.groups.rules.trimEnd(), rules.trimEnd());
}

function verifyDrained(run: Awaited<ReturnType<typeof launchFixture>>) {
  assert.equal(preparationGroupGone(run.groups.codex), true);
  assert.equal(preparationGroupGone(run.groups.view), true);
  assert.equal(existsSync(run.workspace), false);
  assert.deepEqual(readdirSync(dirname(run.round)).filter(name => name.endsWith("ticket.codex")), []);
}

void test("completed worker returns the Operator Rules digest from its view server", macOnly, async context => {
  const run = await launchFixture(context);
  verifyRegistered(run);
  process.kill(run.groups.codex, "SIGUSR2");
  const reply = await run.result;
  assert.ok("output" in reply, String("error" in reply && reply.error));
  const outcome = JSON.parse(reply.output) as { outcome?: { status: string }; operatorRulesDigest: string };
  assert.equal(outcome.outcome?.status, "reviewed", reply.output);
  assert.equal(outcome.operatorRulesDigest, reviewDigest(rules));
  verifyDrained(run);
});

void test("worker launches a Codex seat with the default state root under home", macOnly, async context => {
  const run = await launchFixture(context, false, true);
  verifyRegistered(run);
  process.kill(run.groups.codex, "SIGUSR2");
  const reply = await run.result;
  assert.ok("output" in reply, String("error" in reply && reply.error));
  assert.equal((JSON.parse(reply.output) as { outcome?: { status: string } }).outcome?.status, "reviewed", reply.output);
  verifyDrained(run);
});

void test("startup drains a group whose leader exited while a member survived", macOnly, async context => {
  const state = scratch(context);
  const round = join(state, REVIEW_SEAT_SLOT, "ticket.codex");
  mkdirSync(join(round, VIEW_GROUP_DIRECTORY), { recursive: true, mode: 0o700 });
  const marker = join(state, "member");
  const stop = new AbortController();
  const admitted = Promise.withResolvers<number>();
  const member = `const fs = require("node:fs"); const hold = require("node:net").createServer();
    hold.listen(process.argv[1] + ".sock", () => fs.writeFileSync(process.argv[1], String(process.pid)));`;
  const launch = runReviewPreparation({ command: "/bin/sh",
    args: ["-c", '"$@" >/dev/null 2>&1 </dev/null & wait', "fixture", process.execPath, "-e", member, marker],
    cwd: state, limit: 1024 }, stop.signal, start => Promise.resolve(start(pid => { assert.ok(pid); admitted.resolve(pid); })));
  const exited = assert.rejects(launch);
  const leader = await admitted.promise;
  try {
    await waitFor(state, () => existsSync(marker) && /^\d+$/u.test(readFileSync(marker, "utf8")), "orphan member starts");
    const birth = reviewProcessIdentity(leader);
    assert.notEqual(birth, "dead");
    assert.notEqual(birth, "unknown");
    writeFileSync(join(round, "intent.json"), JSON.stringify({ boot: reviewBootIdentity(), expiresAt: request().deadlineAt,
      groups: [{ pid: leader, birth }] }), { mode: 0o600 });
    process.kill(leader, "SIGKILL");
    await exited;
    assert.equal(reviewProcessIdentity(leader), "dead");
    assert.equal(preparationGroupGone(leader), false);
    assert.equal(await sweepReviewSeatWorker(state), true);
    assert.equal(preparationGroupGone(leader), true);
    assert.equal(existsSync(round), false);
  } finally {
    stop.abort();
    if (!preparationGroupGone(leader)) process.kill(-leader, "SIGKILL");
    await exited;
  }
});

void test("cancelled worker verifies Codex and its view are gone before releasing the lease", macOnly, async context => {
  const run = await launchFixture(context);
  verifyRegistered(run);
  process.kill(run.worker, "SIGTERM");
  const reply = await run.result;
  assert.ok("output" in reply, String("error" in reply && reply.error));
  assert.deepEqual(JSON.parse(reply.output), { refusal: "seat-stopped" });
  assert.deepEqual(JSON.parse(readFileSync(run.released, "utf8")), [true, true]);
  verifyDrained(run);
});

void test("connector startup drains both groups from the crashed worker's intent", macOnly, async context => {
  const run = await launchFixture(context);
  verifyRegistered(run);
  process.kill(run.worker, "SIGKILL");
  assert.ok("error" in await run.result);
  assert.deepEqual(await runReviewSeatWorker(run.state, request(), () => assert.fail("Crashed round allowed a new seat"),
    new AbortController().signal), { refusal: "drain-unverified" });
  const sockets = fakeSockets();
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector", credential: { nodeId: "m1", secret: "fixture-secret" },
    daemon: { clientSocketPath: join(run.root, "unused.sock"), protocolVersion: 20, forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000, maxFrameBytes: 1_048_576 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
      reobserveBudget: 32, reobserveWindowMs: 60_000, baselineTimeoutMs: 5_000 },
    feedSource: { nodeId: "m1", subscribe: () => () => undefined }, socketFactory: sockets.factory,
    startAttemptStateRoot: run.state, reconnectInitialDelayMs: 1_000, reconnectMaxDelayMs: 1_000, closeGraceMs: 25,
  });
  const swept = waitFor(dirname(run.round), () => !readdirSync(dirname(run.round)).some(name => name.endsWith("ticket.codex")), "startup sweep");
  connector.start();
  try {
    await swept;
    verifyDrained(run);
  } finally { await connector.stop(); }
});

void test("startup recovery finds a view held before it could register", macOnly, async context => {
  const run = await launchFixture(context, true);
  assert.equal(preparationGroupGone(run.groups.view), false);
  assert.deepEqual(readdirSync(join(run.workspace, VIEW_GROUP_DIRECTORY)), []);
  process.kill(run.worker, "SIGKILL");
  assert.ok("error" in await run.result);
  assert.equal(await sweepReviewSeatWorker(run.state), true);
  verifyDrained(run);
});

void test("view receives KILL within its own drain bound on a stepped clock", macOnly, async context => {
  const run = await launchFixture(context);
  process.kill(run.worker, "SIGKILL");
  assert.ok("error" in await run.result);
  const { codex, view } = run.groups;
  const codexTerm = Promise.withResolvers<void>();
  const viewTerm = Promise.withResolvers<void>();
  const original = process.kill.bind(process);
  let now = 0;
  let codexGone = false;
  let viewKilledAt: number | undefined;
  const clock = context.mock.method(performance, "now", () => now);
  const signals = context.mock.method(process, "kill", (pid: number, signal?: number | NodeJS.Signals) => {
    if (pid !== -codex && pid !== -view) return original(pid, signal);
    if (signal === "SIGTERM") (pid === -codex ? codexTerm : viewTerm).resolve();
    if (pid === -view && signal === "SIGKILL") viewKilledAt = now;
    if (signal === 0 && (pid === -codex ? codexGone : viewKilledAt !== undefined)) {
      throw Object.assign(new Error("Group gone"), { code: "ESRCH" });
    }
    return true;
  });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  const step = async (milliseconds: number) => {
    now += milliseconds;
    context.mock.timers.tick(milliseconds);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const sweep = sweepReviewSeatWorker(run.state);
  try {
    await codexTerm.promise;
    codexGone = true;
    await step(DRAIN_MS - DRAIN_MS / 3 + DRAIN_PROBE_MS);
    await viewTerm.promise;
    const viewStarted = now;
    await step(DRAIN_MS - viewStarted);
    await step(DRAIN_MS / 3);
    await step(DRAIN_PROBE_MS);
    assert.ok(viewKilledAt !== undefined && viewKilledAt - viewStarted <= DRAIN_MS);
    assert.equal(await sweep, true);
  } finally {
    context.mock.timers.reset();
    syncBuiltinESMExports();
    signals.mock.restore();
    clock.mock.restore();
  }
});
