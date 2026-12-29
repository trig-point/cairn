import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadConfig, resolveConfigFilePath, resolveDispatchRosterPath, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import type { SpawnRelayReply } from "@cairn/contract/fleet";
import { UNRECORDED_LAUNCH_VALUE } from "@cairn/contract";
import { withNativeFileHelper, withSharedPowerShell } from "@cairn/host-service";
import { CALLER_PANE_REFUSALS } from "@cairn/host-service/plane-client";
import { parseLaneStartArguments, runLaneStartCommand, undoGitBashPathConversion } from "../src/lane-start.ts";
import { runLaneCanaryCommand } from "../src/lane-canary.ts";
// scripts/ci-nightly-selection.mts picks this file for a source change only through direct ../src imports.
import "../src/managed-lane-start.ts";
import "../src/lane-placement.ts";
import "../src/lane-start-journal.ts";
import { assertRecordedGrouping, flags, installFakeHerdr, managed, pins, prepareManagedStarts, startLaneStartFixture, laneStartFixtureHooks, writeApprovalChecker } from "./support/lane-start-fixture.mts";

const managedStarts = laneStartFixtureHooks(prepareManagedStarts);

void test("lane start from a pane takes the Director from its stored role, not its name", () => withSharedPowerShell(async () => {
  const { root, environment, parent, agents, statuses, hooks, requests, args, options, warnings, progress } = managedStarts();
  const [agentCount, onRelay, rosterPath] = [agents.length, hooks.onRelay, resolveDispatchRosterPath(undefined, environment)];
  const hostStatus = statuses[0]!;
  try {
    agents.push({ ...parent, name: "cairn-director-gem", paneId: "w1:p9", agentId: "director", occurrenceId: "director-occurrence", role: "director" });
    const herdr = await installFakeHerdr(root);
    const from = async (name: string) => {
      const inPane = { ...environment, ...herdr,
        CAIRN_TEST_PARENT_REPLY: JSON.stringify({ result: { agent: { name, pane_id: "w1:p9" } } }) };
      // A terminal shows warnings and progress together.
      const warn = (line: string) => { options.warn(line); progress.push(`${line}\n`); };
      assert.equal(await runLaneStartCommand(args, { ...options, environment: inPane, warn }), 0, warnings.join("\n"));
      return requests.at(-1)?.parentName;
    };
    const roster = (parentName: string) => writeFile(rosterPath,
      JSON.stringify({ version: 2, agents: { caller: { parentName, parentNode: "host", pane: "w1:p9" } } }));
    hooks.onRelay = () => undefined;
    assert.equal(await from("cairn-director-gem"), "cairn-director-gem");
    await roster("cairn-director-gem");
    assert.equal(await from("caller"), "cairn-director-gem");
    await roster("crew-orch");
    hooks.refuseFeed = true;
    assert.equal(await from("caller"), "crew-orch");
    assert.match(progress.join(""), /^cairn: stored roles unavailable: managed-feed-refused$/mu);
    hooks.refuseFeed = false;
    statuses[0] = { ...hostStatus, status: "feed-unavailable" };
    assert.equal(await from("caller"), "crew-orch");
    assert.equal(warnings.at(-1), "cairn: stored roles unavailable: host feed unavailable");
    statuses[0] = hostStatus;
    hooks.unauthorized = true;
    assert.equal(await from("caller"), "crew-orch");
    assert.equal(warnings.at(-1), "cairn: stored roles unavailable: HTTP 401");
  } finally {
    agents.splice(agentCount);
    statuses[0] = hostStatus;
    Object.assign(hooks, { onRelay, refuseFeed: false, unauthorized: false });
    await rm(rosterPath, { force: true });
  }
}));

void test("Gemini lane options accept an effort in the model ID or an explicit effort", () => {
  const args = ["start", "worker", "--machine", "member", "--kind", "gemini",
    "--cwd", "C:\\work", "--brief", "brief.md", "--model", "gemini-4-helium-high"];
  const suffixed = parseLaneStartArguments(args);
  assert.equal(suffixed.model, "gemini-4-helium-high");
  assert.equal(suffixed.effort, undefined);
  const explicit = parseLaneStartArguments([...args, "--effort", "medium"]);
  assert.equal(explicit.model, "gemini-4-helium-high");
  assert.equal(explicit.effort, "medium");
});

for (const kind of ["claude", "codex"] as const) void test(`lane options preserve the target directory and launch controls for a ${kind} resume`, () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(parseLaneStartArguments([...flags.map(value => value === "codex" ? kind : value), "--parent", "crew-orch", "--bypass", "--resume", sessionId]), {
    name: "worker", nodeId: "member", kind, workingDirectory: "C:\\work", briefPath: "brief.md",
    parentName: "crew-orch", ...pins, permissionMode: "bypass", resumeSessionId: sessionId, oneShot: false,
  });
});

void test("the lane allowlist includes the V1 fleet project", async () => {
  const path = new URL("../../../scripts/lane-allowlist.json", import.meta.url);
  const allowlist = JSON.parse(await readFile(path, "utf8")) as { projects: string[] };
  assert.ok(allowlist.projects.includes("Cairn 1.0: Reliable Fleet & Green Nightlies"));
});

void test("managed lane options accept the Director's name without an orch segment", () => {
  assert.partialDeepStrictEqual(parseLaneStartArguments([...flags, "--managed", "--ticket", "CAI-5874", "--parent", "cairn-director-gem"]), {
    parentName: "cairn-director-gem", ticket: "CAI-5874",
  });
});

void test("--ticket takes a key from any Linear team, with or without --parent, --machine or --managed", () => {
  assert.partialDeepStrictEqual(parseLaneStartArguments([...flags, "--ticket", "WAR-205", "--parent", "war-orch"]), { parentName: "war-orch", ticket: "WAR-205" });
  const inferredParent = parseLaneStartArguments([...flags, "--ticket", "WAR-205"]);
  assert.deepEqual([inferredParent.parentName, inferredParent.ticket], [undefined, "WAR-205"]);
  const withoutMachine = flags.filter(value => value !== "--machine" && value !== "member");
  const inferredLocalTicket = parseLaneStartArguments([...withoutMachine, "--ticket", "WAR-205"]);
  assert.deepEqual([inferredLocalTicket.nodeId, inferredLocalTicket.parentName, inferredLocalTicket.ticket], [undefined, undefined, "WAR-205"]);
  const inferredLocal = parseLaneStartArguments(withoutMachine);
  assert.deepEqual([inferredLocal.nodeId, inferredLocal.parentName], [undefined, undefined]);
  assert.partialDeepStrictEqual(parseLaneStartArguments([...flags, "--managed", "--ticket", "CAI-4200", "--parent", "crew-orch"]), { managed: true, ticket: "CAI-4200" });
  const inferredManaged = parseLaneStartArguments([...flags, "--managed", "--ticket", "CAI-4200"]);
  assert.deepEqual([inferredManaged.managed, inferredManaged.parentName, inferredManaged.ticket], [true, undefined, "CAI-4200"]);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  for (const usage of [["--ticket", "war-205", "--parent", "war-orch"], ["--ticket", "WAR-", "--parent", "war-orch"],
    ["--managed", "--ticket", "war-1"], ["--managed", "--ticket", `CAI-${"1".repeat(29)}`, "--parent", "crew-orch"]]) {
    assert.throws(() => parseLaneStartArguments([...flags, ...usage]), { message: "lane-start-usage" }, usage.join(" "));
  }
  assert.throws(() => parseLaneStartArguments([...withoutMachine, "--resume", sessionId]), { message: "lane-start-usage" });
  assert.partialDeepStrictEqual(parseLaneStartArguments([...flags, "--managed", "--ticket", "ABC-123", "--parent", "war-orch"]), { managed: true, ticket: "ABC-123" });
});

