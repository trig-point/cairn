import assert from "node:assert/strict";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import type { SpawnRelayReply } from "@cairn/contract/fleet";
import { withSharedPowerShell } from "@cairn/host-service";
import { runLaneStartCommand } from "../src/lane-start.ts";
import { confirmedLaneReusable, confirmLanePlacement, lanePlacement, replayedLane, requestLanePlacement } from "../src/lane-placement.ts";
import { identity, managed, pins, prepareManagedStarts, laneStartFixtureHooks } from "./support/lane-start-fixture.mts";

const fixture = laneStartFixtureHooks(prepareManagedStarts);

for (const kind of ["codex", "muse"] as const) void test(`automatic placement confirms the offered node and route for ${kind}`, () => withSharedPowerShell(async () => {
  const { briefPath, requests, hooks, facts, plane, state, parent, runCli, callCli } = fixture();
  const start = kind === "codex" ? runCli : callCli;
  const automatic = ["start", "worker", "--kind", "codex", "--cwd", "work", "--model", pins.model, "--effort", pins.effort, "--brief", briefPath];
  let offered: string | undefined;
  hooks.onRelay = () => {
    const request = requests.at(-1);
    assert.ok(request && "placement" in request && request.placement.mode === "automatic");
    const { startId, confirmation } = request.placement;
    const route = { label: kind === "muse" ? "Muse gateway" : "Local login", revision: "f".repeat(64) };
    assert.deepEqual(request.profile, kind === "muse" ? null : { identity });
    const offer = { startId, kind, nodeId: facts.nodeId, route };
    if (confirmation === undefined) {
      hooks.reply = offered === startId ? { relay: 1, outcome: "placement", status: "replay" }
        : { relay: 1, outcome: "placement", status: "confirm", offer };
      offered = startId;
      return;
    }
    assert.deepEqual(confirmation, { ...offer, startId: offered });
    hooks.reply = { ...facts, outcome: "started" };
    plane.broadcast({ ...state, ...facts, name: "worker-cai-4200", cairnAgentIdStatus: "bound", cairnAgentId: facts.agentId,
      parentRef: { kind: "name", node: "host", value: parent.name } });
  };
  assert.match((await start(managed, automatic.map(value => value === "codex" ? kind : value))).stdout, /started worker-cai-4200 on member/u);
}));

void test("a new CLI process retries an unconfirmed start with its saved ID", () => withSharedPowerShell(async () => {
  const { facts, requests, hooks, lastPlacement, placementOffer, runCli, callCli, publishProfile, environment, agents, parent, plane } = fixture();
  const replayResult = { nodeId: facts.nodeId, agentId: facts.agentId, paneId: facts.paneId, occurrenceId: facts.occurrenceId,
    sessionId: null, name: "worker-cai-4200", parentAgentId: null, cairnAgentId: "original-cairn-id" };
  const before = requests.length;
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    hooks.reply = placement.confirmation === undefined
      ? { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }
      : { relay: 1, outcome: "delivery-unconfirmed" };
  };
  assert.match((await runCli(managed)).stderr, /repeat the same command and brief/u);
  await publishProfile("b".repeat(64));
  delete environment.CAIRN_TEST_APPROVAL;
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay", result: replayResult }; };
  const rotated = await runCli(managed);
  agents.shift();
  const handshakes = plane.handshakeHeaders.length;
  const departed = await callCli(managed);
  agents.unshift(parent);
  environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
  assert.match(rotated.stdout, /w1:p1.*\nCairn agent ID original-cairn-id/u);
  assert.match(departed.stdout, /w1:p1 \(grouping unconfirmed\)/u);
  assert.equal(plane.handshakeHeaders.length, handshakes);
  assert.deepEqual(requests.slice(before + 2), [requests[before], requests[before]]);
}));

void test("an offer or reusable refusal on replay leaves the start read-only", () => withSharedPowerShell(async () => {
  const { requests, hooks, lastPlacement, placementOffer, callCli } = fixture();
  const before = requests.length;
  for (const response of [{ relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(lastPlacement().placement.startId) },
    { relay: 1, outcome: "placement", status: "reusable", message: "Start already pending" }] as const) {
    hooks.onRelay = () => { hooks.reply = response; };
    assert.match((await callCli(managed)).stderr, /previous start is unconfirmed/u);
  }
  assert.deepEqual(requests.slice(before), [requests[before], requests[before]]);
}));

