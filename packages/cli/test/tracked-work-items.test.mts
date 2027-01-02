import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { connect, createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { PULL_REQUEST_GITHUB_LIMIT_TEXT, PULL_REQUEST_POINTS_BUDGET_TEXT, PULL_REQUEST_READ_CHANGED, PULL_REQUEST_READ_NOTICE, PULL_REQUEST_REPOSITORY_NOT_CONNECTED, PULL_REQUEST_REVIEW_NO_TARGET_BRANCH, pullRequestConnectReason, pullRequestReadPayload, TRACKED_WORK_SLICES_CAPABILITY, type ClientMessage, type MayStartAnswer, type PullRequestReadAnswer, type ServerMessage } from "@cairn/contract";
import { configSchema, resolveConfigFilePath } from "@cairn/contract/config";
import { CAIRN_COMMANDS } from "@cairn/contract/command-help";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { decodeTrackedWorkSummary, encodeTrackedWorkSummary, type RailEntry, type SummaryDetail } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";
import { buildHostInstallConfig, buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { composeSidecar, TrackedWorkStore, trackedWorkStorePath } from "@cairn/sidecar";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import type { InstallProgress } from "../src/install-progress.ts";
import { runTrackedWorkCommand } from "../src/tracked-work-command.ts";
import { MAY_START_NOT_READ_EXIT, ORCHESTRATOR_STATES, runTrackedWorkItems } from "../src/tracked-work-items.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { REMOTE_NODE, startFakePlane } from "./support/setup-plane.mts";

const SOCKET = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" };
const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  dns: { name: string }; testInputs: { uplinkUrl: string };
};

/** A member machine's config, whose only way to the host is the connector uplink, with this credential. */
async function member(context: TestContext, uplinkUrl: string, secret: string, progress?: InstallProgress) {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "tracked-work-member-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const config = buildInstallConfig({ role: "member", nodeId: REMOTE_NODE, environment, uplinkUrl });
  for (const [path, value] of [[resolveConfigFilePath(environment), config], [config.connector!.uplink.credentialPath, { nodeId: REMOTE_NODE, secret }]] as const) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  }
  return Object.assign(runner(environment, progress), { environment });
}

const runner = (environment: NodeJS.ProcessEnv, progress?: InstallProgress) => async (...args: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runTrackedWorkCommand(args, { environment, progress, print: line => out.push(line), warn: line => err.push(line) });
  return { code, out, err };
};

/** A real host with one tracked item; its Linear key file is missing, so no read leaves the machine. */
async function hostWithItem(context: TestContext, seed: (store: TrackedWorkStore, itemId: string) => void = () => undefined) {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "tracked-work-host-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const { credentialPath } = resolveHostInstallPaths(environment, REMOTE_NODE);
  const installed = buildHostInstallConfig({ nodeId: REMOTE_NODE, browserOrigin: `https://${recorded.dns.name}`, uplinkHostname: new URL(recorded.testInputs.uplinkUrl).hostname,
    tunnelName: "test", reviewResearchHostNodeId: REMOTE_NODE, environment, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "test-connector" });
  const secret = randomBytes(32).toString("base64url");
  await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE, secret }), { mode: 0o600 });
  const statePath = join(root, "fleet.json");
  const opened = TrackedWorkStore.open(trackedWorkStorePath(statePath));
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return assert.fail();
  const registered = opened.store.register({ projectRef: { connectionId: "linear-work", externalId: "0123456789ab" }, words: "Board", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(registered.kind, "registered");
  if (registered.kind !== "registered") return assert.fail();
  seed(opened.store, registered.itemId);
  opened.store.close();
  const fleet = installed.sidecar.fleet!;
  const linear = { connections: { "linear-work": { tokenPath: join(root, "missing-linear.key"), reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 } } };
  const input = { ...installed, sidecar: { ...installed.sidecar, webBuildDirectory: undefined, port: 0,
    authToken: randomBytes(32).toString("base64url"), linear, fleet: { ...fleet, statePath, uplink: { ...fleet.uplink!, port: 0 } } } };
  const sidecar = await composeSidecar(configSchema.parse(input));
  const configPath = resolveConfigFilePath(environment);
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(configPath, JSON.stringify({ ...input, sidecar: { ...input.sidecar, port: sidecar.address.port } }), { mode: 0o600 });
  context.after(async () => { await sidecar.close(); await rm(root, { recursive: true, force: true }); });
  const cairn = await member(context, `ws://127.0.0.1:${sidecar.connectorUplink!.address().port}`, secret);
  const toPort = (port: number) => writeFile(configPath, JSON.stringify({ ...input, sidecar: { ...input.sidecar, port } }), { mode: 0o600 });
  return { cairn, onHost: runner(environment), toPort, itemId: registered.itemId, storePath: trackedWorkStorePath(statePath) };
}

// Purpose: list reads over the /lane uplink that cairn ask post uses, so a member config with no host token can read.
void test("tracked-work list reads over the lane uplink and list --json returns each tracked item once", SOCKET, async context => {
  const { cairn, itemId } = await hostWithItem(context);
  const listed = await cairn("list", "--json");
  assert.equal(listed.code, 0, listed.err.join("\n"));
  const { items, notice } = JSON.parse(listed.out[0]!) as { items: { itemId: string; status: { word: string } }[]; notice?: string };
  assert.deepEqual(items.map(item => [item.itemId, item.status.word]), [[itemId, "not-read-yet"]]);
  assert.equal(notice, undefined);
  assert.deepEqual((await cairn("list")).out, [`${itemId}  now  not read yet  Board`]);
});

// Purpose: show reports the item's own evidence, including a source that has not been read, in plain and --json text.
void test("tracked-work show prints the item with its source state, and --json carries the same item", SOCKET, async context => {
  const { cairn, itemId } = await hostWithItem(context);
  const shown = await cairn("show", itemId);
  assert.equal(shown.code, 0, shown.err.join("\n"));
  assert.equal(shown.out[0], `${itemId}  not read yet`);
  assert.ok(shown.out.some(line => /^Linear: /u.test(line)), shown.out.join("\n"));
  const parsed = JSON.parse((await cairn("show", itemId, "--json")).out[0]!) as { item: { itemId: string }; sources: { linear: { state: string } } };
  assert.deepEqual([parsed.item.itemId, typeof parsed.sources.linear.state], [itemId, "string"]);
});

// Purpose: an unknown item, register and stray arguments each fail with one short line and change nothing.
void test("tracked-work refuses an unknown item, register and extra arguments", SOCKET, async context => {
  const { cairn, itemId } = await hostWithItem(context);
  assert.deepEqual(await cairn("show", "no-such-item"), { code: 1, out: [], err: ["cairn tracked-work: No tracked item no-such-item"] });
  assert.deepEqual(await cairn("register", "0123456789ab"), { code: 1, out: [], err: ["Register projects with the Track form on the Tracked work page."] });
  for (const args of [["list", "extra"], ["show", "a", "b"], ["list", "--json", "--json"]]) {
    const refused = await cairn(...args);
    assert.deepEqual([refused.code, refused.out], [64, []], args.join(" "));
  }
  assert.deepEqual((await cairn("list")).out, [`${itemId}  now  not read yet  Board`]);
});

void test("tracked-work list scopes a director and shows full or unreadable lists", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  let crews: Record<string, unknown> = {kind: "directed-crews", crews: ["crew-a", "crew-b"]};
  const sample = trackedWorkSamplePage(null);
  const rail = sample.rail.map((entry, index) => ({...entry, ...(index < 3 ? {namedOrchestrator: {name: ["crew-a", "crew-b", "crew-c"][index]!, state: "not-running" as const}} : index === 3 ? {orchestrator: sample.rail[0]!.orchestrator} : {})}));
  const summary = encodeTrackedWorkSummary({...sample, rail, selection: {kind: "none"}});
  if (!summary.ok) assert.fail(summary.detail);
  const plane = await startFakePlane({statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => message.type === "tracked-work.director.request"
      ? [{type: ["tracked-work", "director", "result"].join("."), requestId: message.requestId, result: crews} as ServerMessage]
      : [{type: "tracked-work.summary.snapshot", requestId: message.requestId, version: "1", summary: summary.value}]});
  context.after(plane.close);
  const {environment} = await member(context, plane.endpoint.url, secret);
  let paneChecked = true;
  const readLines = async (...args: string[]) => {
    const output: string[] = [];
    const code = await runTrackedWorkItems(["list", ...args], {environment: {...environment, HERDR_PANE_ID: "w1:p1"}, progress: undefined,
      checkPane: () => Promise.resolve(paneChecked ? undefined : {refusal: "pane-unchecked" as const, cause: "unavailable"}), print: line => output.push(line), warn: line => assert.fail(line)});
    assert.equal(code, 0);
    return output;
  };
  const read = async (...args: string[]) => JSON.parse((await readLines("--json", ...args))[0]!) as {items: RailEntry[]; omitted?: object; notice?: string};
  const filtered = await read();
  assert.deepEqual(filtered.items.map(entry => entry.itemId), rail.slice(0, 2).map(entry => entry.itemId));
  assert.deepEqual(filtered.omitted, {unassigned: 2, assignedToOthers: 1});
  assert.equal((await read("--all")).items.length, 5);
  crews = {kind: "directed-crews", crews: []};
  const empty = await read();
  assert.deepEqual([empty.items.length, empty.omitted], [0, {unassigned: 2, assignedToOthers: 3}]);
  crews = {kind: "error", code: "not-the-director"};
  const other = await read();
  assert.deepEqual([other.items.length, other.notice, other.omitted], [5, undefined, undefined]);
  assert.equal((await readLines()).length, 5);
  crews = {kind: "error", code: "unavailable"};
  const unavailable = await read();
  assert.deepEqual([unavailable.items.length, unavailable.notice], [5, "List is not filtered."]);
  paneChecked = false;
  assert.equal((await read()).notice, "List is not filtered.");
  paneChecked = true;
  await context.test("no director named leaves the command list unchanged", async () => {
    crews = {kind: "error", code: "no-director-named"};
    const answer = await read();
    assert.deepEqual([answer.items.length, answer.notice, answer.omitted], [5, undefined, undefined]);
  });
  await context.test("a pane without an agent leaves the command list unchanged", async () => {
    crews = {kind: "error", code: "pane-not-found"};
    const answer = await read();
    assert.deepEqual([answer.items.length, answer.notice, answer.omitted], [5, undefined, undefined]);
  });
  await context.test("an empty director list prints the omitted counts", async () => {
    crews = {kind: "directed-crews", crews: []};
    assert.deepEqual(await readLines(), ["No projects for your crews.", "Omitted: 2 unassigned, 3 assigned to others."]);
  });
});