void test("lane start --one-shot sets oneShot, and its absence sends false", () => {
  assert.equal(parseLaneStartArguments([...flags, "--one-shot"]).oneShot, true);
  assert.equal(parseLaneStartArguments(flags).oneShot, false);
  assert.throws(() => parseLaneStartArguments([...flags, "--one-shot", "--one-shot"]), /lane-start-usage/u);
  assert.throws(() => parseLaneStartArguments([...flags, "--one-shot=false"]));
});

void test("lane start --one-shot is refused where the lane could never be closed", () => {
  const oneShot = (...changed: string[]) => () => parseLaneStartArguments([...changed, "--one-shot"]);
  const muse = ["start", "worker", "--machine", "member", "--kind", "muse", "--cwd", "/work", "--brief", "brief.md", "--parent", "crew-orch"];
  assert.throws(oneShot(...muse), { message: "Muse lanes cannot be one-shot" });
  assert.throws(oneShot(...flags, "--managed", "--ticket", "CAI-4200", "--parent", "crew-orch"), { message: "Managed lanes cannot be one-shot" });
  assert.throws(oneShot(...muse.slice(0, -2).map(value => value === "muse" ? "codex" : value), "--model", "gpt-6.3", "--effort", "high", "--standalone"),
    { message: "One-shot needs a parent" });
  assert.throws(oneShot(...flags.map(value => value === flags[1] ? "review-orch" : value), "--parent", "crew-orch"), { message: "Orchestrators cannot be one-shot" });
});

void test("lane start --orchestrator accepts Muse and refuses resume and one-shot", () => {
  const museBase = ["start", "muse-lead", "--machine", "member", "--kind", "muse", "--cwd", "/work", "--brief", "brief.md"];
  const museWonder = [...museBase, "--model", "muse-wonder-full-1.0", "--effort", "high", "--standalone", "--orchestrator"];
  assert.partialDeepStrictEqual(parseLaneStartArguments(museWonder), { kind: "muse", name: "muse-lead", orchestrator: true });
  const museEmber = [...museBase, "--model", "muse-ember-1.1", "--effort", "max", "--standalone", "--orchestrator"];
  assert.partialDeepStrictEqual(parseLaneStartArguments(museEmber),
    { kind: "muse", name: "muse-lead", model: "muse-ember-1.1", effort: "max", orchestrator: true });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  assert.throws(() => parseLaneStartArguments([...flags, "--resume", sessionId, "--orchestrator"]),
    { message: "a resume cannot start an orchestrator" });
  assert.throws(() => parseLaneStartArguments([...flags, "--parent", "crew-orch", "--one-shot", "--orchestrator"]),
    { message: "a one-shot lane cannot be an orchestrator" });
});

void test("a POSIX --cwd that Git Bash rewrote under its install root is mapped back", () => {
  const gitBash = { EXEPATH: "C:\\Program Files\\Git\\bin" };
  assert.equal(undoGitBashPathConversion("C:/Program Files/Git/opt/work/repo", gitBash, "win32"), "/opt/work/repo");
  for (const kept of ["Developer/AIDB", "C:\\work", "C:/Program Files/Gitlab/x"]) assert.equal(undoGitBashPathConversion(kept, gitBash, "win32"), kept);
  assert.equal(undoGitBashPathConversion("C:/Program Files/Git/opt/work", { ...gitBash, MSYS_NO_PATHCONV: "1" }, "win32"), "C:/Program Files/Git/opt/work");
});

