import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { agentTestJournalPath } from "@cairn/connector";
import type { DaemonFeedSource, FeedEventListener, FeedUnsubscribe, RawFeedEvent } from "@cairn/contract/fleet";
import { LocalMetadataFeedSource } from "../src/compose.ts";

void test("host local feed drops test agents and single pane events before roster and listener", (context) => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-sidecar-filter-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const journalPath = agentTestJournalPath(stateRoot);
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileSync(journalPath, JSON.stringify({
    runs: [{ runId: "run-1", runDir: join(stateRoot, "agent-tests", "runs", "run-1"), workspaceId: "ws-test", paneId: "pane-test", terminalId: "term-test", closeFailures: 0 }],
  }));

  let emit: FeedEventListener | undefined;
  const source: DaemonFeedSource = {
    nodeId: "node-host",
    heartbeatIntervalMs: 10_000,
    subscribe(listener: FeedEventListener): FeedUnsubscribe {
      emit = listener;
      return () => { emit = undefined; };
    },
  };
  const local = new LocalMetadataFeedSource({
    source,
    connectorStateRoot: stateRoot,
    rosterPath: join(stateRoot, "dispatch-roster.json"),
    diagnostics: () => undefined,
  });
  const received: RawFeedEvent[] = [];
  const unsubscribe = local.subscribe((event) => { received.push(event); }, {
    open: () => undefined,
    closed: () => undefined,
    error: () => undefined,
  });
  context.after(() => unsubscribe());

  emit?.({
    event: "agent.list",
    agents: [
      { pane_id: "pane-test", terminal_id: "term-test", workspace_id: "ws-test", agent: "claude", agent_status: "working" },
      { pane_id: "pane-real", terminal_id: "term-real", workspace_id: "ws-real", agent: "claude", agent_status: "idle" },
    ],
  });
  emit?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-test", workspace_id: "ws-test", agent_status: "working" } });
  emit?.({ event: "pane.agent_detected", data: { pane_id: "pane-test", workspace_id: "ws-test", agent: "claude" } });
  emit?.({ event: "pane.exited", data: { pane_id: "pane-test", workspace_id: "ws-test" } });
  emit?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-real", workspace_id: "ws-real", agent_status: "done" } });

  assert.equal(received.length, 2);
  assert.equal(received[0]?.event, "agent.list");
  assert.deepEqual(received[0].agents.map((agent) => agent.pane_id), ["pane-real"]);
  assert.equal(received[1]?.event, "pane.agent_status_changed");
  assert.equal(received[1].data.pane_id, "pane-real");
});