void test("a stalled crew request returns the command list with a notice", SOCKET, async context => {
  const timers: {milliseconds: number; controller: AbortController}[] = [];
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    const controller = new AbortController();
    timers.push({milliseconds, controller});
    return controller.signal;
  });
  const secret = randomBytes(32).toString("base64url");
  const summary = encodeTrackedWorkSummary({...trackedWorkSamplePage(null), selection: {kind: "none"}});
  if (!summary.ok) assert.fail(summary.detail);
  const plane = await startFakePlane({statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => {
      if (message.type === "tracked-work.director.request") { timers.at(-1)?.controller.abort(); return []; }
      return [{type: "tracked-work.summary.snapshot", requestId: message.requestId, version: "1", summary: summary.value}];
    }});
  context.after(plane.close);
  const {environment} = await member(context, plane.endpoint.url, secret);
  const output: string[] = [];
  const code = await runTrackedWorkItems(["list", "--json"], {environment: {...environment, HERDR_PANE_ID: "w1:p1"}, progress: undefined,
    checkPane: () => Promise.resolve(undefined), print: line => output.push(line), warn: line => assert.fail(line)});
  assert.equal(code, 0);
  const answer = JSON.parse(output[0]!) as {items: RailEntry[]; notice?: string};
  assert.deepEqual([answer.items.length, answer.notice], [5, "List is not filtered."]);
  assert.ok(timers.at(-1)!.milliseconds < timers[0]!.milliseconds, "the crew request has a shorter deadline than the board");
});

void test("tracked-work list help describes other callers", () => {
  assert.match(CAIRN_COMMANDS.get("tracked-work list")?.[0] ?? "", /others see all/u);
});

// Purpose: a metered lane read and a host that cannot serve lanes each give one plain line, a non-zero exit and no retry.
void test("tracked-work prints one line for a too-soon reply and for a host without lane reads", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const capabilities: string[] = [TRACKED_WORK_SLICES_CAPABILITY];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities,
    trackedWorkReplies: (message: ClientMessage) => [{ type: "error", requestId: message.requestId, code: "too-soon", message: "Too many tracked work reads. Try again shortly." }] });
  context.after(plane.close);
  const steps: string[] = [];
  const cairn = await member(context, plane.endpoint.url, secret, { isTerminal: false, write: text => { steps.push(text); return true; } });
  assert.deepEqual(await cairn("list"), { code: 1, out: [], err: ["cairn tracked-work: Busy, try again shortly"] });
  assert.equal(steps[0], "cairn: Reading tracked work (0s)\n", "the wait shows its step and elapsed time");
  assert.equal(plane.received.filter(message => message.type.startsWith("tracked-work.")).length, 1, "one read, no retry");
  capabilities.length = 0;
  assert.deepEqual(await cairn("show", "item"), { code: 1, out: [], err: ["cairn tracked-work: Host does not support tracked work reads"] });
  assert.equal(plane.received.filter(message => message.type.startsWith("tracked-work.")).length, 1, "no read on an unsupported host");
});

/** The address of a door to the host on `port` that drops its first connection, as a restarting host does. */
async function behindRestart(context: TestContext, port: number): Promise<string> {
  let restarting = true;
  const door = createServer(socket => {
    socket.on("error", () => undefined);
    if (restarting) { restarting = false; socket.destroy(); return; }
    socket.pipe(connect(port, "127.0.0.1").on("error", () => undefined)).pipe(socket);
  });
  await new Promise<void>(listening => door.listen(0, "127.0.0.1", listening));
  context.after(() => door.close());
  return `ws://127.0.0.1:${String((door.address() as AddressInfo).port)}`;
}

/** Runs may-start against a fake host that gives these replies in turn, on a clock the test owns. */
async function mayStart(context: TestContext, replies: readonly object[], args: readonly string[] = [], closeAfterReplies = false, dropsFirst = false) {
  const secret = randomBytes(32).toString("base64url");
  const left = [...replies];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane",
    trackedWorkReplies: (message: ClientMessage) => { const reply = left.shift(); if (closeAfterReplies && left.length === 0) setImmediate(() => plane.closePeers()); return reply === undefined ? [] : [Object.assign(reply, { requestId: message.requestId }) as ServerMessage]; } });
  context.after(plane.close);
  const { environment } = await member(context, dropsFirst ? await behindRestart(context, Number(new URL(plane.endpoint.url).port)) : plane.endpoint.url, secret);
  const out: string[] = [];
  const waits: number[] = [];
  const code = await runTrackedWorkItems(["may-start", "cai-1", ...args], { environment, progress: undefined, print: line => out.push(line), warn: () => undefined },
    { deadline: () => new AbortController().signal, wait: milliseconds => { waits.push(milliseconds); return Promise.resolve(); } });
  return { code, out, waits, asked: plane.received.flatMap(message => (message.type === "tracked-work.may-start.get" ? [message.key] : [])) };
}
const answered = (answer: object) => ({ type: "tracked-work.may-start.result", answer });

// Purpose: each kind has its own words, exits 0 and reaches a script unchanged; only not-read has the other exit code.
void test("tracked-work may-start prints each answer in words and as JSON, and only not-read exits with its own code", SOCKET, async context => {
  for (const [answer, words] of [
    [{ kind: "ready" }, "ready"], [{ kind: "ready", first: { ticket: "CAI-7", title: "Store it" } }, "ready, but CAI-7 comes first (Store it)"],
    [{ kind: "ready", lifted: { id: "lift-1", by: "operator@cairn.invalid" } }, "ready, lifted by operator@cairn.invalid (lift lift-1)"],
    [{ kind: "already-started" }, "already started"], [{ kind: "finished" }, "finished"],
    [{ kind: "waits-for-task", task: "1.1", ticket: "CAI-9", title: "Store it" }, "waits for CAI-9 (Store it)"],
    [{ kind: "waits-for-task", task: "4.12", ticket: null, title: "Decide" }, "waits for task 4.12 (Decide)"],
    [{ kind: "waits-for-event", event: "a vendor reply" }, "waits for: a vendor reply"],
    [{ kind: "waits-for-blocker", blockers: ["CAI-8", "CAI-9"] }, "waits for CAI-8, CAI-9"],
    [{ kind: "not-in-plan", repository: "acme/app", ref: null, file: "openspec/changes/plan/tasks.md" }, "not in the plan: acme/app openspec/changes/plan/tasks.md on the default branch"],
    [{ kind: "no-project" }, "has no project"], [{ kind: "project-not-on-board" }, "project is not on the board"], [{ kind: "project-has-no-plan" }, "project has no plan"],
    [{ kind: "not-read", reason: "Host ran out of time" }, "not read: Host ran out of time"],
  ] as const satisfies readonly (readonly [MayStartAnswer, string])[]) {
    const code = answer.kind === "not-read" ? MAY_START_NOT_READ_EXIT : 0;
    const plain = await mayStart(context, [answered(answer)]);
    assert.deepEqual([plain.code, plain.out, plain.asked], [code, [`CAI-1  ${words}`], ["CAI-1"]]);
    const json = await mayStart(context, [answered(answer)], ["--json"]);
    assert.deepEqual([json.code, JSON.parse(json.out[0]!)], [code, { key: "CAI-1", ...answer }]);
  }
});