void test("the command dispatches one authenticated request and reports confirmed, partial and refused results", context => withSharedPowerShell(async () => {
  const fixture = await startLaneStartFixture();
  const { root, environment, state, parent, facts, clock, hooks, plane, config, configPath, stateRoot, brief, briefPath, args, requests,
    key, resumes, resumeSessionId, output, warnings, options, runCli, callCli } = fixture;
  try {
    await context.test("the CLI sends a deploy resume through the authenticated connector socket", async () => {
      const resume = ["resume", "worker", "--kind", "codex", "--pane", "w1:p1", "--terminal", "terminal", "--cwd", root, "--session"];
      const invalid = await callCli([...resume, "invalid"], []);
      assert.equal(invalid.exit, 2);
      const result = await runCli([...resume, resumeSessionId], []);
      assert.deepEqual([result.exit, result.stdout.trim(), requests], [0, "Session resumed.", []], result.stderr);
      assert.deepEqual(resumes.at(-1), { type: "session.resume", kind: "codex", name: "worker", cwd: root,
        paneId: "w1:p1", terminalId: "terminal", sessionId: resumeSessionId });
      const chosen = ["resume", "worker", "--kind", "codex", "--pane", "w1:p1", "--terminal", "terminal", "--session", resumeSessionId, "--permission-mode"];
      assert.equal((await callCli([...chosen, "plan"], [])).exit, 2);
      assert.equal((await runCli([...chosen, "bypass"], [])).exit, 0);
      const { cwd, permissionMode } = resumes.at(-1) as { cwd: string; permissionMode: string };
      assert.deepEqual([cwd, permissionMode], [undefined, "bypass"], "with no folder named, the connector takes the pane's");
    });
    await context.test("a resume with no recorded settings says so", async () => {
      hooks.resumeNotice = "launch-settings-unavailable";
      const result = await callCli(["resume", "worker", "--kind", "codex", "--pane", "w1:p1", "--terminal", "terminal", "--cwd", root, "--session", resumeSessionId], []);
      hooks.resumeNotice = undefined;
      assert.deepEqual([result.exit, result.stdout.trim().split("\n")], [0, ["Session resumed.", "No mode, model or effort was recorded for it."]], result.stderr);
    });
    const usualReply = hooks.reply;
    hooks.reply = { ...facts, outcome: "started", model: "gpt-saved", effort: UNRECORDED_LAUNCH_VALUE, route: "gateway",
      ownCopy: { folder: "/copies/a", branch: "agent/a", mainCheckout: "/main", others: ["/copies/b"] } };
    const noSender = `cairn: the brief will show no sender: ${CALLER_PANE_REFUSALS["no-pane-id"]}`;
    const tickCrew = "cairn: if you are the director, the operator has to tick this crew";
    const inPane = { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p7" } };
    assert.equal(await runLaneStartCommand([...args, "--parent", "crew-orch", "--bypass"], inPane), 0);
    hooks.reply = usualReply;
    assert.deepEqual(requests[0], { relay: 1, nodeId: "member", name: "worker", kind: "codex", workingDirectory: "C:\\work",
      firstPrompt: brief, parentName: "crew-orch", ...pins, permissionMode: "bypass", oneShot: false, senderPane: "w1:p7" });
    await context.test("confirmed start names its explicit parent", () => { assert.deepEqual(output, ["started worker on member in w1:p1 under crew-orch", "Cairn agent ID cairn-agent", "workspace trust: unreported", "route: gateway", "model gpt-saved, effort machine default", "own copy: /copies/a on agent/a", "another copy for this ticket: --cwd /copies/b", "brief submitted"]); });
    assert.deepEqual([warnings, clock.pendingTimers()], [[], 0]);
    await context.test("a parent link that was not stored prints the not-grouped line with the reason and exits 1", async () => {
      const groupedReply = hooks.reply;
      output.length = 0;
      hooks.reply = { ...facts, outcome: "started", groupingStatus: "ungrouped", groupingReason: "roster write failed" };
      assert.equal(await runLaneStartCommand([...args, "--parent", "crew-orch"], inPane), 1);
      assert.deepEqual([output[0], warnings], ["started, not grouped: worker on member in w1:p1", ["cairn: roster write failed", "cairn: do not retry"]]);
      hooks.reply = groupedReply;
      output.length = warnings.length = 0;
      requests.pop();
    });
    await context.test("a start with no parent whose roster write failed prints as standalone and exits 0", async () => {
      const groupedReply = hooks.reply;
      hooks.reply = { ...facts, outcome: "started", groupingStatus: "ungrouped", groupingReason: "roster write failed" };
      assert.equal(await runLaneStartCommand(args, options), 0);
      assert.deepEqual([output[0], output.at(-1), warnings], ["started worker on member in w1:p1 standalone", "No parent orchestrator", [noSender, tickCrew]]);
      hooks.reply = groupedReply;
    });
    await context.test("a one-shot start that finds no parent sends nothing", async () => {
      const sent = requests.length;
      warnings.length = 0;
      assert.equal(await runLaneStartCommand([...args, "--one-shot"], options), 2);
      assert.deepEqual([requests.length - sent, warnings], [0, ["cairn: One-shot needs a parent"]]);
      warnings.length = 0;
    });
    const pane = { HERDR_PANE_ID: "w1:p7" };
    for (const [unconfirmed, brief, caller, refused, why] of [[{ outcome: "started-not-delivered", reasonCode: "claude-theme-selection" }, "brief not delivered", {}, undefined, CALLER_PANE_REFUSALS["no-pane-id"]],
      [{ outcome: "started-not-delivered", reasonCode: "shell-prompt" }, "brief not delivered", { ...pane, CLAUDE_JOB_DIR: "/jobs/one" }, undefined, CALLER_PANE_REFUSALS["background-session"]],
      [{ outcome: "delivery-unconfirmed" }, "brief delivery unconfirmed", pane, { refusal: "not-in-pane" }, CALLER_PANE_REFUSALS["not-in-pane"]],
      [{ outcome: "delivery-unconfirmed", reasonCode: "brief-in-composer" }, "brief typed, not submitted in pane w1:p1", pane, { refusal: "pane-unchecked", cause: "transport" }, `${CALLER_PANE_REFUSALS["pane-unchecked"]} (transport)`],
      [{ outcome: "delivery-unconfirmed", reasonCode: "start-not-observed" }, "brief sent, start not seen", {}, undefined, CALLER_PANE_REFUSALS["no-pane-id"]]] as const) {
      const { outcome } = unconfirmed;
      const reasonCode = "reasonCode" in unconfirmed ? unconfirmed.reasonCode : undefined;
      output.length = warnings.length = 0;
      hooks.reply = { ...facts, ...unconfirmed };
      // Without --standalone, a start in a pane first reads its caller's parent.
      const unproven = { ...options, environment: { ...environment, ...caller }, checkPane: () => Promise.resolve(refused) };
      assert.equal(await runLaneStartCommand("HERDR_PANE_ID" in caller ? [...args, "--standalone"] : args, unproven), 1);
      assert.equal(requests.at(-1)?.senderPane, undefined);
      await context.test(`${outcome} ${reasonCode ?? "without a reason"} marks standalone start and its brief`, () => { assert.equal(output[0], `started worker on member in w1:p1 standalone; ${brief}`); });
      assert.equal(output.includes("brief submitted"), false);
      assert.deepEqual(warnings, [`cairn: the brief will show no sender: ${why}`, tickCrew, ...(reasonCode === "claude-theme-selection" ? [`${reasonCode}: answer it in pane w1:p1, then send the brief with this final line:`, "DONE report parent unverified"] : []), `cairn: ${outcome}${reasonCode === undefined ? "" : `: ${reasonCode}`}`, "cairn: do not retry"]);
    }
    await context.test("--orchestrator sends nothing without the director's proven pane, then carries the pane and says the role was not set", async () => {
      const sent = requests.length;
      warnings.length = output.length = 0;
      assert.equal(await runLaneStartCommand([...args, "--standalone", "--orchestrator"], options), 1);
      assert.deepEqual([requests.length, warnings[0]], [sent, `cairn: --orchestrator needs the director's own pane: ${CALLER_PANE_REFUSALS["no-pane-id"]}`]);
      warnings.length = 0;
      const usual = hooks.reply;
      hooks.reply = { ...facts, outcome: "started", orchestratorRole: "not-set" };
      assert.equal(await runLaneStartCommand([...args, "--standalone", "--orchestrator"], inPane), 0);
      hooks.reply = usual;
      assert.partialDeepStrictEqual(requests.at(-1), { orchestrator: true, senderPane: "w1:p7" });
      assert.deepEqual(warnings, ["cairn: started, role not set"]);
      requests.pop();
      warnings.length = 0;
      hooks.reply = { relay: 1, outcome: "delivery-unconfirmed", nodeId: "member", paneId: "w1:p2" };
      assert.equal(await runLaneStartCommand([...args, "--standalone", "--orchestrator"], inPane), 1);
      hooks.reply = usual;
      assert.equal(warnings[0], "cairn: role not confirmed; run cairn director role set worker --machine member");
      requests.pop();
      warnings.length = output.length = 0;
    });
    for (const facts of [{}, { nodeId: "member" }, { nodeId: "member", paneId: "w1:p2", code: "spawn-failed", message: "The shell on member took too long to start." }]) {
      hooks.reply = { relay: 1, outcome: "delivery-unconfirmed", ...facts };
      output.length = 0;
      assert.equal(await runLaneStartCommand(args, options), 1);
    }
    assert.deepEqual([...output, ...warnings.slice(-3)], ["agent may be starting on member in w1:p2", "cairn: spawn-failed: The shell on member took too long to start.", "cairn: delivery-unconfirmed", "cairn: do not retry"]);
    hooks.reply = { relay: 1, outcome: "refused", code: "unknown-machine", message: "Machine missing" };
    assert.equal(await runLaneStartCommand(args, options), 1);
    assert.equal(warnings.at(-1), "cairn: unknown-machine: Machine missing");
    const refusedCli = await runCli([]);
    assert.deepEqual([refusedCli.exit, /unknown-machine/u.test(refusedCli.stderr)], [1, true]);
    assert.equal(requests.length, 12);
    assert.deepEqual([requests[1]?.permissionMode, requests[1]?.parentName], [undefined, undefined]);
    await context.test("lane start prints the Gemini model refused by the selected machine", async () => {
      const model = "gemini-3.1-flash-lite-preview";
      const gemini = args.map(value => value === "codex" ? "gemini" : value === pins.model ? model : value);
      const message = `Installed agy does not list ${model}.`;
      hooks.reply = { relay: 1, outcome: "refused", code: "gemini_refused", message };
      const result = await callCli([], gemini);
      assert.equal(result.exit, 1);
      assert.ok(result.stderr.includes(message));
      assert.partialDeepStrictEqual(requests.at(-1), { kind: "gemini", nodeId: "member", model });
      requests.pop();
    });
    await context.test("Muse starts without a profile and names launch refusals", async () => {
      const muse = args.map(value => value === "codex" ? "muse" : value);
      hooks.reply = { relay: 1, outcome: "refused", code: "validation-failed", message: "Muse can't run in bypass on member yet" };
      assert.match((await callCli(["--bypass"], muse)).stderr, /Muse can't run in bypass on member yet/u);
      assert.deepEqual(requests.at(-1), { relay: 1, kind: "muse", name: "worker", nodeId: "member", workingDirectory: "C:\\work",
        profile: null, firstPrompt: brief, ...pins, oneShot: false, permissionMode: "bypass" });
      hooks.reply = { ...facts, nodeId: "host", outcome: "started" };
      assert.match((await callCli([], muse.filter(value => value !== "--machine" && value !== "member"))).stdout, /started worker on host/u);
      assert.partialDeepStrictEqual(requests.at(-1), { nodeId: "host" });
    });
    await context.test("agy and gemini normalize to gemini, carry bypass and resume, and use profile null", async () => {
      for (const flagKind of ["agy", "gemini"] as const) {
        const geminiArgs = args.map(value => value === "codex" ? flagKind : value === pins.model ? "gemini-4-neon" : value);
        hooks.reply = { ...facts, outcome: "started" };
        const started = await callCli(["--bypass"], geminiArgs);
        assert.equal(started.exit, 0, started.stderr);
        assert.deepEqual(requests.at(-1), {
          relay: 1, kind: "gemini", name: "worker", nodeId: "member", workingDirectory: "C:\\work",
          profile: null, firstPrompt: brief, oneShot: false, permissionMode: "bypass", model: "gemini-4-neon", effort: "high",
        });
        const resumeId = "0dbb7b98-54b0-45fc-a3d5-eafc3deca51d";
        const resumed = await callCli(["--resume", resumeId], geminiArgs);
        assert.equal(resumed.exit, 0, resumed.stderr);
        assert.deepEqual(requests.at(-1), {
          relay: 1, kind: "gemini", name: "worker", nodeId: "member", workingDirectory: "C:\\work",
          profile: null, firstPrompt: brief, oneShot: false, model: "gemini-4-neon", effort: "high", resumeSessionId: resumeId,
        });
      }
      const agyResume = await callCli([], ["resume", "worker", "--kind", "agy", "--pane", "w1:p1", "--terminal", "t1", "--cwd", root, "--session", "0dbb7b98-54b0-45fc-a3d5-eafc3deca51d"]);
      assert.equal(agyResume.exit, 0, agyResume.stderr);
      assert.deepEqual(resumes.at(-1), {
        type: "session.resume", kind: "gemini", name: "worker", paneId: "w1:p1", terminalId: "t1",
        cwd: root, sessionId: "0dbb7b98-54b0-45fc-a3d5-eafc3deca51d",
      });
    });
    await context.test("a start refused with stale-fence is sent again once the connector fence settles", async () => {
      const refusal: SpawnRelayReply = { relay: 1, outcome: "refused", code: "stale-fence", message: "Pane w1:p1 was closed." };
      const relayHook = hooks.onRelay;
      const kept: SpawnRelayReply = { ...facts, outcome: "delivery-unconfirmed", code: "spawn-failed", message: "Pane w1:p1 was left open." };
      const fenceLine = /^cairn: stale-fence: Pane w1:p1 was closed\.$/u;
      const socketPath = resolveSpawnRelaySocketPath(stateRoot);
      for (const [settled, firstReply, laterReply, sends, exit, line] of [
        [true, refusal, { ...facts, outcome: "started" } as const, 2, 0, /^started worker on member in w1:p1 standalone$/u],
        [true, refusal, refusal, 3, 1, fenceLine],
        [false, refusal, refusal, 1, 1, fenceLine],
        ...process.platform === "win32" ? [] : [[true, refusal, "unreachable", 1, 1, /^cairn: spawn-relay-unavailable/u] as const],
        [true, kept, refusal, 1, 1, /^cairn: delivery-unconfirmed\ncairn: do not retry$/u],
      ] as const) {
        const before = requests.length;
        output.length = warnings.length = 0;
        hooks.fenceSettled = settled;
        hooks.reply = firstReply;
        let sent = 0;
        hooks.onRelay = () => { if (sent++ > 0 && laterReply !== "unreachable") hooks.reply = laterReply; };
        // Moving the socket aside once the fence reads settled makes the resend fail to connect.
        hooks.onFenceRead = () => { if (laterReply === "unreachable") renameSync(socketPath, `${socketPath}.moved`); };
        assert.equal(await runLaneStartCommand(args, options), exit);
        hooks.onFenceRead = () => undefined;
        if (laterReply === "unreachable") await rename(`${socketPath}.moved`, socketPath);
        assert.equal(requests.length - before, sends, String(line));
        assert.match(exit === 0 ? output[0] ?? "" : warnings.filter(warning => warning !== noSender && warning !== tickCrew).join("\n"), line);
        if (exit !== 0 && line !== fenceLine) assert.doesNotMatch(warnings.join("\n"), /stale-fence/u);
        assert.equal(clock.pendingTimers(), 0);
      }
      hooks.onRelay = relayHook;
    });
    assert.equal(await runLaneStartCommand(args, { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p1", PATH: root } }), 1);
    const herdr = await installFakeHerdr(root);
    const parentEnvironment: NodeJS.ProcessEnv = { ...environment, ...herdr,
      CAIRN_TEST_PARENT_REPLY: JSON.stringify({ result: { agent: { name: "caller", pane_id: "w1:p9" } } }) };
    const parentOptions = { ...options, environment: parentEnvironment };
    const rosterPath = resolveDispatchRosterPath(undefined, environment);
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: { caller: { parentName: "middle", parentNode: "host", pane: "w1:p9" }, middle: { parentName: "crew-orch", parentNode: "host" } } }));
    hooks.reply = { ...facts, outcome: "started" };
    assert.equal(await runLaneStartCommand(args, parentOptions), 0);
    assert.equal(requests.at(-1)?.parentName, "crew-orch");
    const beforeRefusals = requests.length;
    const expectParentRefusal = async (detail = "") => {
      assert.equal(await runLaneStartCommand(args, parentOptions), 1);
      assert.equal(warnings.at(-1), `cairn: parent-unconfirmed${detail}`);
    };
    for (const caller of [{ parentName: "crew-orch", pane: "w1:stale" }, { parentName: "caller" },
      { parentName: "missing" }, { parentName: "other-orch", parentNode: "other" }, { parentName: "middle" }]) {
      const middle = { parentName: "other-orch", parentNode: "other" };
      await writeFile(rosterPath, JSON.stringify({ version: 2, agents: caller.parentName === "middle" ? { caller, middle } : { caller } }));
      await expectParentRefusal();
    }
    for (const agent of [{}, { name: " " }, { name: "caller", pane_id: " " }, { name: "crew-orch", pane_id: "w1:stale" }, { name: "caller" }]) {
      parentEnvironment.CAIRN_TEST_PARENT_REPLY = JSON.stringify({ result: { agent } });
      await expectParentRefusal();
    }
    parentEnvironment.CAIRN_TEST_PARENT_REPLY = "PRIVATE-MALFORMED-REPLY";
    await expectParentRefusal(": invalid-json");
    assert.equal(requests.length, beforeRefusals);
    parentEnvironment.CAIRN_TEST_PARENT_REPLY = JSON.stringify({ result: { agent: { name: "crew-orch", pane_id: "w1:p9" } } });
    assert.equal(await runLaneStartCommand(args, parentOptions), 0);
    assert.equal(requests.at(-1)?.parentName, "crew-orch");
    await context.test("lane start infers a director caller without an orch name", async () => {
      parentEnvironment.CAIRN_TEST_PARENT_REPLY = JSON.stringify({ result: { agent: { name: "crew-lead", pane_id: "w1:p9", role: "director" } } });
      assert.equal(await runLaneStartCommand(args, parentOptions), 0);
      assert.equal(requests.at(-1)?.parentName, "crew-lead");
    });
    await writeApprovalChecker(fixture);
    await context.test("ordinary ticketed starts require approval and a confirmed parent without a profile", () => withNativeFileHelper(async () => {
      const ticketed = managed.slice(1);
      const before = requests.length;
      assert.equal((await callCli([...ticketed.slice(0, -1), "CAI-" + "1".repeat(29)])).exit, 2);
      const noCaller = await callCli(ticketed.slice(2));
      assert.equal(noCaller.exit, 1);
      assert.match(noCaller.stderr, /parent-unconfirmed/u);
      delete environment.CAIRN_TEST_APPROVAL;
      assert.match((await callCli(ticketed)).stderr, /lane-approval-check-failed/u);
      assert.equal(requests.length, before);
      environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
      assert.match((await callCli(ticketed.map(value => value === parent.name ? "missing-orch" : value))).stderr, /parent-not-found/u);
      assert.equal(requests.length, before);
      hooks.onRelay = () => {
        hooks.reply = { ...facts, outcome: "started" };
        plane.broadcast({ ...state, ...facts, name: "worker", cairnAgentIdStatus: "bound", cairnAgentId: facts.agentId,
          parentRef: { kind: "name", node: parent.nodeId, value: parent.name } });
      };
      const result = await runCli(ticketed);
      assert.equal(result.exit, 0, result.stderr);
      assert.deepEqual(requests.slice(before), [{ relay: 1, nodeId: facts.nodeId, name: "worker", kind: "codex",
        workingDirectory: "C:\\work", firstPrompt: brief, parentName: parent.name, ...pins, ticket: "CAI-4200", oneShot: false }]);
      const longName = "w".repeat(30);
      environment.CAIRN_TEST_APPROVAL = "WAR-205 approved\n";
      environment.CAIRN_TEST_APPROVAL_ARGV = join(root, "approval-argv.json");
      const warStart = await callCli(ticketed.map(value => value === "CAI-4200" ? "WAR-205" : value), args.map(value => value === "worker" ? longName : value));
      delete environment.CAIRN_TEST_APPROVAL_ARGV;
      assert.equal(warStart.exit, 0, warStart.stderr);
      assert.deepEqual(JSON.parse(await readFile(join(root, "approval-argv.json"), "utf8")), ["lane-ticket-check.mts", "--ticket", "WAR-205", "--name", longName, "--kind", "codex", "--model", pins.model, "--effort", pins.effort]);
      assert.deepEqual(requests.at(-1), { relay: 1, nodeId: facts.nodeId, name: longName, kind: "codex",
        workingDirectory: "C:\\work", firstPrompt: brief, parentName: parent.name, ...pins, ticket: "WAR-205", oneShot: false });
      plane.handshakeHeaders.length = 0;
    }));
    await context.test("a start that may have left a lane running ends with one do-not-retry line, and a refused one with none", async () => {
      const ticketed = managed.slice(1);
      const named = ["--parent", parent.name];
      const lost = { groupingStatus: "ungrouped", groupingReason: "roster write failed" } as const;
      const advised: unknown[] = [];
      environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
      for (const [row, flags, reply] of [
        ["not grouped", named, { ...facts, outcome: "started", ...lost }],
        ["not grouped, brief not delivered", named, { ...facts, outcome: "started-not-delivered", ...lost }],
        ["not grouped, brief unconfirmed", named, { ...facts, outcome: "delivery-unconfirmed", ...lost }],
        ["ticketed, grouping and brief unconfirmed", ticketed, { ...facts, outcome: "delivery-unconfirmed" }],
        ["refused", named, { relay: 1, outcome: "refused", code: "unknown-machine", message: "Machine missing" }],
      ] as const) {
        hooks.onRelay = () => { hooks.reply = reply; if (flags === ticketed) plane.closePeers(); };
        const { exit, stderr } = await callCli([...flags]);
        const lines = stderr.trim().split("\n");
        advised.push([row, exit, lines.filter(line => /retry/iu.test(line)).length, lines.at(-1) === "cairn: do not retry"]);
      }
      hooks.onRelay = () => undefined;
      assert.deepEqual(advised, [["not grouped", 1, 1, true], ["not grouped, brief not delivered", 1, 1, true],
        ["not grouped, brief unconfirmed", 1, 1, true], ["ticketed, grouping and brief unconfirmed", 1, 1, true], ["refused", 1, 0, false]]);
    });
    const relayedCount = requests.length;
    for (const contents of ["", "  ", "x".repeat(64 * 1024)]) {
      await writeFile(briefPath, contents);
      assert.equal(await runLaneStartCommand(args, options), 1);
    }
    assert.equal(await runLaneStartCommand(args.map(value => value === briefPath ? join(root, "missing") : value), options), 1);
    await writeFile(briefPath, brief);
    const longParent = `${"x".repeat(1024)}-orch`;
    assert.equal(await runLaneStartCommand(args, { ...options, environment: { ...environment, ...herdr,
      CAIRN_TEST_PARENT_REPLY: JSON.stringify({ result: { agent: { name: longParent, pane_id: "w1:p9" } } }) } }), 1);
    key.fill(0);
    assert.equal(await runLaneStartCommand(args, options), 1);
    await writeFile(configPath, JSON.stringify({ ...config, connector: undefined, fleet: { reviewResearchHostNodeId: "host" } }));
    assert.equal(await runLaneStartCommand(args, options), 1);
    assert.equal(warnings.at(-1), "cairn: connector not configured");
    await writeFile(configPath, "PRIVATE-MALFORMED-CONFIG");
    assert.equal(await runLaneStartCommand(args, options), 1);
    assert.equal(warnings.at(-1), "cairn: config-unavailable: malformed");
    assert.equal(requests.length, relayedCount);
    assert.doesNotMatch([...output, ...warnings].join("\n"), /PRIVATE-/u);
  } finally { await fixture.close(); }
}));

void test("a start without a model or an effort is refused in one line before its brief, ticket approval or the plane", () => withSharedPowerShell(async () => {
  const { environment, root, briefPath, plane, requests, options, warnings, output, resumeSessionId } = managedStarts();
  const refusal = "cairn: lane start needs --model and --effort (pass both, or a --template that sets both)";
  const templatesPath = join(dirname(resolveConfigFilePath(environment)), "lane-templates.json");
  await writeFile(templatesPath, JSON.stringify({ "model-only": { model: "pinned-model" }, "effort-only": { effort: "high" } }));
  const approval = environment.CAIRN_TEST_APPROVAL;
  // Ordinary rows name a missing brief, so a start past the pin check fails with brief-unreadable. Managed rows name
  // the real brief with approval removed, so a managed start past the pin check fails with lane-approval-check-failed.
  delete environment.CAIRN_TEST_APPROVAL;
  const before = [requests.length, plane.handshakeHeaders.length];
  const missingBrief = join(root, "missing-brief.md");
  const start = (kind: string, ...rest: string[]) => ["start", "worker", "--machine", "member", "--kind", kind, "--cwd", "C:\\work",
    "--brief", missingBrief, ...rest];
  const run = async (args: readonly string[]) => {
    output.length = warnings.length = 0;
    return { code: await runLaneStartCommand(args, options), warnings: [...warnings], output: [...output] };
  };
  try {
    for (const kind of ["claude", "codex", "muse", "gemini", "agy"]) {
      for (const [row, pinArgs] of [["no model", ["--effort", "high"]], ["no effort", ["--model", "pinned-model"]], ["neither", []],
        ["template without effort", ["--template", "model-only"]], ["template without model", ["--template", "effort-only"]]] as const) {
        for (const [shape, extra] of [["ordinary", []], ["managed", managed]] as const) {
          const args = start(kind, ...pinArgs, ...extra).map(value => shape === "managed" && value === missingBrief ? briefPath : value);
          assert.deepEqual(await run(args), { code: 2, warnings: [refusal], output: [] }, `${kind} ${shape}: ${row}`);
        }
      }
      const blankFlag = await run(start(kind, "--model", " ", "--effort", "high"));
      assert.deepEqual([blankFlag.code, blankFlag.warnings[0]?.split("\n")[0]], [2, "cairn: invalid lane start command"], `${kind}: blank flag`);
      for (const [row, pinArgs] of [["flags", ["--model", "pinned-model", "--effort", "high"]], ["template model, flag effort", ["--template", "model-only", "--effort", "high"]],
        ["flag model, template effort", ["--model", "pinned-model", "--template", "effort-only"]]] as const) {
        assert.partialDeepStrictEqual(parseLaneStartArguments(start(kind, ...pinArgs), environment), { model: "pinned-model", effort: "high" }, `${kind}: ${row}`);
      }
      if (kind !== "muse") assert.equal(parseLaneStartArguments(start(kind, "--resume", resumeSessionId), environment).model, undefined, `${kind}: pinless resume`);
    }
    const unknownKind = await run(start("not-an-agent"));
    assert.deepEqual([unknownKind.code, unknownKind.warnings[0]?.split("\n")[0]], [2, "cairn: invalid lane start command"], "unknown kind without pins");
    await writeFile(templatesPath, JSON.stringify({ both: { model: "pinned-model", effort: "high" } }));
    assert.partialDeepStrictEqual(parseLaneStartArguments(start("codex", "--template", "both"), environment), { model: "pinned-model", effort: "high" });
    await writeFile(templatesPath, JSON.stringify({ blank: { model: " ", effort: "high" } }));
    const blankTemplate = await run(start("codex", "--template", "blank"));
    assert.deepEqual([blankTemplate.code, blankTemplate.warnings.length, /field "model" must be a non-empty/u.test(blankTemplate.warnings[0] ?? "")], [1, 1, true]);
    for (const pinless of [["recent"], ["templates"], ["set-parent"], ["resume", "worker", "--kind", "codex", "--pane", "w1:p1", "--terminal", "t1", "--cwd", root, "--session", "invalid"]]) {
      assert.ok(!(await run(pinless)).warnings.includes(refusal), pinless[0]);
    }
    assert.deepEqual([requests.length, plane.handshakeHeaders.length], before);
  } finally {
    environment.CAIRN_TEST_APPROVAL = approval;
    await rm(templatesPath, { force: true });
  }
}));

void test("managed resume confirms an operator assignment to the recorded leader", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "assigned-leader")));
void test("managed resume rejects an on-chain parent that differs from the recorded leader", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "assigned-elsewhere")));
void test("managed resume refuses an on-chain alternate parent when both receipt reads fail", () => withSharedPowerShell(() => assertRecordedGrouping(managedStarts(), "unreadable")));
void test("managed resume reports a capacity refusal on its explicit node", () => withSharedPowerShell(async () => {
  const { environment, requests, hooks, lastPlacement, placementOffer, callCli } = managedStarts();
  const before = requests.length;
  const resumeSessionId = "11111111-1111-4111-8111-111111111111";
  const resumeFlags = [...managed, "--resume", resumeSessionId];
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "reusable", message: "Machine at lane capacity" }; };
  assert.match((await callCli(managed)).stderr, /Machine at lane capacity/u);
  const refused = await callCli(resumeFlags);
  assert.deepEqual([refused.exit, /Machine at lane capacity/u.test(refused.stderr)], [1, true]);
  assert.equal(requests.length, before + 2);
  assert.partialDeepStrictEqual(requests[before + 1], { resumeSessionId, placement: { nodeId: "member", mode: "explicit" } });
  const resumeOfferProof = "a".repeat(64);
  hooks.onRelay = () => {
    const { placement, profile } = lastPlacement();
    assert.equal(profile, undefined);
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId), resumeOfferProof }
      : { relay: 1, outcome: "delivery-unconfirmed" };
  };
  environment.HERDR_PANE_ID = "w1:p7";
  try { assert.match((await callCli(resumeFlags)).stderr, /repeat the same command and brief/u); } finally { delete environment.HERDR_PANE_ID; }
  assert.partialDeepStrictEqual(lastPlacement(), { resumeSessionId, resumeOfferProof, senderPane: "w1:p7" });
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay" }; };
  assert.match((await callCli(resumeFlags)).stderr, /Start unconfirmed/u);
  assert.deepEqual(lastPlacement(), requests[before + 2]);
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay", reason: "Start unconfirmed after 3 minutes" }; };
  const unconfirmed = (await callCli(resumeFlags)).stderr;
  assert.match(unconfirmed, /Start unconfirmed after 3 minutes[^]*Repeat the same command and brief/u);
  assert.doesNotMatch(unconfirmed, /choosing a new lane name/u);
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay", message: "Terminal closed before the start was confirmed" }; };
  const settled = (await callCli(resumeFlags)).stderr;
  assert.match(settled, /Terminal closed before the start was confirmed[^]*Confirm no lane started before choosing a new lane name/u);
  assert.doesNotMatch(settled, /Repeat the same command/u);
}));

