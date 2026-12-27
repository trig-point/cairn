import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { configSchema, resolveConfigFilePath } from "@cairn/contract/config";
import { LANE_UPLINK_PATH, machineSubprotocols } from "@cairn/contract/fleet";
import { withSharedPowerShell } from "@cairn/host-service";
import { checkLane, LaneParentFeedUnavailable, LaneParentNotFound, observeManagedGrouping, ticketedManagedLaneName } from "../src/managed-lane-start.ts";
import { parseLaneStartArguments, runLaneStartCommand } from "../src/lane-start.ts";
// scripts/ci-nightly-selection.mts picks this file for a source change only through direct ../src imports.
import "../src/lane-placement.ts";
import "../src/lane-start-journal.ts";
import { startFakePlane } from "./support/setup-plane.mts";
import { assertRecordedGrouping, identity, managed, pins, prepareManagedStarts, laneStartFixtureHooks } from "./support/lane-start-fixture.mts";

const fixture = laneStartFixtureHooks();
const managedStarts = laneStartFixtureHooks(prepareManagedStarts);

/** A start that failed with a lane running says once, last, not to retry; a good one says nothing. */
function assertRetryAdvice(stderr: string, failed: boolean, mode: string): void {
  assert.deepEqual([stderr.match(/retry/giu)?.length ?? 0, stderr.trim().endsWith("cairn: do not retry")], failed ? [1, true] : [0, false], mode);
}

void test("managed grouping matches a late leader and rejects cycles and namesakes", async () => {
  const credential = { nodeId: "host", secret: "grouping-test-secret" };
  const { uplink } = configSchema.parse(buildInstallConfig({ role: "member", nodeId: credential.nodeId,
    uplinkUrl: "ws://127.0.0.1:1234/connector", environment: process.env })).connector!;
  const row = { type: "agent.state", state: "waiting", questionId: null, parentAgentId: null, sessionId: "session" } as const;
  const leaderRef = { kind: "name", node: "third", value: "director" } as const;
  const laneRef = { kind: "name", node: "host", value: "lane" } as const;
  const lane = { ...row, nodeId: laneRef.node, name: laneRef.value, occurrenceId: "lane-occurrence", paneId: "lane-pane", agentId: "lane-terminal", parentRef: leaderRef };
  const leader = { ...row, nodeId: leaderRef.node, name: leaderRef.value, occurrenceId: "leader-occurrence", paneId: "leader-pane", agentId: "leader-terminal" };
  const reply = { relay: 1, outcome: "started", nodeId: "target", agentId: "child-cairn", occurrenceId: "child-occurrence", paneId: "child-pane" } as const;
  const child = { ...row, nodeId: reply.nodeId, name: "child", occurrenceId: reply.occurrenceId, paneId: reply.paneId,
    agentId: "child-terminal", cairnAgentIdStatus: "bound", cairnAgentId: reply.agentId, parentRef: leaderRef } as const;
  const receipt = { ...reply, agentId: child.agentId, name: child.name, sessionId: null, cairnAgentId: reply.agentId,
    parentAgentId: leader.agentId, parentRef: leaderRef, groupingStatus: "grouped" } as const;
  for (const mode of ["leader-late", "legacy-replay", "cycle", "namesake", "third-machine-named-parent"] as const) {
    const agentsByMode = { "third-machine-named-parent": [{ ...lane, nodeId: "another" }],
      cycle: [lane, { ...leader, parentRef: laneRef }], "leader-late": [{ ...lane, parentLinksUnavailable: true }, leader],
      "legacy-replay": [lane, leader], namesake: [lane, leader] };
    const agents = agentsByMode[mode];
    const statuses = ["host", "target", "another", "missing"].map(nodeId => ({ type: "agent.feed.status", nodeId, status: "feed-available" }) as const);
    const plane = await startFakePlane({ statuses, agents, path: LANE_UPLINK_PATH, protocols: machineSubprotocols(credential.secret) });
    const observe = (node?: string) => observeManagedGrouping({ ...uplink, url: plane.endpoint.url }, credential, { name: lane.name, node }, reply.nodeId, undefined);
    try {
      if (mode === "third-machine-named-parent") {
        await assert.rejects(observe(), /Searched machines host and target/u);
        const qualified = await observe("another");
        qualified.close();
        assert.equal(qualified.namedParentNode, "another");
        await assert.rejects(observe("missing"), /Searched machine missing/u);
        continue;
      }
      const grouping = await observe();
      try {
        if (mode === "leader-late" || mode === "legacy-replay") {
          const confirmed = grouping.confirm(reply, false, mode === "leader-late" ? receipt : undefined);
          plane.broadcast({ type: "agent.feed.status", nodeId: leader.nodeId, status: "feed-unavailable" });
          plane.broadcast(child);
          plane.broadcast(leader);
          plane.closePeers();
          assert.deepEqual(await confirmed, { name: leader.name, nodeId: leader.nodeId });
        } else {
          const rejected = assert.rejects(grouping.confirm(reply, false));
          if (mode === "namesake") {
            plane.broadcast({ ...leader, type: "agent.gone", reason: "snapshot-absent" });
            plane.broadcast({ ...leader, occurrenceId: "new-leader-occurrence" });
          }
          plane.broadcast(child);
          plane.closePeers();
          await rejected;
        }
      } finally { grouping.close(); }
    } finally { await plane.close(); }
  }
});