// Purpose: a host that cannot answer never gives a kind a script would refuse on, and too-soon gets exactly one more try.
void test("tracked-work may-start asks again once after too-soon, and an older host, an unknown kind and a second too-soon are not read", SOCKET, async context => {
  const tooSoon = () => ({ type: "error", code: "too-soon", message: "Too many reads" });
  const kindOf = (run: Awaited<ReturnType<typeof mayStart>>) => [run.code, (JSON.parse(run.out[0]!) as { kind: string }).kind, run.asked.length, run.waits.length];
  assert.deepEqual(kindOf(await mayStart(context, [tooSoon(), answered({ kind: "ready" })], ["--json"])), [0, "ready", 2, 1]);
  assert.deepEqual(kindOf(await mayStart(context, [tooSoon(), tooSoon(), answered({ kind: "ready" })], ["--json"])), [MAY_START_NOT_READ_EXIT, "not-read", 2, 1]);
  assert.deepEqual(kindOf(await mayStart(context, [{ type: "error", code: "unknown-message-type", message: "Unknown message type" }], ["--json"])), [MAY_START_NOT_READ_EXIT, "not-read", 1, 0]);
  // The deadline never passes here: the host sends the unknown kind and then closes, so the command has read it before it gives up.
  assert.deepEqual(kindOf(await mayStart(context, [answered({ kind: "added-later" })], ["--json"], true)), [MAY_START_NOT_READ_EXIT, "not-read", 1, 0]);
});

// Purpose: a host that restarts for a few seconds costs a wait, not the answer, as in the MCP tool.
void test("tracked-work may-start connects again when the host drops its first connection", SOCKET, async context => {
  const run = await mayStart(context, [answered({ kind: "ready" })], ["--json"], false, true);
  assert.deepEqual([run.code, run.out, run.asked, run.waits.length], [0, ['{"key":"CAI-1","kind":"ready"}'], ["CAI-1"], 1]);
});

// Purpose: a JSON error quotes the text it could not parse, and this file holds the machine's secret.
void test("tracked-work may-start prints nothing from a damaged credential file", SOCKET, async context => {
  const cairn = await member(context, "ws://127.0.0.1:1", "unused");
  const config = JSON.parse(await readFile(resolveConfigFilePath(cairn.environment), "utf8")) as { connector: { uplink: { credentialPath: string } } };
  await writeFile(config.connector.uplink.credentialPath, "made-up text that is not JSON", { mode: 0o600 });
  assert.deepEqual(await cairn("may-start", "CAI-1", "--json"), { code: MAY_START_NOT_READ_EXIT, out: ['{"key":"CAI-1","kind":"not-read","reason":"Cannot reach the host"}'], err: ["cairn tracked-work: Could not load the Cairn connection"] });
});

// Purpose: a member's question crosses the real lane uplink and router to the host's handler.
void test("tracked-work may-start reaches a real host over the lane uplink, and refuses a word that is no ticket key", SOCKET, async context => {
  const { cairn } = await hostWithItem(context);
  const asked = await cairn("may-start", "CAI-1", "--json");
  assert.deepEqual([asked.code, asked.out], [MAY_START_NOT_READ_EXIT, ['{"key":"CAI-1","kind":"not-read","reason":"Linear teams are not read yet"}']], asked.err.join("\n"));
  assert.equal((await cairn("may-start", "not a key")).code, 64);
});

/** Runs pr-read against a fake host that gives these replies in turn, on a clock the test owns. */
async function pullRequestRead(context: TestContext, replies: readonly object[], args: readonly string[] = [], progress?: InstallProgress) {
  const secret = randomBytes(32).toString("base64url");
  const left = [...replies];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane",
    trackedWorkReplies: (message: ClientMessage) => {
      const reply = left.shift();
      return reply === undefined ? [] : [Object.assign(reply, { requestId: message.requestId }) as ServerMessage];
    } });
  context.after(plane.close);
  const { environment } = await member(context, plane.endpoint.url, secret);
  const out: string[] = [];
  const waits: number[] = [];
  const code = await runTrackedWorkItems(["pr-read", "Acme/App#42", ...args], { environment, progress, print: line => out.push(line), warn: () => undefined },
    { deadline: () => new AbortController().signal, wait: milliseconds => { waits.push(milliseconds); return Promise.resolve(); } });
  const asked = plane.received.flatMap(message => (message.type === "tracked-work.pull-request.get" ? [[message.repository, message.number]] : []));
  return { code, out, waits, asked };
}
const pullAnswered = (answer: PullRequestReadAnswer) => ({ type: "tracked-work.pull-request.result", answer });