void test("standalone with parent refuses", () => {
  for (const usage of [["--standalone", "--parent", "crew-orch"], ["--standalone", "--parent", "crew-orch", "--ticket", "CAI-4200"]]) {
    assert.throws(() => parseLaneStartArguments([...flags, ...usage]), { message: "lane-start-usage" }, usage.join(" "));
  }
  assert.partialDeepStrictEqual(parseLaneStartArguments([...flags, "--standalone", "--ticket", "CAI-4200"]), { ticket: "CAI-4200", standalone: true });
});

void test("ordinary and managed ticketed starts without --parent take the calling agent, and refuse with no caller", () => withNativeFileHelper(() => withSharedPowerShell(async () => {
  const { root, environment, parent, agents, requests, hooks, facts, args, options, warnings, plane, state, lastPlacement, placementOffer } = managedStarts();
  const [agentCount, onRelay, fenceSettled] = [agents.length, hooks.onRelay, hooks.fenceSettled];
  const herdr = await installFakeHerdr(join(root, "ticket-caller"));
  const withoutMachine = args.filter(value => value !== "--machine" && value !== "member");
  try {
    agents.push({ ...parent, name: "promoted-lead", paneId: "w1:p9", agentId: "promoted-agent", occurrenceId: "promoted-occurrence", role: "orchestrator" });
    hooks.onRelay = () => {
      hooks.reply = { ...facts, nodeId: "host", outcome: "started" };
      plane.broadcast({ ...state, ...facts, nodeId: "host", name: "worker", cairnAgentIdStatus: "bound", cairnAgentId: facts.agentId,
        parentRef: { kind: "name", node: "host", value: "promoted-lead" } });
    };
    const inPane = { ...options, environment: { ...environment, ...herdr,
      CAIRN_TEST_PARENT_REPLY: JSON.stringify({ result: { agent: { name: "promoted-lead", pane_id: "w1:p9" } } }) } };
    const before = requests.length;
    warnings.length = 0;
    assert.equal(await runLaneStartCommand([...withoutMachine, "--ticket", "CAI-4200"], inPane), 0, warnings.join("\n"));
    assert.partialDeepStrictEqual(requests.at(-1), { nodeId: "host", parentName: "promoted-lead", ticket: "CAI-4200" });

    // Managed start with a ticket and no --parent also carries the calling agent as its parent.
    hooks.fenceSettled = true;
    const managedBefore = requests.length;
    const managedParentRef = { kind: "name" as const, node: "host", value: "promoted-lead" };
    hooks.onRelay = () => {
      const count = requests.length - managedBefore;
      const { placement } = lastPlacement();
      if (count === 1) {
        hooks.reply = { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) };
      } else if (count === 2) {
        hooks.reply = { ...facts, outcome: "started" };
        plane.broadcast({ ...state, ...facts, name: lastPlacement().name, cairnAgentIdStatus: "bound", cairnAgentId: facts.agentId,
          parentRef: managedParentRef });
      } else {
        hooks.reply = { relay: 1, outcome: "placement", status: "replay", result: {
          nodeId: facts.nodeId, paneId: facts.paneId, occurrenceId: facts.occurrenceId, agentId: "terminal",
          cairnAgentId: facts.agentId, name: lastPlacement().name, sessionId: null,
          groupingStatus: "grouped", parentAgentId: "promoted-agent", parentRef: managedParentRef,
        } };
      }
    };
    warnings.length = 0;
    const managedArgs = args.map(value => value === "worker" ? "managed-caller" : value);
    assert.equal(await runLaneStartCommand([...managedArgs, "--managed", "--ticket", "CAI-4200"], inPane), 0, warnings.join("\n"));
    const managedSent = requests.slice(managedBefore);
    assert.equal(managedSent.length, 3);
    assert.ok(managedSent.every(request => request.parentName === "promoted-lead" && request.ticket === "CAI-4200"));

    // Outside a pane with neither --parent nor --standalone refuses with parent-unconfirmed and sends nothing.
    const sentBeforeRefusal = requests.length;
    warnings.length = 0;
    assert.equal(await runLaneStartCommand([...withoutMachine, "--ticket", "CAI-4200"], options), 1);
    assert.equal(requests.length, sentBeforeRefusal);
    assert.equal(warnings.at(-1), "cairn: parent-unconfirmed");
    assert.ok(requests.length > before);
  } finally {
    agents.splice(agentCount);
    Object.assign(hooks, { onRelay, fenceSettled });
  }
})));