void test("managed grouping refuses while a searched machine's feed is down instead of picking a namesake", async () => {
  const credential = { nodeId: "host", secret: "grouping-test-secret" };
  const { uplink } = configSchema.parse(buildInstallConfig({ role: "member", nodeId: credential.nodeId,
    uplinkUrl: "ws://127.0.0.1:1234/connector", environment: process.env })).connector!;
  const row = { type: "agent.state", state: "waiting", questionId: null, parentAgentId: null, sessionId: "session" } as const;
  const hostOrchestrator = { ...row, nodeId: "host", name: "crew-orch", occurrenceId: "host-occurrence", paneId: "host-pane", agentId: "host-terminal" };
  const namesake = { ...hostOrchestrator, nodeId: "target", occurrenceId: "target-occurrence", paneId: "target-pane", agentId: "target-terminal" };
  // With the host feed down, its orchestrator's rows are gone, so only the target's namesake is visible.
  for (const [localFeedStatus, agents, expected] of [["feed-unavailable", [namesake], "refused: host feed unavailable; retry"],
    ["feed-available", [namesake], "grouped under target"], ["feed-available", [hostOrchestrator, namesake], "grouped under host"]] as const) {
    const statuses = [{ type: "agent.feed.status", nodeId: "host", status: localFeedStatus }, { type: "agent.feed.status", nodeId: "target", status: "feed-available" }] as const;
    const plane = await startFakePlane({ statuses, agents, path: LANE_UPLINK_PATH, protocols: machineSubprotocols(credential.secret) });
    try {
      const outcome = await observeManagedGrouping({ ...uplink, url: plane.endpoint.url }, credential, { name: hostOrchestrator.name }, namesake.nodeId, undefined)
        .then(grouping => { grouping.close(); return `grouped under ${grouping.namedParentNode}`; },
          (error: unknown) => error instanceof LaneParentFeedUnavailable ? `refused: ${error.message}` : String(error));
      assert.equal(outcome, expected, localFeedStatus);
    } finally { await plane.close(); }
  }
});