void test("tracked-work pr-read prints the fresh reading, unread reasons, missing review branch, changed notice and JSON matching the tool", SOCKET, async context => {
  const stamp = "2026-12-28T00:01:00.000Z";
  const head = "a".repeat(40);
  const other = "b".repeat(40);
  const reading: PullRequestReadAnswer = {
    kind: "reading",
    commit: head,
    branch: "main",
    headReadAt: stamp,
    verifiedAt: stamp,
    required: { kind: "read", value: [{ name: "ci-result", app: null, sources: ["rule"] }], readAt: stamp },
    checks: { kind: "read", value: { answer: "failed", checks: [{ name: "ci-result", app: null, answer: "failed", reason: "job failed" }] }, readAt: stamp },
    review: { kind: "read", value: { kind: "round", round: { number: 1, result: "SHIP", commit: head, at: stamp, worst: "none", touches: [], targetBranch: null } }, readAt: stamp },
    ticket: { kind: "not-read", reason: "Membership of board was not read" },
    mayMerge: { answer: "waits", ruleVersion: 5, watchingOnly: true, factsAt: stamp, note: "Watching only.",
      scope: { riskLevel: { state: "observed", value: "quick" }, panelTier: { state: "observed", value: "quick" }, roundsRun: { state: "observed", value: 1 },
        reviewServiceVersion: { state: "unavailable" }, tools: [], excludedChecks: [], excludedPaths: [], assumptions: [], notProven: [] }, packets: [],
      reviewNeed: { required: "quick", status: "answered", reasons: ["very-low-score"], achieved: "full", creditedBasis: other },
      reasons: [{ kind: "required-check", missing: "ci-result failed", owner: "pull-request-agent" }], declaredWrong: [], declinedHolds: [] },
  };
  const plain = await pullRequestRead(context, [pullAnswered(reading)]);
  assert.equal(plain.code, 0);
  assert.deepEqual(plain.asked, [["acme/app", 42]]);
  const text = plain.out.join("\n");
  assert.match(text, /acme\/app#42 {2}commit a{40} -> main/u);
  assert.match(text, /ci-result: failed \(job failed\)/u);
  assert.ok(text.includes(PULL_REQUEST_REVIEW_NO_TARGET_BRANCH), text);
  assert.match(text, /Ticket: not read \(Membership of board was not read\)/u);
  assert.match(text, /Merge readiness: waits.*\n {2}Review required: quick \(answered\)\n {4}very-low-score\n {2}Review achieved: full\n {2}Review credited from: b{40}\n {2}ci-result failed \(pull request agent\)\nWatching only\.\n {2}Scope: risk=quick, panel=quick, rounds=1, notProven=0/u);
  const inconclusivePlain = await pullRequestRead(context, [pullAnswered({ ...reading, mayMerge: { ...reading.mayMerge, answer: "inconclusive" },
    checks: { kind: "read", readAt: stamp, value: { answer: "conflict", checks: [{ name: "ci-result", app: null, answer: "timed_out" }] } } })]);
  assert.match(inconclusivePlain.out.join("\n"), /Required checks: merge conflict .*\n {2}ci-result: timed_out\n[\s\S]*Merge readiness: inconclusive /u);
  assert.equal(plain.out.at(-1), PULL_REQUEST_READ_NOTICE);
  const json = await pullRequestRead(context, [pullAnswered(reading)], ["--json"]);
  assert.deepEqual([json.code, JSON.parse(json.out[0]!)], [0, pullRequestReadPayload("acme/app", 42, reading)]);
  assert.deepEqual((JSON.parse(json.out[0]!) as { mayMerge?: unknown }).mayMerge, reading.mayMerge);
  const movedTicket: PullRequestReadAnswer = {
    ...reading,
    ticket: {
      kind: "read",
      readAt: stamp,
      value: {
        kind: "linked",
        link: { key: "OLD-1", readAt: stamp },
        state: { kind: "read", readAt: stamp, value: { key: "CAI-1", title: "Moved ticket", status: { name: "In Progress", category: "started" }, project: null, updatedAt: stamp } },
      },
    },
  };
  const movedTicketPlain = await pullRequestRead(context, [pullAnswered(movedTicket)]);
  assert.equal(movedTicketPlain.code, 0);
  assert.match(movedTicketPlain.out.join("\n"), /Ticket: CAI-1 \(linked as OLD-1\) In Progress \(started\), Moved ticket/u);
  const changed: PullRequestReadAnswer = { kind: "changed", firstCommit: head, lastCommit: other, firstBranch: "main", lastBranch: "release" };
  const movedPlain = await pullRequestRead(context, [pullAnswered(changed)]);
  assert.equal(movedPlain.code, MAY_START_NOT_READ_EXIT);
  assert.match(movedPlain.out[0]!, /Changed, ask again: head commit moved from aaaaaaa to bbbbbbb and target branch moved from main to release\./u);
  assert.equal(movedPlain.out.at(-1), PULL_REQUEST_READ_NOTICE);
  const movedJson = await pullRequestRead(context, [pullAnswered(changed)], ["--json"]);
  assert.deepEqual([movedJson.code, JSON.parse(movedJson.out[0]!)], [MAY_START_NOT_READ_EXIT, pullRequestReadPayload("acme/app", 42, changed)]);
  assert.equal((JSON.parse(movedJson.out[0]!) as { message: string }).message, PULL_REQUEST_READ_CHANGED);

  type CheckValue = Extract<Extract<PullRequestReadAnswer, { kind: "reading" }>["checks"], { kind: "read" }>["value"];
  const kinds: readonly (readonly [string, CheckValue, RegExp, RegExp?])[] = [
    ["conflict", { answer: "conflict" }, /Required checks: merge conflict \(/u],
    ["nothing-required", { answer: "nothing-required" }, /Required checks: none required \(/u],
    ["nothing-required in queue", { answer: "nothing-required", inQueue: true }, /Required checks: none required, in the merge queue \(/u],
    ["nothing-required with unknown mergeability", { answer: "nothing-required", conflictUnknown: true }, /Required checks: none required, mergeability unknown \(/u],
    ["passed in queue", { answer: "passed", inQueue: true, checks: [{ name: "ci-result", app: 15368, answer: "passed", checkRun: 12, workflowRun: 3 }] },
      /Required checks: passed, in the merge queue \(/u, / {2}ci-result: passed \(app 15368\)/u],
    ["from-queue", { answer: "from-queue", checks: [{ name: "ci-result", app: 15368, answer: "from-queue" }] },
      /Required checks: comes from the merge queue \(/u, / {2}ci-result: comes from the merge queue \(app 15368\)/u],
    ["from-queue in queue", { answer: "from-queue", inQueue: true, checks: [{ name: "ci-result", app: 15368, answer: "from-queue" }] },
      /Required checks: comes from the merge queue, in the merge queue \(/u],
    ["running unknown", { answer: "running", checks: [{ name: "ci-result", app: 15368, answer: "running", reason: "mergeable-unknown", checkRun: 12, workflowRun: 3 }] },
      /Required checks: running \(/u, / {2}ci-result: running \(app 15368\) \(mergeable-unknown\)/u],
    ["missing", { answer: "missing", checks: [{ name: "ci-result", app: 15368, answer: "missing" }] },
      /Required checks: missing \(/u, / {2}ci-result: missing \(app 15368\)/u],
    ["not-read", { answer: "not-read", checks: [{ name: "ci-result", app: 15368, answer: "not-read", reason: "only-on-merge-commit" }] },
      /Required checks: not-read \(/u, / {2}ci-result: not-read \(app 15368\) \(only-on-merge-commit\)/u],
    ["skipped", { answer: "skipped", checks: [{ name: "ci-result", app: 15368, answer: "skipped" }] },
      /Required checks: skipped \(/u, / {2}ci-result: skipped \(app 15368\)/u],
    ["neutral", { answer: "neutral", checks: [{ name: "ci-result", app: 15368, answer: "neutral" }] },
      /Required checks: neutral \(/u, / {2}ci-result: neutral \(app 15368\)/u],
  ];
  for (const [label, checksValue, firstLine, checkLine] of kinds) {
    const sample: PullRequestReadAnswer = { ...reading, checks: { kind: "read", value: checksValue, readAt: stamp } };
    const printed = await pullRequestRead(context, [pullAnswered(sample)]);
    assert.equal(printed.code, 0, label);
    assert.match(printed.out[1]!, firstLine, label);
    if (checkLine !== undefined) assert.match(printed.out[2]!, checkLine, label);
  }
});

void test("tracked-work pr-read translates quota limits without retrying, stops on abort during retry pause, reports connection failures and reaches a real host", SOCKET, async context => {
  const steps: string[] = [];
  const budget = await pullRequestRead(context, [pullAnswered({ kind: "not-read", reason: "points-budget" })], [],
    { isTerminal: false, write: text => { steps.push(text); } });
  assert.deepEqual([budget.code, budget.asked.length, budget.waits.length], [MAY_START_NOT_READ_EXIT, 1, 0]);
  assert.equal(budget.out[0], `acme/app#42  not read: ${PULL_REQUEST_POINTS_BUDGET_TEXT}`);
  assert.equal(budget.out.at(-1), PULL_REQUEST_READ_NOTICE);
  assert.equal(steps[0], "cairn: Reading the pull request (0s)\n");
  for (const code of ["rate-limited", "rate-limited-sent", "request-budget"] as const) {
    const limited = await pullRequestRead(context, [pullAnswered({ kind: "not-read", reason: code })], ["--json"]);
    assert.deepEqual([limited.code, limited.asked.length, limited.waits.length], [MAY_START_NOT_READ_EXIT, 1, 0], code);
    assert.deepEqual(JSON.parse(limited.out[0]!), pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: PULL_REQUEST_GITHUB_LIMIT_TEXT }), code);
  }
  // Abort during the 4s pause after too-soon sends no second request.
  const secret = randomBytes(32).toString("base64url");
  const pausePlane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane",
    trackedWorkReplies: (message: ClientMessage) => [{ type: "error", requestId: message.requestId, code: "too-soon", message: "Busy" }] });
  context.after(pausePlane.close);
  const pauseMember = await member(context, pausePlane.endpoint.url, secret);
  const pauseOut: string[] = [];
  const abortController = new AbortController();
  const pauseCode = await runTrackedWorkItems(["pr-read", "acme/app#42", "--json"], { environment: pauseMember.environment, progress: undefined, print: line => pauseOut.push(line), warn: () => undefined },
    { deadline: () => abortController.signal, wait: () => { abortController.abort(); return Promise.resolve(); } });
  assert.equal(pauseCode, MAY_START_NOT_READ_EXIT);
  assert.deepEqual(JSON.parse(pauseOut[0]!), pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: "No answer in time" }));
  assert.equal(pausePlane.received.filter(message => message.type === "tracked-work.pull-request.get").length, 1);

  // Connection failures match the MCP tool: not-configured, refused, unreachable.
  const broken = await member(context, "ws://127.0.0.1:1", "unused");
  const brokenConfig = JSON.parse(await readFile(resolveConfigFilePath(broken.environment), "utf8")) as { connector: { uplink: { credentialPath: string } } };
  await writeFile(brokenConfig.connector.uplink.credentialPath, "not-json", { mode: 0o600 });
  const notConfigured = await broken("pr-read", "acme/app#42", "--json");
  assert.deepEqual([notConfigured.code, JSON.parse(notConfigured.out[0]!)], [MAY_START_NOT_READ_EXIT, pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: pullRequestConnectReason("not-configured") })]);
  const refusedPlane = await startFakePlane({ statuses: [], protocols: machineSubprotocols("e".repeat(43)), path: "/lane", unauthorized: () => true });
  context.after(refusedPlane.close);
  const refusedMember = await member(context, refusedPlane.endpoint.url, "w".repeat(43));
  const refusedOut: string[] = [];
  const refusedCode = await runTrackedWorkItems(["pr-read", "acme/app#42", "--json"], { environment: refusedMember.environment, progress: undefined, print: line => refusedOut.push(line), warn: () => undefined },
    { deadline: () => new AbortController().signal, wait: () => Promise.resolve() });
  assert.deepEqual([refusedCode, JSON.parse(refusedOut[0]!)], [MAY_START_NOT_READ_EXIT, pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: pullRequestConnectReason("refused") })]);
  const unreachableMember = await member(context, "ws://127.0.0.1:1", "w".repeat(43));
  const unreachableOut: string[] = [];
  const unreachableCode = await runTrackedWorkItems(["pr-read", "acme/app#42", "--json"], { environment: unreachableMember.environment, progress: undefined, print: line => unreachableOut.push(line), warn: () => undefined },
    { deadline: () => new AbortController().signal, wait: () => Promise.resolve() });
  assert.deepEqual([unreachableCode, JSON.parse(unreachableOut[0]!)], [MAY_START_NOT_READ_EXIT, pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: pullRequestConnectReason("host-unreachable") })]);

  const { cairn } = await hostWithItem(context);
  const live = await cairn("pr-read", "acme/app#42", "--json");
  assert.equal(live.code, MAY_START_NOT_READ_EXIT, live.err.join("\n"));
  assert.deepEqual(JSON.parse(live.out[0]!), pullRequestReadPayload("acme/app", 42, { kind: "not-read", reason: PULL_REQUEST_REPOSITORY_NOT_CONNECTED }));
  assert.equal((await cairn("pr-read", "not-a-pr")).code, 64);
});

const HOSTILE = "\u001b[2J\u009b31m\u202e\u{e0041}\u2028end";
const HOSTILE_ESCAPED = "\\u001b[2J\\u009b31m\\u202e\\udb40\\udc41\\u2028end";
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** The sample tracker project as a summary, with a hostile string in every field the CLI prints. */
function hostileSummary(orchestrator: Partial<RailEntry> = {}, keel: SummaryDetail["keel"] = null, readyTickets?: SummaryDetail["readyTickets"]): string {
  const page = trackedWorkSamplePage("tracker");
  if (page.selection.kind !== "project") return assert.fail("no sample project");
  const { pullRequests, keelNotes, members, ...rest } = page.selection.detail;
  const entry = page.rail[0];
  const first = members?.[0];
  if (entry === undefined || entry.project === null || entry.orchestrator === null || first === undefined || rest.nextStep === null) return assert.fail("the sample project changed");
  assert.ok(pullRequests.length > 0 && keelNotes !== undefined);
  const detail = { ...rest, keel, readyTickets, nextStep: { ...rest.nextStep, identifier: HOSTILE },
    members: [{ ...first, identifier: HOSTILE, title: HOSTILE, workflowStateName: HOSTILE, classChanges: { earlier: 0, unreadableComments: 1,
      records: [{ record: "matched" as const, changedAt: "2026-12-07T01:44:33.544Z", from: "standard", to: "judgment", actor: HOSTILE, reason: HOSTILE }] } }], notes: [], keelNotes: { notInKeel: 0 },
    completed: { count: 0, list: { rows: 0, revision: "A".repeat(22) }, latest: null }, pullRequests: { distinct: 0, list: { rows: 0, revision: "B".repeat(22) } } };
  const rail = [{ ...entry, tier: HOSTILE, project: { ...entry.project, name: HOSTILE }, status: { word: "blocked" as const, reason: HOSTILE },
    orchestrator: { ...entry.orchestrator, name: HOSTILE, node: HOSTILE }, ...orchestrator }];
  const encoded = encodeTrackedWorkSummary({ ...page, rail, selection: { kind: "project", detail } });
  return encoded.ok ? encoded.value : assert.fail(encoded.detail);
}

// Purpose: show names each owner the host may not read on a line of its own, as the page does.
void test("tracked-work show prints one line for each owner without access", SOCKET, async context => {
  const page = trackedWorkSamplePage("tracker");
  if (page.selection.kind !== "project") return assert.fail("no sample project");
  const encoded = encodeTrackedWorkSummary({ ...page, selection: { kind: "project", detail: { ...page.selection.detail, noAccess: ["acme", "example-org"], notes: [], keelNotes: { notInKeel: 0 },
    completed: { count: 0, list: { rows: 0, revision: "A".repeat(22) }, latest: null }, pullRequests: { distinct: 0, list: { rows: 0, revision: "B".repeat(22) } } } } });
  if (!encoded.ok) return assert.fail(encoded.detail);
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: encoded.value }] });
  context.after(plane.close);
  const shown = await (await member(context, plane.endpoint.url, secret))("show", page.rail[0]!.itemId);
  assert.deepEqual(shown.out.filter(line => line.startsWith("No access")), ["No access to acme on GitHub", "No access to example-org on GitHub"], shown.err.join("\n"));
});