void test("a ticketed standalone start has no parent", () => withSharedPowerShell(async () => {
  const { requests, hooks, facts, callCli } = managedStarts();
  const relayHook = hooks.onRelay;
  hooks.onRelay = () => { hooks.reply = { ...facts, outcome: "started" }; };
  try {
    const result = await callCli(["--ticket", "CAI-4200", "--standalone"]);
    assert.equal(result.exit, 0, result.stderr);
    assert.deepEqual([requests.at(-1)?.parentName, requests.at(-1)?.ticket], [undefined, "CAI-4200"]);
    assert.equal(result.stdout.trim().split("\n").at(-1), "No parent orchestrator");
  } finally { hooks.onRelay = relayHook; }
}));

// A caller pane with no herdr on PATH fails any caller-parent read, so a clean start proves none was made.
void test("an unticketed standalone start skips the caller-parent read", () => withSharedPowerShell(async () => {
  const { root, args, environment, requests, hooks, facts, options, output, warnings, progress } = managedStarts();
  const relayHook = hooks.onRelay;
  hooks.onRelay = () => { hooks.reply = { ...facts, outcome: "started" }; };
  output.length = warnings.length = 0;
  try {
    // A terminal shows warnings and progress together, so the checker's note must start a line of its own.
    const terminal = progress.length;
    const callerOptions = { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p9", PATH: root, CAIRN_TEST_APPROVAL_STDERR: "Cairn release: /opt/cairn/release\nnot checked: ZZZ-1\n" },
      warn: (line: string) => progress.push(`${line}\n`) };
    assert.equal(await runLaneStartCommand([...args, "--standalone"], callerOptions), 0, warnings.join("\n"));
    assert.match(progress.slice(terminal).join(""), /^cairn: lane check: not checked: ZZZ-1$/mu);
    assert.equal(requests.at(-1)?.parentName, undefined);
    assert.equal(output.at(-1), "No parent orchestrator");
  } finally { hooks.onRelay = relayHook; }
}));

