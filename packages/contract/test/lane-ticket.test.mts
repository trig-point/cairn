import assert from "node:assert/strict";
import test from "node:test";
import { parseRawFeedEvent } from "../src/fleet/feed-frames.ts";
import { parseSpawnRelayRequest } from "../src/fleet/spawn-relay.ts";
import { isLaneTicketKey } from "../src/fleet/lane-ticket.ts";
import { agentStateSchema } from "../src/generated/validators.ts";
import { parseSidecarFrame } from "../src/fleet/uplink-wire.ts";

const relayRequest = { relay: 1, name: "lane", kind: "claude", workingDirectory: ".", keepOpen: false, firstPrompt: "brief",
  placement: { mode: "explicit", version: "1", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", nodeId: "target" } } as const;

function startPayload(ticket: unknown): unknown {
  const frame = parseSidecarFrame(JSON.stringify({ type: "connector.action.request", requestId: "request-1", nodeId: "node-1",
    budgetMs: 5_000, fence: 1, daemonGeneration: 1, action: "agent.start",
    payload: { paneId: "pane-1", name: "lane", kind: "claude", args: [], ticket } }));
  return frame.type === "connector.action.request" && frame.action === "agent.start" ? frame.payload.ticket : "not agent.start";
}

function reportedTicket(ticket: unknown): unknown {
  const event = parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "term-1", pane_id: "w1:p1", workspace_id: "w1",
    agent_status: "idle", lane_ticket: ticket }] });
  return event.event === "agent.list" ? event.agents[0]?.lane_ticket : "not agent.list";
}

void test("an unusable ticket is dropped on the relay, agent.start and the fleet report, and never refuses the frame", () => {
  const readings = ["CAI-5425", "TRK-12", "cai-5425", `CAI-${"9".repeat(40)}`, 5425, null].map((ticket): unknown[] => [
    ticket, (parseSpawnRelayRequest(JSON.stringify({ ...relayRequest, ticket })) as { ticket?: string }).ticket, startPayload(ticket), reportedTicket(ticket)]);
  assert.deepEqual(readings, [
    // Test contract corrected because: CAI-6085 accepts a ticket key from any Linear team, so TRK-12 now passes on every leg.
    ["CAI-5425", "CAI-5425", "CAI-5425", "CAI-5425"], ["TRK-12", "TRK-12", "TRK-12", "TRK-12"],
    ...["cai-5425", `CAI-${"9".repeat(40)}`, 5425, null].map(ticket => [ticket, undefined, undefined, undefined]),
  ]);
});

void test("a lane ticket key is one capital letter, capitals or digits, a dash and digits, 32 characters at most, on every leg and the browser validator", () => {
  const accepted = ["W-1", "A-1", "WAR-205", "FIR-12", "AB-9", "ENG2-7", `ABCDEFGHIJK-${"1".repeat(20)}`, `CAI-${"9".repeat(28)}`];
  const refused = [`CAI-${"9".repeat(29)}`, "war-205", "WAR-", "WAR-1a", "-1", "1AB-2", "WAR_205", "WAR-205 ", "WA R-1", "WAR--1", ""];
  assert.deepEqual(accepted.map(key => key.length <= 32), accepted.map(() => true));
  assert.equal(refused[0]?.length, 33);
  assert.deepEqual([...accepted, ...refused].map(isLaneTicketKey), [...accepted.map(() => true), ...refused.map(() => false)]);
  for (const key of [...accepted, ...refused]) {
    const expected = accepted.includes(key) ? key : undefined;
    const browserReading = agentStateSchema.shape.ticket.safeParse({ status: "known", key }).success ? key : undefined;
    assert.deepEqual([startPayload(key), reportedTicket(key), browserReading], [expected, expected, expected], key);
  }
});