void test("tracked-work show prints a failed plan read", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const page = trackedWorkSamplePage("tracker");
  if (page.selection.kind !== "project") return assert.fail("no sample project");
  const failedReads = [{ read: "keel" as const, subject: "example-plan", failure: "keel-rejected:duplicate-ticket" }];
  const workflow = { statuses: [], problems: [{ kind: "status" as const, text: "Missing status" }, { kind: "read" as const, text: "Workflow not read" }, { kind: "access" as const, owner: "example", text: "Duplicate access" }] };
  const encoded = encodeTrackedWorkSummary({ ...page, selection: { kind: "project", detail: { ...page.selection.detail, failedReads, workflow, noAccess: ["example"], notes: [], keelNotes: { notInKeel: 0 },
    completed: { count: 0, list: { rows: 0, revision: "A".repeat(22) }, latest: null }, pullRequests: { distinct: 0, list: { rows: 0, revision: "B".repeat(22) } } } } });
  if (!encoded.ok) return assert.fail(encoded.detail);
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: encoded.value }] });
  context.after(plane.close);
  const shown = await (await member(context, plane.endpoint.url, secret))("show", page.rail[0]!.itemId);
  assert.ok(shown.out.includes("Keel example-plan not read: keel-rejected:duplicate-ticket"), shown.err.join("\n"));
  assert.ok(shown.out.includes("Missing status"));
  assert.ok(shown.out.includes("Workflow not read"));
  assert.ok(!shown.out.includes("Duplicate access"));
});

/** `show` ends with its second read; a fake host that only has a summary makes that line say it was not read. */
const itemLines = (out: readonly string[]) => out.filter(line => !line.startsWith("Next steps and stops:"));

const TOKEN_ROW = { repository: "owner/repo", number: 7, mergedAt: "2026-12-25T18:06:00.000Z", rounds: 2, counted: 8, uncounted: 1, withoutPool: 0, newInput: 1500, cachedInput: 20, output: 3, gap: null };

// Purpose: the pull requests behind the review tokens are one request of their own, with the number left out.
void test("tracked-work review-tokens prints each merged pull request and how many are left out, plain and --json", SOCKET, async context => {
  let list = { readAt: "2026-12-25T19:00:00.000Z", rows: [TOKEN_ROW], leftOut: 3, mergesNotRead: true };
  const secret = randomBytes(32).toString("base64url");
  const asked: unknown[] = [];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => { asked.push("request" in message ? message.request : message.type); return [{ type: "tracked-work.slice.snapshot", requestId: message.requestId, slice: JSON.stringify(list) }]; } });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  assert.deepEqual(await cairn("review-tokens"), { code: 0, err: [], out: ["Dec 25, 1:06 PM ET  owner/repo#7  at least 1.5k new, at least 20 cached, at least 3 out (8 of 9 seat runs)", "3 more left out", "Some merges could not be read"] });
  assert.deepEqual(JSON.parse((await cairn("review-tokens", "--json")).out[0]!), list);
  const none = "No merged pull request seen in the last 7 days.";
  for (const [mergesNotRead, out] of [[true, [none, "Some merges could not be read"]], [false, [none]]] as const) {
    list = { ...list, rows: [], leftOut: 0, mergesNotRead };
    assert.deepEqual((await cairn("review-tokens")).out, out);
  }
  assert.deepEqual(asked, Array(4).fill('{"list":"review-tokens"}'));
});

// Purpose: show prints one line for each open pull request's last review round, in the words the page shows.
void test("tracked-work show prints one line for each open pull request's last review round", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const decoded = decodeTrackedWorkSummary(hostileSummary());
  if (!decoded.ok || decoded.value.selection.kind !== "project") return assert.fail("no sample summary");
  const { detail } = decoded.value.selection;
  const prRef = { connectionId: "github", externalId: "trig-point/cairn#12" };
  const pull = { prRef, name: prRef.externalId, url: null, state: "open" as const, draft: false, checks: "none" as const, reviewRound: "Round 1: HOLD, not the current commit" };
  const encoded = encodeTrackedWorkSummary({ ...decoded.value, selection: { kind: "project", detail: { ...detail,
    members: [{ ...detail.members![0]!, pullRequests: [pull] }], openPullRequests: [{ name: prRef.externalId, reviewRound: "Round 1: HOLD, current commit unknown" }, { name: "trig-point/cairn#13", reviewRound: "No review yet" }] } } });
  if (!encoded.ok) return assert.fail(encoded.detail);
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: encoded.value }] });
  context.after(plane.close);
  const { out } = await (await member(context, plane.endpoint.url, secret))("show", "tracker");
  assert.deepEqual(out.filter(line => line.startsWith("trig-point/")), ["trig-point/cairn#12  Round 1: HOLD, not the current commit", "trig-point/cairn#13  No review yet"]);
});