void test("a managed standalone start makes no grouping read and has no parent", () => withSharedPowerShell(async () => {
  const { requests, hooks, facts, plane, lastPlacement, placementOffer, args, environment, options, output, warnings, progress } = managedStarts();
  const { onRelay, fenceSettled } = hooks;
  let refusals = 1;
  hooks.fenceSettled = true;
  const before = [requests.length, plane.handshakeHeaders.length];
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }
      : refusals-- > 0 ? { relay: 1, outcome: "refused", code: "stale-fence" } : { ...facts, outcome: "started" };
  };
  try {
    // A terminal shows warnings and progress together, so the checker's note must start a line of its own.
    output.length = warnings.length = 0;
    const terminal = progress.length;
    const noteOptions = { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p7", CAIRN_TEST_APPROVAL_STDERR: "Cairn release: /opt/cairn/release\nnot checked: ZZZ-1\n" },
      warn: (line: string) => progress.push(`${line}\n`) };
    assert.equal(await runLaneStartCommand([...args, "--managed", "--ticket", "CAI-4200", "--standalone"], noteOptions), 0);
    assert.match(progress.slice(terminal).join(""), /^cairn: lane check: not checked: ZZZ-1$/mu);
    assert.match(output.join("\n"), /standalone/u);
    assert.equal(output.at(-1), "No parent orchestrator");
    assert.equal(plane.handshakeHeaders.length, before[1]);
    const sent = requests.slice(before[0]);
    assert.ok(sent.every(request => request.parentName === undefined));
    // Only the send that can launch names the caller's pane, and so does the second one, under a new start ID.
    const confirmed = sent.filter(request => "placement" in request && request.placement.confirmation !== undefined);
    assert.deepEqual(confirmed.map(request => request.senderPane), ["w1:p7", "w1:p7"]);
    assert.equal(sent.filter(request => request.senderPane !== undefined).length, 2);
  } finally { Object.assign(hooks, { onRelay, fenceSettled }); }
}));

