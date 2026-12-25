import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSpawnedMessage } from "@cairn/contract";
import { spawnRouteNotice, spawnTrustNotice, spawnTrustOutcome } from "../src/features/spawn/statusCopy.ts";
import type { SpawnRecord } from "../src/features/spawn/state.ts";

function spawnedMessage(
  trustSeeded?: AgentSpawnedMessage["trustSeeded"],
): AgentSpawnedMessage {
  return {
    type: "agent.spawned",
    requestId: "request-1847",
    nodeId: "machine-a",
    agentId: "terminal-a",
    name: "named-agent",
    startedState: "interactive_ready",
    sessionId: "session-a",
    paneId: "pane-a",
    parentAgentId: null,
    role: "lane",
    occurrenceId: "occurrence-a",
    ...(trustSeeded === undefined ? {} : { trustSeeded }),
  };
}

function acknowledgedRecord(
  trustSeeded?: AgentSpawnedMessage["trustSeeded"],
  kind = "claude",
): SpawnRecord {
  return {
    requestId: "request-1847",
    machine: "machine-a",
    name: "named-agent",
    kind,
    workingDirectory: "spawn/fresh-project",
    parentAgentId: null,
    parentNodeId: null,
    model: "",
    effort: "",
    sentAt: "2026-09-21T16:00:00.000Z",
    status: "acknowledged",
    stage: "started",
    spawnedAgent: spawnedMessage(trustSeeded),
  } satisfies SpawnRecord;
}

void test("a machine that reports nothing is never read as trusted or as failed", () => {
  // The control is the same record carrying an outcome, so not-reported is a reading, not silence.
  assert.equal(spawnTrustOutcome(acknowledgedRecord("seeded")), "seeded");

  assert.equal(spawnTrustOutcome(acknowledgedRecord()), "not-reported");
});

void test("a folder left untrusted says so rather than staying quiet", () => {
  const outsideRoot = spawnTrustNotice(acknowledgedRecord("outside-spawn-root"));
  const failed = spawnTrustNotice(acknowledgedRecord("failed"));
  assert.ok(outsideRoot !== null && /trust/iu.test(outsideRoot));
  assert.ok(failed !== null && /trust/iu.test(failed));
});

void test("a started Gemini lane names its route, and other starts name none", () => {
  const record = acknowledgedRecord();
  const on = (route: "gateway" | "own-login") => spawnRouteNotice({ ...record, spawnedAgent: { ...spawnedMessage(), route } });

  assert.equal(on("gateway"), "Started through the gateway");
  assert.equal(on("own-login"), "Started on own sign-in");
  assert.equal(spawnRouteNotice(record), null);
});