// Purpose: show ends with the number above the page's projects and its reasons, and --json carries its values.
void test("tracked-work show prints how long pull requests took to merge and why some are left out, plain and --json", SOCKET, async context => {
  const numbers = { openToMerge: { state: "measured", medianMs: 2_880_000, slowestTenthMs: 10_800_000, measured: 41, total: 46, noOpeningTime: 5, timesNotKnown: 0, noAccess: 0, notRead: 0, incomplete: false, oldestReadAt: "2026-12-25T18:06:00.000Z" },
    reviewTokens: { state: "too-few", measured: 4, total: 5, repositoryNotKnown: 0, noRound: 1, noCounts: 0, noPool: 0, notRead: 0, runsCounted: 9, runs: 9, unnamedRounds: 0, mergeNoAccess: 0, mergeNotRead: 0, incomplete: false, readAt: "2026-12-25T18:06:00.000Z" } };
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: JSON.stringify({ ...JSON.parse(hostileSummary()) as object, numbers }) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  assert.deepEqual(itemLines((await cairn("show", "tracker")).out).slice(-4), ["Opening to merge: 48 min median, 3 h slowest tenth (41 of 46)",
    "  Last 7 days, pull requests linked to a ticket. Left out: 5 with no opening time. Oldest read Dec 25, 1:06 PM ET",
    "Review tokens: too few to tell (4 of 5)", "  Last 7 days, merged pull requests linked to a ticket. Left out: 1 with no review round. Counted 9 of 9 seat runs. Not counted: the judge, Claude's cache writes, seats without a meter. Read Dec 25, 1:06 PM ET"]);
  const parsed = JSON.parse((await cairn("show", "tracker", "--json")).out[0]!) as { numbers: object };
  assert.deepEqual(parsed.numbers, numbers);
});

// Purpose: a collaborator-edited Linear or GitHub title cannot steer the terminal, split a printed row, or break the JSON text.
void test("tracked-work escapes control, format and line-separator characters in every printed field, plain and --json", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary() }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  const listed = await cairn("list");
  assert.deepEqual(listed.out, [`tracker  ${HOSTILE_ESCAPED}  blocked: ${HOSTILE_ESCAPED}  ${HOSTILE_ESCAPED}`]);
  const shown = await cairn("show", "tracker");
  assert.equal(itemLines(shown.out).length, 9, shown.out.join("\n"));
  assert.ok(shown.out.every(line => !UNPRINTABLE.test(line)), "a printed line holds a raw control or separator character");
  assert.ok(shown.out.join("\n").includes(`Members shown: 1\n  ${HOSTILE_ESCAPED}  ${HOSTILE_ESCAPED}`));
  for (const args of [["list", "--json"], ["show", "tracker", "--json"]]) {
    const json = await cairn(...args);
    assert.equal(json.out.length, 1);
    assert.ok(!UNPRINTABLE.test(json.out[0]!), `${args.join(" ")} printed a raw control or separator character`);
    const parsed = JSON.parse(json.out[0]!) as { item?: { tier: string }; items?: { tier: string; project: { name: string } }[];
      detail?: { members: { title: string; classChanges: { records: { actor: string; reason: string }[] } }[] } };
    const item = parsed.item ?? parsed.items?.[0];
    assert.deepEqual([item?.tier, parsed.items?.[0]?.project.name ?? parsed.detail?.members[0]?.title], [HOSTILE, HOSTILE], "the escapes do not decode to the original text");
    const history = parsed.detail?.members[0]?.classChanges.records[0];
    if (parsed.detail !== undefined) assert.deepEqual([history?.actor, history?.reason], [HOSTILE, HOSTILE], "show --json carries the class history");
  }
});

// Purpose: show names the operator's stored orchestrator on one escaped line, and never prints the lanes' guess as that choice.
void test("CAI-5428: tracked-work show prints the stored orchestrator and its state on one escaped line, and marks the lanes' guess", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  let rail: Partial<RailEntry> = {};
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary(rail) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  const line = async (next: Partial<RailEntry>) => {
    rail = next;
    return (await cairn("show", "tracker")).out.filter(text => text.startsWith("Orchestrator:"));
  };
  const named = (state: NonNullable<RailEntry["namedOrchestrator"]>["state"], name = "providers-orch") => line({ orchestrator: null, namedOrchestrator: { name, state } });
  assert.deepEqual(await line({ orchestrator: { agentId: "a1", name: "boss", node: "mini" } }), ["Orchestrator: boss on mini (from lanes)"]);
  assert.deepEqual(await line({ orchestrator: { agentId: "a1", name: "boss", node: "mini" }, namedOrchestrator: { name: "boss", state: "running" } }), ["Orchestrator: boss on mini"]);
  assert.deepEqual([await named("not-running"), await named("ambiguous"), await named("unknown"), await named("not-running", HOSTILE)].flat(), [
    "Orchestrator: providers-orch, not running", "Orchestrator: providers-orch, more than one running",
    "Orchestrator: providers-orch, status unknown", `Orchestrator: ${HOSTILE_ESCAPED}, not running`,
  ]);
  assert.deepEqual(await line({ orchestrator: null }), ["Orchestrator: none"]);
});

// Purpose: an agent reading show sees which tasks nobody may start and why, one escaped line each.
void test("CAI-6069: tracked-work show prints one escaped line for each waiting task that waits for an event", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const row = (task: string, state: "waiting" | "in-flight" | "ready", waitsFor?: string) =>
    ({ task, section: 1, wave: 1, line: task, title: task, flag: null, complexity: null, dependsOn: [], state, ticket: null, ...(waitsFor === undefined ? {} : { waitsFor }) });
  const tasks = [row("1.1", "waiting", "three green nights"), row("1.2", "in-flight", "a vendor reply"), row("1.3", "waiting"), row("1.4", "waiting", HOSTILE), row("1.5", "ready")];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary({}, { sections: [], tasks, criticalPath: [], openCriticalPath: [] }) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  assert.deepEqual((await cairn("show", "tracker")).out.filter(line => line.includes("Waits for")), ["Task 1.1  Waits for: three green nights", `Task 1.4  Waits for: ${HOSTILE_ESCAPED}`]);
});

// Purpose: an agent reading show learns that a ticket is unknown, and why, rather than that its task waits.
void test("tracked-work show prints each task whose ticket was not read or not found, and the tasks after it, also as JSON", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  type Task = NonNullable<SummaryDetail["keel"]>["tasks"][number];
  const row = (task: string, state: Task["state"], more: Partial<Task> = {}): Task =>
    ({ task, section: 1, wave: 1, line: task, title: task, flag: null, complexity: null, dependsOn: [], state, ...more });
  const external = (identifier: string) => ({ where: "external", identifier }) as const;
  const tasks = [row("1.1", "not-read", { ticket: external("PER-1"), notRead: "hourly-limit", waitsFor: "a vendor reply" }), row("1.2", "not-found", { ticket: external(HOSTILE) }), row("1.3", "not-read", { notRead: "project-not-read" }),
    row("1.4", "waiting", { afterUnread: [{ ticket: "PER-1", state: "not-read" }, { ticket: HOSTILE, state: "not-found" }] }), row("1.5", "ready")];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary({}, { sections: [], tasks, criticalPath: [], openCriticalPath: [] }) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  assert.deepEqual((await cairn("show", "tracker")).out.filter(line => line.startsWith("Task ")), [
    "Task 1.1  Waits for: a vendor reply", "Task 1.1  PER-1  Not read: Linear's hourly limit reached", `Task 1.2  ${HOSTILE_ESCAPED}  Not found`, "Task 1.3  Not read: project not read",
    `Task 1.4  After PER-1 (not read), ${HOSTILE_ESCAPED} (not found)`,
  ]);
  const { detail } = JSON.parse((await cairn("show", "tracker", "--json")).out[0]!) as { detail: SummaryDetail };
  assert.deepEqual(detail.keel?.tasks.map(({ state, notRead, afterUnread }) => [state, notRead, afterUnread?.length]),
    [["not-read", "hourly-limit", undefined], ["not-found", undefined, undefined], ["not-read", "project-not-read", undefined], ["waiting", undefined, 2], ["ready", undefined, undefined]]);
});