void test("a ticketed --orchestrator start names the director's pane on the offer too", () => withSharedPowerShell(async () => {
  const { requests, hooks, facts, lastPlacement, placementOffer, args, environment, options } = managedStarts();
  const { onRelay, fenceSettled } = hooks;
  hooks.fenceSettled = true;
  const before = requests.length;
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }
      : { ...facts, outcome: "started" };
  };
  try {
    const inPane = { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p7" } };
    assert.equal(await runLaneStartCommand([...args.map(value => value === "worker" ? "new-crew" : value), "--managed", "--ticket", "CAI-4200", "--standalone", "--orchestrator"], inPane), 0);
    assert.deepEqual(requests.slice(before).map(request => [request.orchestrator, request.senderPane]), [[true, "w1:p7"], [true, "w1:p7"]]);
  } finally { Object.assign(hooks, { onRelay, fenceSettled }); }
}));

void test("an --orchestrator start sends nothing more once its pane cannot be proven", () => withSharedPowerShell(async () => {
  const { requests, hooks, facts, lastPlacement, placementOffer, args, environment, options, warnings } = managedStarts();
  const { onRelay, fenceSettled } = hooks;
  hooks.fenceSettled = true;
  const before = requests.length;
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }
      : { ...facts, outcome: "started" };
  };
  try {
    let checks = 0;
    const movedPane = { ...options, environment: { ...environment, HERDR_PANE_ID: "w1:p7" },
      checkPane: () => Promise.resolve(checks++ === 0 ? undefined : { refusal: "not-in-pane" as const }) };
    assert.equal(await runLaneStartCommand([...args.map(value => value === "worker" ? "moved-crew" : value),
      "--managed", "--ticket", "CAI-4200", "--standalone", "--orchestrator"], movedPane), 1);
    assert.deepEqual([requests.length - before, warnings.at(-1)],
      [1, `cairn: --orchestrator needs the director's own pane: ${CALLER_PANE_REFUSALS["not-in-pane"]}`]);
  } finally { Object.assign(hooks, { onRelay, fenceSettled }); }
}));