void test("a start refused for a missing sign-in or first start keeps no journal entry", () => {
  for (const code of ["claude-never-opened", "claude-signed-out", "codex-signed-out", "gemini-signed-out", "codex-sign-in-expired", "lane-team-not-connected"]) {
    assert.equal(confirmedLaneReusable(undefined as never, undefined as never, { relay: 1, outcome: "refused", code }), true, code);
  }
});

void test("a saved start replay prints the original release reason", () => withSharedPowerShell(async () => {
  const { requests, hooks, callCli } = fixture();
  const before = requests.length;
  hooks.onRelay = () => { hooks.reply = { relay: 1, outcome: "placement", status: "replay", message: "Reservation released by operator" }; };
  const replay = await callCli(managed);
  assert.equal(replay.exit, 1);
  assert.match(replay.stderr, /^cairn: placement: Reservation released by operator$/mu);
  assert.deepEqual(requests.slice(before), [requests[before]]);
}));

void test("a confirmed capacity refusal or new route allows a fresh preview", placementContext => withSharedPowerShell(async () => {
  const { args, requests, hooks, lastPlacement, placementOffer, callCli, clock, output, warnings, progress, root, options, facts, state, parent, plane } = fixture();
  const command = args.map(value => value === "worker" ? "capacity-worker" : value);
  const before = requests.length;
  let refusal: SpawnRelayReply | undefined;
  hooks.onRelay = () => {
    const { placement } = lastPlacement();
    const offer = placementOffer(placement.startId);
    hooks.reply = placement.confirmation !== undefined && refusal !== undefined
      ? refusal
      : { relay: 1, outcome: "placement", status: "confirm",
          offer: placement.confirmation === undefined ? offer : { ...offer, route: { ...offer.route, revision: "e".repeat(64) } } };
  };
  for (const message of ["Machine at lane capacity", "profile-unverified"]) {
    refusal = { relay: 1, outcome: "placement", status: "reusable", message };
    assert.ok((await callCli(managed, command)).stderr.includes(message), message);
  }
  await placementContext.test("a guarded start resends the same start while the machine is not connected, for about 15 s", async () => {
    refusal = { relay: 1, outcome: "refused", code: "machine-not-connected" };
    const sentBefore = requests.length;
    const started = clock.now();
    output.length = warnings.length = progress.length = 0;
    // Run in this process so the retry waits on the stepped clock; the approval checker reads the account home.
    const accountUserInfo = os.userInfo;
    os.userInfo = (() => ({ ...accountUserInfo(), homedir: root })) as typeof os.userInfo;
    syncBuiltinESMExports();
    try { assert.equal(await runLaneStartCommand([...command, ...managed], options), 1); }
    finally { os.userInfo = accountUserInfo; syncBuiltinESMExports(); }
    const confirmations = requests.slice(sentBefore).filter(request => "placement" in request && request.placement.confirmation !== undefined);
    assert.equal(confirmations.length, 11);
    assert.equal(new Set(confirmations.map(request => "placement" in request && request.placement.startId)).size, 1);
    assert.equal(clock.now() - started, 15_000);
    assert.ok(progress.join("").includes("cairn: waiting for the plane: machine-not-connected (3s)\n"), progress.join(""));
    assert.match(warnings.join("\n"), /machine-not-connected/u);
  });
  refusal = { relay: 1, outcome: "refused", code: "mcp-list-unavailable", message: "Codex MCP server list timed out" };
  const retryable = await callCli(managed, command);
  await placementContext.test("the CLI says an unreadable MCP list is safe to retry", () => {
    assert.deepEqual([retryable.exit, retryable.stderr.includes("Nothing started. Safe to retry.")], [1, true]);
  });
  // Same reply as the relay test "managed relay returns an unreadable MCP list, another Codex version or a recorded folder as a refusal" produces with the real recovery reader.
  refusal = { relay: 1, outcome: "refused", code: "codex-version-mismatch", message: "Codex 0.175.0 or newer required, found 0.174.0. (request=spawn-request-3)" };
  const mismatch = await callCli(managed, command);
  const mismatchId = lastPlacement().placement.startId;
  refusal = undefined;
  assert.match((await callCli(managed, command)).stderr, /Launch route changed/u);
  await placementContext.test("the CLI prints the Codex version line and keeps no journal entry", () => {
    assert.deepEqual([mismatch.exit, mismatch.stderr.split("\n").includes(
      "cairn: codex-version-mismatch: Codex 0.175.0 or newer required, found 0.174.0. (request=spawn-request-3)"),
    requests.slice(-2).map(request => "placement" in request && request.placement.startId !== mismatchId)], [1, true, [true, true]]);
  });
  assert.match((await callCli(managed, command)).stderr, /Launch route changed/u);
  const attempts = requests.slice(before).map(request => "placement" in request && request.placement.startId);
  // The machine-not-connected start sends its one confirmation 11 times under the same start ID.
  assert.deepEqual([attempts.length, new Set(attempts).size], [24, 7]);
  const runInProcess = async (argv: readonly string[]): Promise<Readonly<{ exit: number; stderr: string }>> => {
    output.length = warnings.length = progress.length = 0;
    const accountUserInfo = os.userInfo;
    os.userInfo = (() => ({ ...accountUserInfo(), homedir: root })) as typeof os.userInfo;
    syncBuiltinESMExports();
    try {
      const exit = await runLaneStartCommand([...argv, ...managed], options);
      return { exit, stderr: warnings.join("\n") };
    } finally {
      os.userInfo = accountUserInfo;
      syncBuiltinESMExports();
    }
  };
  refusal = {
    relay: 1, outcome: "refused", code: "gemini-model-mismatch",
    message: "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. (request=spawn-request-3)",
  };
  const geminiMismatch = await runInProcess(command);
  const geminiMismatchId = lastPlacement().placement.startId;
  refusal = undefined;
  assert.match((await runInProcess(command)).stderr, /Launch route changed/u);
  await placementContext.test("the CLI exits non-zero and prints both models on a Gemini model mismatch", () => {
    assert.deepEqual([
      geminiMismatch.exit,
      geminiMismatch.stderr.split("\n").includes(
        "cairn: gemini-model-mismatch: agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. (request=spawn-request-3)"),
      requests.slice(-2).map(request => "placement" in request && request.placement.startId !== geminiMismatchId),
    ], [1, true, [true, true]]);
  });
  const unprovedReply: SpawnRelayReply = {
    relay: 1, outcome: "placement", status: "consumed", nodeId: placementOffer("offer").nodeId,
    message: "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. It still runs in pane pane-1; close that pane.",
  };
  refusal = unprovedReply;
  const unprovedCommand = command.map((part) => part === "capacity-worker" ? "gemini-unproved" : part);
  const unprovedMismatch = await runInProcess(unprovedCommand);
  const unprovedStartId = lastPlacement().placement.startId;
  refusal = undefined;
  await runInProcess(unprovedCommand);
  const replayedStartId = lastPlacement().placement.startId;
  await placementContext.test("the CLI keeps the journal entry when an unproved Gemini mismatch leaves the agent running", () => {
    assert.deepEqual([
      unprovedMismatch.exit,
      unprovedMismatch.stderr.includes("It still runs in pane pane-1; close that pane."),
      confirmedLaneReusable(undefined as never, undefined as never, unprovedReply),
      replayedStartId === unprovedStartId,
    ], [1, true, false, true], unprovedMismatch.stderr);
  });
  await placementContext.test("a guarded start refused with stale-fence starts again from a fresh offer, or names the refusal", async () => {
    const fenceRefusal: SpawnRelayReply = { relay: 1, outcome: "refused", code: "stale-fence", message: "Pane w1:p1 was closed." };
    const relayHook = hooks.onRelay;
    const accountUserInfo = os.userInfo;
    os.userInfo = (() => ({ ...accountUserInfo(), homedir: root })) as typeof os.userInfo;
    syncBuiltinESMExports();
    try {
      for (const [name, settled, refusals, confirmationCount, exit] of [
        ["fence-worker", true, 1, 2, 0], ["fence-stuck", true, 3, 3, 1], ["fence-unsettled", false, 3, 1, 1],
      ] as const) {
        const sentBefore = requests.length;
        output.length = warnings.length = 0;
        hooks.fenceSettled = settled;
        let refused = 0;
        const startedIds = new Set<string>();
        let offers = 0;
        hooks.onRelay = () => {
          const { placement } = lastPlacement();
          if (placement.confirmation === undefined) {
            if (startedIds.has(placement.startId)) hooks.reply = { relay: 1, outcome: "placement", status: "replay" };
            else { offers++; hooks.reply = { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId) }; }
            return;
          }
          if (refused++ < refusals) { hooks.reply = fenceRefusal; return; }
          startedIds.add(placement.startId);
          hooks.reply = { ...facts, outcome: "started" };
          plane.broadcast({ ...state, ...facts, name: `${name}-cai-4200`, cairnAgentIdStatus: "bound", cairnAgentId: facts.agentId,
            parentRef: { kind: "name", node: parent.nodeId, value: parent.name } });
        };
        assert.equal(await runLaneStartCommand([...args.map(value => value === "worker" ? name : value), ...managed], options), exit,
          `${name}: ${warnings.join("\n")}`);
        const confirmations = requests.slice(sentBefore).filter(request => "placement" in request && request.placement.confirmation !== undefined);
        assert.equal(confirmations.length, confirmationCount, `${name}: confirmations sent`);
        assert.equal(offers, confirmationCount, `${name}: one fresh offer before each confirmation`);
        const startIds = confirmations.map(request => "placement" in request ? request.placement.startId : undefined);
        assert.equal(new Set(startIds).size, confirmationCount, `${name}: each attempt has its own start ID`);
        for (const request of confirmations) {
          assert.ok("placement" in request && request.placement.confirmation?.startId === request.placement.startId, `${name}: offer matches its attempt`);
        }
        if (exit === 0) assert.equal(output.filter(line => line.startsWith(`started ${name}-cai-4200 `)).length, 1, output.join("\n"));
        else assert.ok(warnings.includes("cairn: stale-fence: Pane w1:p1 was closed."), warnings.join("\n"));
        assert.equal(clock.pendingTimers(), 0);
      }
    } finally { os.userInfo = accountUserInfo; syncBuiltinESMExports(); hooks.fenceSettled = false; hooks.onRelay = relayHook; }
  });
  assert.doesNotMatch([...output, ...warnings].join("\n"), /PRIVATE-/u);
}));