// Purpose: the command names the tickets, times, reasons and machines that the page shows, and --json carries them as data.
void test("tracked-work show prints the project's waits and each ticket's time or reason, plain and --json", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const readyWaits = { waiting: 1, longestSince: "2026-12-24T12:00:00.000Z", cannotTell: 1, notConnected: ["mini"], judged: "yes" as const };
  const issueRef = { connectionId: "linear", externalId: "id-1" };
  const readyTickets = [{ issueRef, identifier: "CAI-1", task: "1.1", since: "2026-12-24T12:00:00.000Z" }, { issueRef, identifier: HOSTILE, task: null, reason: "lanes-not-read" as const }];
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary({ readyWaits }, null, readyTickets) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  const { out } = await cairn("show", "tracker");
  const first = out.findIndex(line => line.includes("ready, no lane"));
  assert.deepEqual(out.slice(first, first + 5), ["1 ready, no lane, oldest seen Dec 24, 7:00 AM ET", "Cannot tell if waiting: 1 ticket",
    "  CAI-1  Ready, no lane, seen since Dec 24, 7:00 AM ET", `  ${HOSTILE_ESCAPED}  Cannot tell if waiting: lanes not read`, "mini not connected"]);
  const parsed = JSON.parse((await cairn("show", "tracker", "--json")).out[0]!) as { item: object; detail: object };
  assert.deepEqual([Reflect.get(parsed.item, "readyWaits"), Reflect.get(parsed.detail, "readyTickets")], [readyWaits, readyTickets]);
});

// Purpose: list and show say why nothing moves, whom it needs and which machines were not seen, on one escaped line.
void test("tracked-work prints a Blocked project's reason, its need-you count and the machines not connected, and a count on Not started", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  let status: RailEntry["status"] = { word: "not-started" };
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary({ status }) }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  const cases: readonly [RailEntry["status"], string][] = [
    [{ word: "blocked", reason: "Waits for CAI-50" }, "blocked: Waits for CAI-50"],
    [{ word: "blocked", reason: "Waiting on you, and on CAI-50", needYou: 1, notConnected: ["laptop", HOSTILE] }, `blocked: Waiting on you, and on CAI-50 (1 need you, laptop, ${HOSTILE_ESCAPED} not connected)`],
    [{ word: "not-started", needYou: 2 }, "not started (2 need you)"],
    [{ word: "not-started" }, "not started"],
    [{ word: "idle", reason: "No active lane or open PR", blocked: 2, needYou: 1, notConnected: ["laptop", HOSTILE] }, `idle: No active lane or open PR (2 blocked, 1 need you, laptop, ${HOSTILE_ESCAPED} not connected)`],
    [{ word: "idle", reason: "In review with no lane or open PR" }, "idle: In review with no lane or open PR"],
    [{ word: "ready-to-deploy", needYou: 1 }, "ready to deploy (1 need you)"],
    [{ word: "ready-to-deploy" }, "ready to deploy"],
  ];
  for (const [next, expected] of cases) {
    status = next;
    assert.equal((await cairn("show", "tracker")).out[0], `tracker  ${expected}`);
    assert.equal((await cairn("list")).out[0], `tracker  ${HOSTILE_ESCAPED}  ${expected}  ${HOSTILE_ESCAPED}`);
  }
});

// Purpose: a state added later cannot print without its own words.
void test("CAI-5428: the orchestrator state table holds exactly these words", () => {
  assert.deepEqual(ORCHESTRATOR_STATES, { ambiguous: "more than one running", unknown: "status unknown", "not-running": "not running" });
});

// Purpose: show says why a ticket is next, or why none is, in the page's words.
void test("tracked-work show prints why the next step is next, or why none is", SOCKET, async context => {
  const page = trackedWorkSamplePage("tracker");
  if (page.selection.kind !== "project" || page.selection.detail.nextStep === null) return assert.fail("no sample project");
  const { detail } = page.selection;
  const { nextStep } = page.selection.detail;
  const summaryOf = (more: Partial<SummaryDetail>) => {
    const encoded = encodeTrackedWorkSummary({ ...page, selection: { kind: "project", detail: { ...detail, ...more, notes: [], keelNotes: { notInKeel: 0 },
      completed: { count: 0, list: { rows: 0, revision: "A".repeat(22) }, latest: null }, pullRequests: { distinct: 0, list: { rows: 0, revision: "B".repeat(22) } } } } });
    return encoded.ok ? encoded.value : assert.fail(encoded.detail);
  };
  const cases: readonly [Partial<SummaryDetail>, string][] = [
    [{ nextStep: { ...nextStep, why: "listed" } }, `Next: ${nextStep.identifier} (first in the plan's list)`],
    [{ nextStep: { ...nextStep, why: 1 } }, `Next: ${nextStep.identifier} (1 task waits behind it)`],
    [{ nextStep: { ...nextStep, why: 0 } }, `Next: ${nextStep.identifier} (next in the plan)`],
    [{ nextStep: null, noNextStep: { state: "not-read" } }, "Next step: not read"],
    [{ nextStep: null, noNextStep: { state: "nothing-ready", task: "6.51", after: [], event: "three green nights" } }, "Nothing ready: 6.51 waits for: three green nights"],
  ];
  const secret = randomBytes(32).toString("base64url");
  const replies = cases.map(([more]) => summaryOf(more));
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => message.type === "tracked-work.slice.get" ? [{ type: "error", requestId: message.requestId, code: "internal", message: "no list here" }]
      : [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: replies.shift()! }] });
  context.after(plane.close);
  const show = await member(context, plane.endpoint.url, secret);
  for (const [, line] of cases) {
    const shown = await show("show", page.rail[0]!.itemId);
    assert.deepEqual(itemLines(shown.out).filter(out => /^(?:Next|Nothing)/u.test(out)), [line], shown.err.join("\n"));
  }
});

void test("tracked-work workflow-setting reads, changes and clears a project on the host", SOCKET, async context => {
  const { cairn, onHost, itemId } = await hostWithItem(context);
  const value = { kind: "repository", repository: "example/repo" };
  assert.deepEqual((await onHost("workflow-setting", itemId)).out, [JSON.stringify({ current: null, previous: null })]);
  assert.deepEqual((await onHost("workflow-setting", itemId, "--value", JSON.stringify(value))).out, [JSON.stringify({ current: value, previous: null })]);
  assert.deepEqual((await onHost("workflow-setting", itemId, "--value", "null")).out, [JSON.stringify({ current: null, previous: value })]);
  assert.equal((await onHost("workflow-setting", itemId, "--value", '{"kind":"repository","repository":"bad"}')).code, 1);
  assert.equal((await cairn("workflow-setting", itemId)).code, 1);
});

// Purpose: the command crosses the host's own connection to a real host, and a member machine has no such connection.
void test("tracked-work board-setting reads and changes the setting on the host, and is refused elsewhere and for bad values", SOCKET, async context => {
  const { cairn, onHost, itemId } = await hostWithItem(context);
  const first = ["Projects: none", "Limit: 1", "Operator from round: 4", "Never changed"];
  assert.deepEqual(await onHost("board-setting"), { code: 0, out: first, err: [] });
  assert.deepEqual(await cairn("board-setting", "--limit", "2"), { code: 1, out: [], err: ["cairn tracked-work: Run this command on the host"] });
  assert.deepEqual(await onHost("board-setting", "--limit", "51"), { code: 1, out: [], err: ["cairn tracked-work: Use a limit of 1 to 50, a round of 1 to 10, and each project once."] });
  assert.deepEqual((await onHost("board-setting", "--projects", "gone")).err, ["cairn tracked-work: No tracked project has that item ID"]);
  for (const args of [["--limit"], ["--limit", "two"], ["--limit", "1", "--limit", "2"], ["--projects", "a,,b"], ["--tier", "now"], ["extra"]]) assert.equal((await onHost("board-setting", ...args)).code, 64, args.join(" "));
  assert.deepEqual((await onHost("board-setting")).out, first);
  const changed = await onHost("board-setting", "--projects", itemId, "--operator-from-round", "3");
  assert.equal(changed.code, 0, changed.err.join("\n"));
  assert.deepEqual(changed.out.map(line => line.replace(/: .* ET, /u, ": time, ")), [`Projects: ${itemId}`, "Limit: 1", "Operator from round: 3", "Change 1: time, command on the host", "Before: --projects none --limit 1 --operator-from-round 4"]);
  assert.deepEqual((await onHost("board-setting", "--projects", "none", "--limit", "1", "--operator-from-round", "4")).out.slice(0, 3), first.slice(0, 3));
});