void test("a repeated standalone start prints the same grouping text as the first for delivery unconfirmed", () => withSharedPowerShell(async () => {
  const { args, hooks, facts, lastPlacement, placementOffer, callCli } = managedStarts();
  const relayHook = hooks.onRelay;
  const receipt = { nodeId: facts.nodeId, agentId: facts.agentId, paneId: facts.paneId, occurrenceId: facts.occurrenceId,
    sessionId: null, name: "repeated-cai-4200", parentAgentId: null };
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }
      : { ...facts, outcome: "delivery-unconfirmed" };
  };
  try {
    const command = args.map(value => value === "worker" ? "repeated" : value);
    const standalone = ["--managed", "--ticket", "CAI-4200", "--standalone"];
    const first = await callCli(standalone, command);
    hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay", result: receipt }; };
    const repeat = await callCli(standalone, command);
    const startedLine = (stdout: string) => stdout.split("\n").find(line => line.startsWith("started "));
    assert.equal(startedLine(first.stdout), "started repeated-cai-4200 on member in w1:p1 standalone; brief delivery unconfirmed", first.stderr);
    assert.equal(startedLine(repeat.stdout), startedLine(first.stdout), repeat.stderr);
  } finally { hooks.onRelay = relayHook; }
}));

void test("lane canary prints one JSON receipt without creating a journal or roster", context => withSharedPowerShell(async () => {
  const fixture = await startLaneStartFixture();
  try {
    const before = (await readdir(fixture.stateRoot)).sort();
    const args = ["canary", "--kind", "claude", "--json", "--request-id", "caller"];
    fixture.hooks.onRelay = () => undefined;
    const facts = { relay: 1, outcome: "start-only", dispatch: "request=start", paneId: "pane", occurrenceId: "occurrence" } as const;
    fixture.hooks.reply = { ...facts, ok: true, closed: true, stage: "complete" };
    const success = await fixture.runCli([], args);
    assert.equal(success.exit, 0, success.stderr);
    assert.partialDeepStrictEqual(JSON.parse(success.stdout), { ...fixture.hooks.reply, requestId: "caller", name: "cairn-lane-canary" });
    fixture.hooks.reply = { ...facts, ok: false, closed: false, stage: "pane.close", code: "close-unconfirmed" };
    const failed = await fixture.callCli([], args);
    assert.equal(failed.exit, 1);
    assert.partialDeepStrictEqual(JSON.parse(failed.stdout), fixture.hooks.reply);
    const timeout = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    context.mock.method(AbortSignal, "timeout", (milliseconds: number) => milliseconds === 1234 ? timeout.signal : originalTimeout(milliseconds));
    fixture.hooks.onRelay = () => timeout.abort();
    assert.equal(await runLaneCanaryCommand([...args.slice(1), "--timeout-ms", "1234"], { ...fixture.options,
      readConfig: () => loadConfig({ environment: fixture.environment }),
      loadRelayIdentity: () => Promise.resolve({ credential: { nodeId: "host" }, key: fixture.key }),
    }), 1);
    assert.partialDeepStrictEqual(JSON.parse(fixture.output[0]!), { code: "canary-timeout", closed: false });
    assert.match(success.stderr, /canary \(0s\)/iu);
    const malformed = await fixture.callCli(["--timeout-ms", "0"], args);
    assert.equal(malformed.exit, 2);
    assert.partialDeepStrictEqual(JSON.parse(malformed.stdout), { stage: "arguments", code: "invalid-canary-arguments" });
    fixture.hooks.canarySupported = false;
    const unsupported = await fixture.callCli([], args);
    assert.equal(unsupported.exit, 1);
    assert.partialDeepStrictEqual(JSON.parse(unsupported.stdout), { code: "start-only-unsupported", dispatch: "not dispatched" });
    const fields = ["kind", "name", "nodeId", "oneShot", "relay", "requestId", "startOnly", "workingDirectory"];
    assert.deepEqual(fixture.requests.map(value => Object.keys(value).sort()), [fields, fields, ["deadlineAt", ...fields]]);
    const deadlineRequest = fixture.requests[2];
    assert.equal(Number.isSafeInteger(deadlineRequest?.startOnly === true ? deadlineRequest.deadlineAt : undefined), true);
    assert.deepEqual((await readdir(fixture.stateRoot)).sort(), before);
  } finally { await fixture.close(); }
}));