void test("managed grouping names a searched machine the plane does not hold as unknown, and keeps a down or silent feed closed", async () => {
  const credential = { nodeId: "host", secret: "grouping-test-secret" };
  const { uplink } = configSchema.parse(buildInstallConfig({ role: "member", nodeId: credential.nodeId,
    uplinkUrl: "ws://127.0.0.1:1234/connector", environment: process.env })).connector!;
  const localUp = { type: "agent.feed.status", nodeId: credential.nodeId, status: "feed-available" } as const;
  const cases = [
    { label: "target unknown", statuses: [localUp], savedNode: undefined, expected: "parent-not-found: unknown machine target" },
    { label: "saved machine unknown", statuses: [localUp], savedNode: "retired", expected: "parent-not-found: unknown machine retired" },
    { label: "target down", statuses: [localUp, { ...localUp, nodeId: "target", status: "feed-unavailable" }], savedNode: undefined, expected: "feed-unavailable: target feed unavailable; retry" },
    { label: "no statuses", statuses: [], savedNode: undefined, expected: "feed-unavailable: host feed unavailable; retry" },
    { label: "no statuses, saved machine", statuses: [], savedNode: "retired", expected: "feed-unavailable: retired feed unavailable; retry" },
  ] as const;
  for (const { label, statuses, savedNode, expected } of cases) {
    const plane = await startFakePlane({ statuses, agents: [], path: LANE_UPLINK_PATH, protocols: machineSubprotocols(credential.secret) });
    try {
      const outcome = await observeManagedGrouping({ ...uplink, url: plane.endpoint.url }, credential, { name: "crew-orch", node: savedNode }, "target", undefined)
        .then(grouping => { grouping.close(); return `grouped under ${grouping.namedParentNode}`; }, (error: unknown) => {
          if (error instanceof LaneParentNotFound) return `parent-not-found: ${error.message}`;
          return error instanceof LaneParentFeedUnavailable ? `feed-unavailable: ${error.message}` : String(error);
        });
      assert.equal(outcome, expected, label);
    } finally { await plane.close(); }
  }
});

void test("managed grouping waits for a searched machine's agent list unless an earlier machine already holds the name", async () => {
  const credential = { nodeId: "host", secret: "grouping-test-secret" };
  const { uplink } = configSchema.parse(buildInstallConfig({ role: "member", nodeId: credential.nodeId,
    uplinkUrl: "ws://127.0.0.1:1234/connector", environment: process.env })).connector!;
  const row = { type: "agent.state", state: "waiting", questionId: null, parentAgentId: null, sessionId: "session" } as const;
  const onHost = { ...row, nodeId: "host", name: "crew-orch", occurrenceId: "host-occurrence", paneId: "host-pane", agentId: "host-terminal" };
  const onTarget = { ...onHost, nodeId: "target", occurrenceId: "target-occurrence", paneId: "target-pane", agentId: "target-terminal" };
  const status = (nodeId: string, rosterComplete?: boolean) => ({ type: "agent.feed.status", nodeId, status: "feed-available",
    ...(rosterComplete === undefined ? {} : { rosterComplete }) } as const);
  const retry = "refused: host feed unavailable; retry";
  const cases = [
    { label: "host list pending, namesake later", statuses: [status("host", false), status("target", true)], agents: [onTarget], expected: retry },
    { label: "host list arrived", statuses: [status("host", false), status("host", true), status("target", true)], agents: [onTarget], expected: "grouped under target" },
    { label: "no flag", statuses: [status("host"), status("target")], agents: [onTarget], expected: "grouped under target" },
    // A real state: the sidecar publishes a machine's rows before the status that turns its flag true.
    { label: "holder with a pending list", statuses: [status("host", false), status("target", true)], agents: [onHost, onTarget], expected: "grouped under host" },
    { label: "every list arrived", statuses: [status("host", true), status("target", true)], agents: [onTarget, onHost], expected: "grouped under host" },
  ];
  for (const { label, statuses, agents, expected } of cases) {
    const plane = await startFakePlane({ statuses, agents, path: LANE_UPLINK_PATH, protocols: machineSubprotocols(credential.secret) });
    try {
      const outcome = await observeManagedGrouping({ ...uplink, url: plane.endpoint.url }, credential, { name: onHost.name }, "target", undefined)
        .then(grouping => { grouping.close(); return `grouped under ${grouping.namedParentNode}`; },
          (error: unknown) => error instanceof LaneParentFeedUnavailable ? `refused: ${error.message}` : String(error));
      assert.equal(outcome, expected, label);
    } finally { await plane.close(); }
  }
});

