import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import type { AgentStateMessage } from "@cairn/contract";
import type { ClaudeSessionStatusReading } from "@cairn/contract/fleet";

import {
  RESTING_CLAUDE_SESSION_READING,
  mapRawAgentSnapshot,
  type SnapshotMappingContext,
} from "../src/feed/mapping.ts";
import type { ScreenReadOutcome } from "../src/feed/input-inference.ts";
import type { DaemonAgentStatus, RawAgentSnapshot } from "../src/feed/types.ts";

const OCCURRENCE = "occurrence-1";
const EMPTY_PROMPT: ScreenReadOutcome = { kind: "empty-prompt" };

function contextFor(readsClaudeSessionStatus: boolean): SnapshotMappingContext {
  return { nodeId: "node-1", nameForTerminalId: () => undefined, readsClaudeSessionStatus };
}

function claudeAgent(
  status: DaemonAgentStatus,
  reading: ClaudeSessionStatusReading | undefined,
  agentKind = "claude",
): RawAgentSnapshot {
  return {
    terminal_id: "term-1",
    agent_status: status,
    agent: agentKind,
    pane_id: "w1:p1",
    workspace_id: "w1",
    name: "lane-1",
    agent_session: { source: `herdr:${agentKind}`, agent: agentKind, kind: "id", value: "session-1" },
    ...(reading === undefined ? {} : { claude_session_status: reading }),
  };
}

function mapped(
  snapshot: RawAgentSnapshot,
  readsClaudeSessionStatus: boolean,
  outcome: ScreenReadOutcome = EMPTY_PROMPT,
): AgentStateMessage | undefined {
  return mapRawAgentSnapshot(snapshot, OCCURRENCE, outcome, undefined, undefined, contextFor(readsClaudeSessionStatus));
}

function reading(message: AgentStateMessage | undefined): string {
  if (message === undefined) return "none";
  const background = message.background === true ? "+background" : "";
  const reason = message.unknownReason === undefined ? "" : `:${message.unknownReason}`;
  return `${message.state}${background}${reason}`;
}

void test("the resting table holds exactly these pairs", () => {
  // Written out by hand, not derived from the table (AGENTS.md, as-const tables).
  const expected: Readonly<Record<string, string>> = {
    busy: "screen",
    shell: "background",
    idle: "screen",
    waiting: "screen",
    unread: "unread",
  };
  assert.deepEqual({ ...RESTING_CLAUDE_SESSION_READING }, expected);
  assert.deepEqual(Object.keys(RESTING_CLAUDE_SESSION_READING).sort(), Object.keys(expected).sort());
});

const STATUSES: readonly DaemonAgentStatus[] = ["idle", "working", "blocked", "done"];
const STAMPS: readonly (ClaudeSessionStatusReading | undefined)[] = ["busy", "shell", "idle", "waiting", "unread", undefined];
const OUTCOMES: readonly ScreenReadOutcome[] = [
  { kind: "not-read" },
  { kind: "read-failed" },
  { kind: "empty-prompt" },
  { kind: "unrecognized" },
  { kind: "question", questionId: "q-1" },
];

void test("property: a stamp changes only a resting Claude reading on a machine that reads it", () => {
  fc.assert(fc.property(
    fc.constantFrom(...STATUSES),
    fc.constantFrom(...STAMPS),
    fc.constantFrom(...OUTCOMES),
    fc.constantFrom("claude", "codex"),
    fc.boolean(),
    (status, stamp, outcome, agentKind, capable) => {
      const today = reading(mapped(claudeAgent(status, undefined, agentKind), false, outcome));
      const actual = reading(mapped(claudeAgent(status, stamp, agentKind), capable, outcome));
      const resting = status === "idle" || status === "done";
      let expected = today;
      if (capable && resting && agentKind === "claude") {
        if (stamp === "shell") {
          expected = "running+background";
        } else if ((stamp === undefined || stamp === "unread") && today === "waiting") {
          expected = "unknown:background-unread";
        }
      }
      assert.equal(actual, expected, JSON.stringify({ status, stamp, outcome, agentKind, capable }));
    },
  ));
});