// Purpose: what the command says and how it ends when the host's answer is damaged or never comes.
void test("tracked-work board-setting offers no way back it could not read, fails on a setting it could not read, and says what a lost reply means", SOCKET, async context => {
  const { onHost, toPort } = await hostWithItem(context);
  const first = { sequence: 0, listed: [], limit: 1, operatorFromRound: 4, unreadable: [] as string[], setAt: null, setBy: null };
  const setting = { ...first, sequence: 2, limit: 2, setBy: { kind: "host-command" }, projects: [], skipped: [], previous: { ...first, sequence: 1 } };
  let answer: object | "closed" = setting;
  const plane = await startFakePlane({ statuses: [], trackedWorkReplies: message => {
    if (answer === "closed") { plane.closePeers(); return []; }
    const reply = { type: "tracked-work.board-setting.result", requestId: message.requestId, setting: answer };
    return [reply as ServerMessage];
  } });
  context.after(plane.close);
  await toPort(Number(new URL(plane.endpoint.url).port));
  const before = (out: readonly string[]) => out.filter(line => line.startsWith("Before:"));
  assert.deepEqual(before((await onHost("board-setting")).out), ["Before: --projects none --limit 1 --operator-from-round 4"]);
  answer = { ...setting, previous: { ...setting.previous, unreadable: ["projects"] } };
  const damaged = await onHost("board-setting");
  assert.deepEqual([damaged.code, before(damaged.out)], [0, []]);
  answer = { ...setting, sequence: null, previous: null, unreadable: ["projects", "limit", "operatorFromRound", "setAt", "setBy"] };
  assert.deepEqual(await onHost("board-setting"), { code: 1, out: [], err: ["cairn tracked-work: The host could not read the board setting"] });
  answer = "closed";
  assert.deepEqual(await onHost("board-setting"), { code: 1, out: [], err: ["cairn tracked-work: The host did not answer"] });
  assert.deepEqual(await onHost("board-setting", "--limit", "2"), { code: 1, out: [], err: ["cairn tracked-work: Not known if saved; read the setting again"] });
});

// Purpose: show ends with the project's next steps and stops, read from the host's own record and cut to the reply's size limit.
void test("tracked-work show prints the project's recorded stops, says how many did not fit, and says when the setting does not name it", SOCKET, async context => {
  const projectRef = { connectionId: "linear-work", externalId: "0123456789ab" };
  const atMs = Date.now() - 60_000;
  const answer = { kind: "stop", type: "draft", group: "decision", action: "mark-ready-or-close", facts: {}, notJudged: [], oldestReadMs: null } as const;
  const { cairn, onHost, itemId } = await hostWithItem(context, (store, id) => {
    assert.equal(store.changeBoardSetting({ projects: [id] }, { kind: "host-command" }).kind, "saved");
    assert.equal(store.saveBoardPass({ atMs, recorded: null, rulesVersion: 1, setting: 1, ended: [], cleared: [], answers: Array.from({ length: 1500 }, (_, index) => ({
      subject: { kind: "ticket" as const, ref: { connectionId: "linear-work", externalId: `issue-${index}` } }, ticketKey: `CAI-${index}`, projects: [projectRef],
      answer: { ...answer, cause: `cause-${index}` }, firstSeenMs: atMs - 1500 + index,
    })) }).kind, "saved");
  });
  const { out, err } = await cairn("show", itemId);
  const rows = out.filter(line => line.includes("Stop: Pull request is a draft, since "));
  assert.equal(rows[0]?.startsWith("  CAI-0  "), true, err.join("\n"));
  const leftOut = out.find(line => line.endsWith(" more left out"));
  assert.equal(Number(leftOut?.trim().split(" ")[0]), 1500 - rows.length);
  assert.ok(out.includes("    1500  Pull request is a draft"));
  const json = JSON.parse((await cairn("show", itemId, "--json")).out[0]!) as { board: { note: string; projects: { named: boolean }[] } };
  assert.equal(json.board.note, "A change between two passes a minute apart can go unseen. A stop shorter than 5 minutes is not counted.");
  assert.deepEqual(json.board.projects.map(({ named }) => named), [true]);
  assert.equal((await onHost("board-setting", "--projects", "none")).code, 0);
  assert.equal((await cairn("show", itemId)).out.at(-1), "  The board setting does not name this project");
});

// Purpose: a host that cannot answer the second read leaves the rest of show standing, and says so in one line.
void test("tracked-work show keeps the item and says in one line that the next steps and stops were not read", SOCKET, async context => {
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => message.type === "tracked-work.slice.get"
      ? [{ type: "error", requestId: message.requestId, code: "internal", message: "Board setting could not be read" }]
      : [{ type: "tracked-work.summary.snapshot", requestId: message.requestId, summary: hostileSummary() }] });
  context.after(plane.close);
  const cairn = await member(context, plane.endpoint.url, secret);
  const shown = await cairn("show", "tracker");
  assert.equal(shown.code, 0);
  assert.equal(shown.out.at(-1), "Next steps and stops: not read (Board setting could not be read)");
  assert.ok(shown.out[0]?.startsWith("tracker  ") && shown.out.some(line => line.startsWith("Orchestrator: ")), shown.out.join("\n"));
  assert.equal((JSON.parse((await cairn("show", "tracker", "--json")).out[0]!) as { boardNotRead: string }).boardNotRead, "Board setting could not be read");
});

// Purpose: a listed project the limit cuts reads as over the limit on the command, and an unread setting reaches it as an error.
void test("tracked-work show says that a listed project is over the limit, and that a setting the host cannot read was not read", SOCKET, async context => {
  let second = "";
  const { cairn, storePath } = await hostWithItem(context, (store, first) => {
    const registered = store.register({ projectRef: { connectionId: "linear-work", externalId: "ba9876543210" }, words: "Cut", tier: "now", doneCheck: { kind: "merged-prs" } });
    if (registered.kind !== "registered") return assert.fail(registered.kind);
    second = registered.itemId;
    assert.equal(store.changeBoardSetting({ projects: [first, second], limit: 1 }, { kind: "host-command" }).kind, "saved");
  });
  assert.equal((await cairn("show", second)).out.at(-1), "  Over the limit");
  const json = JSON.parse((await cairn("show", second, "--json")).out[0]!) as { board: { projects: { overLimit: boolean }[] } };
  assert.deepEqual(json.board.projects.map(({ overLimit }) => overLimit), [true]);
  const database = new DatabaseSync(storePath);
  try { database.exec("ALTER TABLE board_settings RENAME TO gone"); } finally { database.close(); }
  assert.equal((await cairn("show", second)).out.at(-1), "Next steps and stops: not read (Board setting could not be read)");
});

// Purpose: a recorded start says what holds it and when the facts were read.
void test("tracked-work starts prints what holds a start and the time of its facts", SOCKET, async context => {
  const row = { startId: "start-1", requestId: null, startedAt: "2026-12-25T18:06:00.000Z", endedAt: null, via: "web", requesterNode: null, requesterName: null, nodeId: "box", agentName: "lane",
    agentKind: "claude", resumed: false, ticket: "CAI-1", ticketFrom: "named", outcome: "started", answer: "waits", wouldRefuse: true, unreadCauses: [{ kind: "plan" }], factsAt: "2026-12-25T18:07:00.000Z",
    reasons: [{ kind: "plan-task", repository: "acme/app", change: "change", task: "1.1", ticket: "CAI-9" }, { kind: "wait", words: "a key", where: "description" }, { kind: "blocker", connectionId: "work", ticket: "CAI-8" }, { kind: "blocker", connectionId: "work", ticket: "CAI-7", liftId: "lift-1", liftedBy: "operator" }] };
  const list = { readAt: "2026-12-25T19:00:00.000Z", state: "read", rows: [row], leftOut: 0, lost: 0, waiting: 0, recordingSince: [] };
  const secret = randomBytes(32).toString("base64url");
  const plane = await startFakePlane({ statuses: [], protocols: machineSubprotocols(secret), path: "/lane", capabilities: [TRACKED_WORK_SLICES_CAPABILITY],
    trackedWorkReplies: (message: ClientMessage) => [{ type: "tracked-work.slice.snapshot", requestId: message.requestId, slice: JSON.stringify(list) }] });
  context.after(plane.close);
  const { out } = await (await member(context, plane.endpoint.url, secret))("starts");
  assert.deepEqual(out, ["Dec 25, 1:06 PM ET  start-1  lane on box  CAI-1  started  waits (not read: plan)  would refuse  waits for task 1.1 (CAI-9)  waits for: a key  blocked by CAI-8  blocked by CAI-7, lifted by operator (lift lift-1)  facts Dec 25, 1:07 PM ET  by web"]);
});