void test("a ticketed lane name keeps the ticket number after the first dash for any prefix, and adds the key otherwise", () => {
  const readings = [["AB-12", "worker-12"], ["FIRE-12", "worker-12"], ["WAR-205", "worker"], [`ABCDEFGHIJK-${"1".repeat(20)}`, `w-${"1".repeat(20)}`]]
    .map(([ticket, name]) => ticketedManagedLaneName(ticket ?? "", name ?? ""));
  assert.deepEqual(readings, ["worker-12", "worker-12", "worker-war-205", `w-${"1".repeat(20)}`]);
  assert.throws(() => ticketedManagedLaneName(`ABCDEFGHIJK-${"1".repeat(20)}`, "worker"), /invalid-ticketed-lane-name/u);
});

void test("the lane check is asked with the typed name and the resolved pins, and only for a new or ticketed start", async context => {
  const root = await mkdtemp(join(os.tmpdir(), "lane-check-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const account = os.userInfo();
  const userInfo = mock.method(os, "userInfo", () => ({ ...account, homedir: root }));
  syncBuiltinESMExports();
  context.after(() => { userInfo.mock.restore(); syncBuiltinESMExports(); });
  const tooling = join(root, "Developer", "agent-config", "codex", "cairn-tooling");
  const argv = join(root, "argv.json");
  const environment: NodeJS.ProcessEnv = { ...process.env, CAIRN_TEST_ANSWER: "start approved\n" };
  const start = { name: "worker", kind: "codex", model: "gpt-test", effort: "high" };
  const asked = async (command: Parameters<typeof checkLane>[0]) => {
    await rm(argv, { force: true });
    await checkLane(command, environment, undefined);
    return await readFile(argv, "utf8").then(text => (JSON.parse(text) as string[]).slice(1), () => "not asked");
  };

  assert.equal(await asked(start), "not asked", "no tooling and no ticket");
  assert.equal(await asked({ ...start, ticket: "CAI-4200" }), "not asked", "a ticket and no tooling folder");
  await mkdir(dirname(tooling), { recursive: true });
  await writeFile(tooling, "");
  await assert.rejects(asked({ ...start, ticket: "CAI-4200" }), { code: "ENOTDIR" }, "a file where the folder belongs");
  await rm(tooling);
  await mkdir(tooling, { recursive: true });
  await assert.rejects(asked({ ...start, ticket: "CAI-4200" }), { message: "Update agent-config to install lane-ticket-check.mts" }, "no runner");
  await writeFile(join(tooling, "run.mts"), 'import { writeFileSync } from "node:fs";\n'
    + `writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));\n`
    + 'process.stderr.write(process.env.CAIRN_TEST_NOTE ?? "");\n'
    + 'process.stdout.write(process.env.CAIRN_TEST_ANSWER);\n');
  assert.equal(await asked(start), "not asked", "no checker and no ticket");
  await assert.rejects(asked({ ...start, ticket: "CAI-4200" }), { message: "Update agent-config to install lane-ticket-check.mts" });
  await writeFile(join(tooling, "lane-ticket-check.mts"), "");

  const templatesEnvironment = { ...process.env, XDG_CONFIG_HOME: join(root, "config"), HOME: root };
  const templates = join(dirname(resolveConfigFilePath(templatesEnvironment)), "lane-templates.json");
  await mkdir(dirname(templates), { recursive: true });
  await writeFile(templates, JSON.stringify({ review: { kind: "agy", model: "gemini-4-helium-high" } }));
  const templated = parseLaneStartArguments(["start", "worker", "--machine", "member", "--cwd", "/work", "--brief", "brief.md", "--template", "review"],
    templatesEnvironment);
  assert.deepEqual(await asked(templated), ["--name", "worker", "--kind", "gemini", "--model", "gemini-4-helium-high"], "template pins, no effort");
  assert.equal(await asked({ name: "worker", kind: "codex", resumeSessionId: "session" }), "not asked", "resume without a ticket");
  const notes: string[] = [];
  const noted = async (stderr: string) => {
    notes.length = 0;
    environment.CAIRN_TEST_NOTE = stderr;
    await checkLane(start, environment, undefined, line => { notes.push(line); });
    return notes;
  };
  const banner = "Cairn release: /opt/cairn/release\n";
  assert.deepEqual(await noted(`${banner}not checked: ZZZ-1\u0007\nrun.mts: telemetry unavailable\n`), ["not checked: ZZZ-1"]);
  assert.deepEqual(await noted(banner), [], "the banner alone is not a note");
  assert.deepEqual(await noted(`${banner}(node) warning\ntrace\n`), [], "several lines are not a note");
  // A note beside a missing or wrong approval changes nothing: the start is refused and nothing is printed.
  for (const answer of ["", "CAI-9 approved\n"]) {
    environment.CAIRN_TEST_ANSWER = answer;
    await assert.rejects(noted(`${banner}not checked: ZZZ-1\n`), { message: "lane-approval-unconfirmed" });
    assert.deepEqual(notes, []);
  }
  delete environment.CAIRN_TEST_NOTE;
  environment.CAIRN_TEST_ANSWER = "CAI-4200 approved\n";
  assert.deepEqual(await asked({ name: "worker", kind: "codex", resumeSessionId: "session", ticket: "CAI-4200" }),
    ["--ticket", "CAI-4200", "--name", "worker", "--kind", "codex"], "resume with a ticket");
  await assert.rejects(asked(start), { message: "lane-approval-unconfirmed" }, "a ticket answer to a start without one");
  environment.CAIRN_TEST_ANSWER = "CAI-4200 approved\nextra\n";
  await assert.rejects(asked({ ...start, ticket: "CAI-4200" }), { message: "lane-approval-unconfirmed" }, "an answer with an extra line");
  environment.CAIRN_TEST_ANSWER = "start approved\n";
  await assert.rejects(asked({ ...start, ticket: "CAI-4200" }), { message: "lane-approval-unconfirmed" }, "the answer for no ticket to a ticketed start");
});

void test("managed approval refuses before feed or relay", () => withSharedPowerShell(async () => {
  const { environment, plane, requests, root, callCli, tooling, args, options, warnings } = fixture();
  const before = requests.length;
  assert.equal((await callCli(managed.slice(0, -2))).exit, 2);
  assert.equal((await callCli([...managed.slice(0, -1), "invalid"])).exit, 2);
  assert.equal(await runLaneStartCommand([...args, ...managed.slice(0, -1), `CAI-${"1".repeat(29)}`], options), 2);
  assert.match(warnings.at(-1) ?? "", /^cairn: invalid lane start command\n/u);
  await mkdir(tooling, { recursive: true });
  assert.match((await callCli(managed)).stderr, /^cairn: lane check: /mu);
  const approvalArgv = join(root, "managed-approval-argv.json");
  await writeFile(join(tooling, "run.mts"), 'import { writeFileSync } from "node:fs";\n'
    + `writeFileSync(${JSON.stringify(approvalArgv)}, JSON.stringify(process.argv.slice(2)));\n`
    + 'process.stderr.write(process.env.CAIRN_TEST_APPROVAL_STDERR ?? "");\n'
    + 'if (process.env.CAIRN_TEST_APPROVAL_KILL !== undefined) process.kill(process.pid, "SIGKILL");\n'
    + 'const unasked = !process.argv.includes("--ticket") && !process.env.CAIRN_TEST_APPROVAL_STDERR;\n'
    + 'const answer = unasked ? "start approved\\n" : process.env.CAIRN_TEST_APPROVAL;\n'
    + 'if (answer === undefined) process.exitCode = 1; else process.stdout.write(answer);\n');
  for (const flags of [managed, managed.slice(1)]) {
    const missing = await callCli(flags);
    assert.notEqual(missing.exit, 0);
    assert.deepEqual(missing.stderr.match(/^cairn: lane check: .*$/gmu),
      ["cairn: lane check: Update agent-config to install lane-ticket-check.mts"]);
  }
  await writeFile(join(tooling, "lane-ticket-check.mts"), "");
  const installing = "Cairn install in progress or incomplete at /opt/cairn/release. Retry after it finishes.";
  environment.CAIRN_TEST_APPROVAL_STDERR = `${installing}\n`;
  const named = (name: string) => args.map(value => value === "worker" ? name : value);
  const asked = ["--kind", "codex", "--model", pins.model, "--effort", pins.effort];
  // The typed name goes to the checker; the ticket suffix is added after it.
  assert.deepEqual((await callCli(managed, named("crew-orch"))).stderr.match(/^cairn: lane check.*$/gmu), [`cairn: lane check: ${installing}`]);
  assert.deepEqual(JSON.parse(await readFile(approvalArgv, "utf8")), ["lane-ticket-check.mts", "--ticket", "CAI-4200", "--name", "crew-orch", ...asked]);
  const banner = "Cairn release: /opt/cairn/release\n";
  const reason = "CAI-4200 is not approved for a lane";
  const unusable = "lane-approval-check-failed";
  const readings = [
    { label: "wrapper failure without a banner", stderr: `${installing}\n`, printed: installing },
    { label: "tool stopped", stderr: `${banner}tool stopped by SIGKILL\n`, printed: "tool stopped by SIGKILL" },
    { label: "one-line reason", stderr: `${banner}${reason}\n`, printed: reason },
    { label: "telemetry lines", stderr: `Cairn checkout: /opt/cairn\r\n${reason}\r\nlane-ticket-check.mts: telemetry unavailable\nrun.mts: telemetry unavailable\n`, printed: reason },
    { label: "control characters", stderr: `${banner}\u001b[31mCAI-4200\tis\u0007 red\u202e\n`, printed: "[31mCAI-4200 is red" },
    { label: "long line", stderr: `${banner}${"x".repeat(400)}\n`, printed: "x".repeat(300) },
    { label: "banner only", stderr: banner, printed: unusable },
    { label: "several lines", stderr: `${banner}Error: boom\n    at check (file.mts:1:1)\n`, printed: unusable },
    { label: "control characters only", stderr: `${banner}\u001b\u0007\n`, printed: unusable },
  ];
  // Windows reports a self-kill as a plain exit, so only the other platforms can stage a checker that was stopped.
  if (process.platform !== "win32") readings.push({ label: "stopped before exiting", stderr: `${banner}${reason}\n`, printed: unusable });
  // Called below the CLI: each CLI start costs PowerShell processes on Windows.
  const account = os.userInfo();
  const userInfo = mock.method(os, "userInfo", () => ({ ...account, homedir: root }));
  syncBuiltinESMExports();
  try {
    for (const { label, stderr, printed } of readings) {
      environment.CAIRN_TEST_APPROVAL_STDERR = stderr;
      if (label === "stopped before exiting") environment.CAIRN_TEST_APPROVAL_KILL = "1";
      await assert.rejects(checkLane({ name: "build", ticket: "CAI-4200" }, environment, undefined), { message: printed }, label);
    }
  } finally {
    userInfo.mock.restore();
    syncBuiltinESMExports();
  }
  delete environment.CAIRN_TEST_APPROVAL_STDERR;
  delete environment.CAIRN_TEST_APPROVAL_KILL;
  const noPins = "this lane needs --kind claude --model claude-sonnet-5-6 --effort low";
  environment.CAIRN_TEST_APPROVAL_STDERR = `${banner}${noPins}\n`;
  // Without a ticket the refusal prints as written, and neither the plane nor the relay hears of the start.
  assert.deepEqual((await callCli(["--parent", "crew-orch"])).stderr.match(/^cairn: lane check.*$/gmu), [`cairn: lane check: ${noPins}`]);
  assert.deepEqual(JSON.parse(await readFile(approvalArgv, "utf8")), ["lane-ticket-check.mts", "--name", "worker", ...asked]);
  assert.deepEqual([plane.handshakeHeaders.length, requests.length], [0, before]);
}));

void test("managed starts report only observed grouping and brief delivery", () => withSharedPowerShell(async () => {
  const { environment, root, cache, publishProfile, plane, requests, hooks, agents, parent, alternate, state, facts, clock, args, brief, runCli, callCli, placementOffer } = fixture();
  const before = requests.length;
  environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
  assert.match((await callCli(managed)).stderr, /profile-missing/u);
  assert.deepEqual([plane.handshakeHeaders.length, requests.length], [0, before]);
  await mkdir(join(cache, "current.json"), { recursive: true });
  assert.match((await callCli(managed)).stderr, /profile-unverified/u);
  await rm(join(cache, "current.json"), { recursive: true });
  await publishProfile(identity.revision, []);
  assert.match((await callCli(managed)).stderr, /profile-unverified/u);
  assert.deepEqual([plane.handshakeHeaders.length, requests.length], [0, before]);
  await publishProfile(identity.revision);
  environment.HOME = join(root, "other-home");
  hooks.refuseFeed = true;
  assert.match((await callCli(managed)).stderr, /managed-feed-refused/u);
  hooks.refuseFeed = false;
  agents.push({ ...alternate, name: parent.name });
  assert.match((await callCli(managed)).stderr, /parent-unconfirmed/u);
  agents.pop();
  assert.equal(requests.length, before);
  const targetParent = { ...parent, nodeId: facts.nodeId, agentId: "target-parent", occurrenceId: "target-parent-occurrence" };
  for (const [mode, expected] of [["target-parent", 0], ["grouped", 0], ["source-gone", 1], ["late-target-parent", 1], ["wrong-child", 1], ["wrong-parent", 1], ["offline-parent", 1], ["delivery-unconfirmed", 1]] as const) {
    if (mode !== "late-target-parent") agents.push(targetParent);
    if (mode === "target-parent") agents.shift();
    const groupingUnconfirmed = mode === "wrong-child" || mode === "wrong-parent" || mode === "offline-parent"
      || mode === "late-target-parent" || mode === "source-gone";
    const sentBefore = requests.length;
    hooks.onRelay = () => {
      const request = requests.at(-1);
      assert.ok(request && "placement" in request);
      if (requests.length === sentBefore + 1) {
        hooks.reply = { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(request.placement.startId) };
        return;
      }
      if (request.placement.confirmation === undefined) {
        hooks.reply = { relay: 1, outcome: "placement", status: "replay" };
        return;
      }
      hooks.reply = { ...facts, outcome: mode === "delivery-unconfirmed" ? mode : "started" };
      if (mode === "offline-parent") plane.broadcast({ type: "agent.feed.status", nodeId: parent.nodeId, status: "feed-unavailable" });
      if (mode === "source-gone") plane.broadcast({ ...parent, type: "agent.gone", reason: "snapshot-absent" });
      if (mode === "late-target-parent") {
        clock.schedule(() => plane.broadcast(targetParent), 1);
        clock.step(1);
      }
      plane.broadcast({ ...state, ...facts, name: "worker-cai-4200", cairnAgentIdStatus: "bound",
        cairnAgentId: mode === "wrong-child" ? "wrong-id" : facts.agentId,
        parentRef: { kind: "name", node: mode === "target-parent" || mode === "source-gone" || mode === "late-target-parent" ? targetParent.nodeId : parent.nodeId,
          value: mode === "wrong-parent" ? alternate.name : parent.name } });
      if (groupingUnconfirmed) plane.closePeers();
    };
    // One passing start carries a checker note: it is printed and the start goes on.
    if (mode === "target-parent") environment.CAIRN_TEST_APPROVAL_STDERR = "Cairn release: /opt/cairn/release\nnot checked: ZZZ-1\n";
    // A real launch after a settled start with the same intent covers the default invocation time.
    const result = await (mode === "grouped" ? runCli : callCli)(managed, mode === "delivery-unconfirmed" ? args.map(value => value === "worker" ? "unconfirmed" : value) : args);
    if (mode === "target-parent") agents.unshift(parent);
    if (mode !== "late-target-parent") agents.pop();
    assert.equal(result.exit, expected, mode);
    if (mode === "target-parent") {
      assert.deepEqual(result.stderr.match(/^cairn: lane check.*$/gmu), ["cairn: lane check: not checked: ZZZ-1"]);
      delete environment.CAIRN_TEST_APPROVAL_STDERR;
    }
    assert.match(result.stdout, /w1:p1.*\nCairn agent ID cairn-agent/u);
    assert.equal(result.stdout.includes("under crew-orch"), !groupingUnconfirmed);
    assert.equal(result.stdout.includes("brief submitted"), mode !== "delivery-unconfirmed");
    if (groupingUnconfirmed) assert.match(result.stderr, /grouping unconfirmed/u);
    assertRetryAdvice(result.stderr, expected !== 0, mode);
  }
  assert.match((await callCli(managed.map(value => value === parent.name ? "missing-orch" : value))).stderr,
    /parent-not-found: Searched machines host and member/u);
  assert.equal(requests.length, before + 24);
  const request = requests.at(-1);
  assert.ok(request && "placement" in request);
  assert.deepEqual(request, { relay: 1, name: "unconfirmed-cai-4200", placement: { version: "1", mode: "explicit", nodeId: "member", startId: request.placement.startId }, kind: "codex", workingDirectory: "C:\\work",
    // Test contract corrected because: CAI-5425 carries the managed ticket on the relay request.
    parentName: "crew-orch", firstPrompt: brief, ...pins, oneShot: false, profile: { identity }, ticket: "CAI-4200" });
}));

void test("managed start prints a down feed as one retry line and relays nothing", () => withSharedPowerShell(async () => {
  const { agents, parent, facts, statuses, requests, callCli, environment, tooling, cache, publishProfile } = fixture();
  await mkdir(tooling, { recursive: true });
  await writeFile(join(tooling, "lane-ticket-check.mts"), "");
  await writeFile(join(tooling, "run.mts"), "process.stdout.write(process.env.CAIRN_TEST_APPROVAL ?? \"\");\n");
  environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
  await mkdir(cache, { recursive: true });
  await publishProfile(identity.revision);
  const before = requests.length;
  const savedAgents = agents.splice(0);
  const savedStatuses = statuses.splice(0);
  statuses.push({ type: "agent.feed.status", nodeId: "host", status: "feed-unavailable" }, { type: "agent.feed.status", nodeId: "member", status: "feed-available" });
  agents.push({ ...parent, nodeId: facts.nodeId, agentId: "member-namesake", occurrenceId: "member-namesake-occurrence" });
  try {
    const result = await callCli(managed);
    assert.equal(result.exit, 1);
    const cairnLines = result.stderr.split("\n").filter(line => line.startsWith("cairn:") && !line.startsWith("cairn: starting lane ("));
    assert.deepEqual(cairnLines, ["cairn: host feed unavailable; retry"]);
    assert.equal(requests.length, before);
  } finally {
    agents.splice(0, agents.length, ...savedAgents);
    statuses.splice(0, statuses.length, ...savedStatuses);
  }
}));

void test("managed CLI confirms the recorded third-machine leader and prints its name", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "grouped", "runCli")));
void test("managed CLI confirms the recorded leader outside the preflight chain", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "unpinned")));
void test("managed CLI refuses grouping after two rejected rereads", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "read-rejected")));
void test("managed CLI refuses grouping after two replay messages", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "read-message")));
void test("managed CLI confirms grouping when the second read returns the receipt", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "retry-receipt")));
void test("managed CLI drops the first read error after a result-less replay", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "retry-legacy")));
void test("managed CLI accepts a flagged child with the recorded leader", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "child-flag-receipt")));
void test("managed CLI refuses a flagged child after a result-less replay", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "child-flag-legacy")));
void test("managed CLI reports an ungrouped start without waiting on its feed", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "ungrouped")));