void test("automatic placement refuses a mismatched offer or launch node", async () => {
  const { brief, facts } = fixture();
  const placement = lanePlacement(undefined);
  const request = { relay: 1, name: "placed", kind: "codex", workingDirectory: ".", oneShot: false, firstPrompt: brief, placement } as const;
  const offer = { startId: placement.startId, kind: "codex", nodeId: facts.nodeId, route: { label: "Own login", revision: "f".repeat(64) } };
  await assert.rejects(requestLanePlacement(request, () => Promise.resolve({ relay: 1, outcome: "placement", status: "confirm",
    offer: { ...offer, startId: lanePlacement(undefined).startId } }), () => assert.fail()), /lane-placement-invalid-offer/u);
  await assert.rejects(confirmLanePlacement(request, offer, () => Promise.resolve({ ...facts, outcome: "started", nodeId: "wrong-node" })),
    /lane-placement-unexpected-node/u);
});

void test("a start refused session-not-found keeps no journal entry", () => {
  assert.equal(confirmedLaneReusable(undefined as never, undefined as never, { relay: 1, outcome: "refused", code: "session-not-found" }), true);
});

void test("a replayed lane keeps the route its start was launched on", () => {
  const replayed = replayedLane({ relay: 1, outcome: "placement", status: "replay",
    result: { nodeId: "member", agentId: "agent", occurrenceId: "occurrence", paneId: "pane", route: "gateway", modelUnchecked: true } } as never);
  assert.equal("route" in replayed ? replayed.route : undefined, "gateway");
  assert.equal("modelUnchecked" in replayed ? replayed.modelUnchecked : undefined, true);
});
