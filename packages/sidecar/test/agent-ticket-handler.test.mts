import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { TrackedItem } from "@cairn/contract/tracked-work";
import { LeaseRegistry } from "../src/lease/index.ts";
import { AgentTicketHandler } from "../src/ticket/index.ts";
import { claimsFromRoster, ticketIndex } from "../src/tracked-work-owners.ts";
import type { ItemEvidence } from "../src/tracked-work-state.ts";
import { identityHarness, IDENTITY_NODE_ID, latestState, until } from "./cairn-agent-id-harness.mts";

const OWNER = { ownerId: "ticket-owner" };
const LANE_ID = "a0000000-0000-4000-8000-000000000001";
const issue = (identifier: string) => ({ issueRef: { connectionId: "linear", externalId: identifier }, presence: "present", identifier });
const TRACKED = ticketIndex([{ item: { itemId: "board", abandonment: null } as unknown as TrackedItem, evidence: { project: [], links: [], merges: [],
  membership: [{ confirmed: { sequence: 1, outcome: "read", snapshot: { members: [issue("CAI-1"), issue("CAI-2")] } } }] } as unknown as ItemEvidence }]);

/** A real connector and start store behind the uplink, with one lane it launched and bound to LANE_ID. */
async function ticketWorld(context: TestContext) {
  const harness = await identityHarness({ laneTickets: true });
  context.after(() => harness.stop());
  const pane = await harness.port.createPane(IDENTITY_NODE_ID, "/work", OWNER);
  await harness.port.startAgent(IDENTITY_NODE_ID, pane, { name: "build-1", kind: "claude", args: [], workingDirectory: "/work",
    cairnAgentId: LANE_ID, deadlineMs: performance.now() + 20_000 }, OWNER);
  await until(() => latestState(harness.states, pane.paneId)?.cairnAgentIdStatus === "bound", "the bound lane");
  let connected = true;
  const confirmed: (string | undefined)[] = [];
  const handler = new AgentTicketHandler({ authority: harness.authority, feed: harness.consumer, callDeadlineMs: 10_000,
    capabilitiesFor: harness.capabilitiesFor, isConnectedFor: () => connected,
    onConfirmed: (_agent, ticket) => { confirmed.push(ticket); } });
  let sequence = 0;
  const change = async (ticket: string, paneId = pane.paneId, occurrenceId?: string, current = () => true): Promise<string> => {
    const state = latestState(harness.states, paneId);
    assert.ok(state);
    const message = { type: "agent.ticket.set", requestId: `change-${String(sequence += 1)}`, nodeId: IDENTITY_NODE_ID,
      agentId: state.agentId, occurrenceId: occurrenceId ?? state.occurrenceId, ticket } as const;
    const reply = await handler.handle(message, "changer", current);
    return reply.type === "agent.ticket.set.result" ? reply.outcome : reply.type === "error" ? reply.code : reply.type;
  };
  const claimed = () => claimsFromRoster(harness.consumer.getRoster(), new Set([IDENTITY_NODE_ID]), TRACKED).map(({ lane, ticketKey }) => [lane.name, ticketKey]);
  return { harness, pane, change, claimed, confirmed, disconnect: () => { connected = false; } };
}

void test("a changed ticket moves the lane's claim to the new ticket while the operator's lease on the lane stays untouched", async (context) => {
  const { harness, change, claimed, confirmed, pane } = await ticketWorld(context);
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined, schedule: () => () => undefined });
  harness.authority.observeLeases(leases);
  const key = { nodeId: IDENTITY_NODE_ID, sessionId: latestState(harness.states, pane.paneId)?.sessionId ?? "" };
  assert.equal(leases.claim(key, "operator", "operator-claim").type, "lease.granted");
  for (const ticket of ["CAI-1", "CAI-2"]) {
    assert.equal(await change(ticket), "updated");
    await until(() => claimed()[0]?.[1] === ticket, `the claim on ${ticket}`);
    assert.deepEqual(claimed(), [["build-1", ticket]]);
  }
  assert.deepEqual(harness.changedTickets(), { [LANE_ID]: "CAI-2" });
  assert.deepEqual(confirmed, ["CAI-1", "CAI-2"]);
  assert.ok(leases.authorizeSessionMutation(key, "operator", 1).ok, "the operator still holds the first lease epoch");
});

void test("a ticket change that cannot apply is refused by name and writes nothing", async (context) => {
  const { harness, pane, change, confirmed, disconnect } = await ticketWorld(context);
  const elsewhere = harness.world.resumeElsewhere("claude", "10000000-0000-4000-a000-000000000001");
  await until(() => latestState(harness.states, elsewhere) !== undefined, "the unbound agent");
  assert.equal(await change("CAI-2", elsewhere), "unbound");
  assert.equal(await change("CAI-2", pane.paneId, "an-earlier-occurrence"), "target-not-found");
  assert.equal(await change("CAI-2", pane.paneId, undefined, () => false), "unauthorized");
  harness.world.roles.set(pane.paneId, "orchestrator");
  harness.world.publish();
  await until(() => latestState(harness.states, pane.paneId)?.role === "orchestrator", "the orchestrator role");
  assert.equal(await change("CAI-2"), "not-lane");
  harness.world.roles.set(pane.paneId, "lane");
  harness.world.publish();
  await until(() => latestState(harness.states, pane.paneId)?.role === "lane", "the lane role");
  // The host has not heard of the new occupant, so only the machine's own fresh list can refuse it.
  const occupant = harness.world.panes.get(pane.paneId)?.agent;
  assert.ok(occupant);
  occupant.session = "20000000-0000-4000-a000-000000000002";
  assert.equal(await change("CAI-2"), "target-not-found");
  disconnect();
  assert.equal(await change("CAI-2"), "machine-not-connected");
  assert.deepEqual([harness.changedTickets(), confirmed], [{}, []]);
  const storeless = await identityHarness();
  context.after(() => storeless.stop());
  assert.equal(storeless.capabilitiesFor(IDENTITY_NODE_ID).includes("agent.ticket.set"), false, "a machine without a start store does not offer it");
});

void test("a reply lost after the commit reads unconfirmed, and the machine keeps the new ticket", async (context) => {
  const { harness, change } = await ticketWorld(context);
  let dropped = false;
  harness.world.onRefresh = () => { dropped = harness.dropUplink(); };
  assert.equal(await change("CAI-2"), "delivery-unconfirmed");
  assert.ok(dropped, "the connection was cut after the commit");
  assert.deepEqual(harness.changedTickets(), { [LANE_ID]: "CAI-2" });
});

void test("only a ticket change whose result never came is reported as unconfirmed", async () => {
  const lane = { nodeId: "a", message: { agentId: "lane", cairnAgentIdStatus: "bound" } };
  const heard: string[] = [];
  for (const outcome of ["unknown", "refused"]) {
    const handler = new AgentTicketHandler({
      authority: { dispatch: () => ({ kind: "dispatched", settled: Promise.resolve({ settlement: { outcome, reason: "no" } }) }) },
      feed: { getRoster: () => [lane], lookupKillTarget: () => ({ occurrenceId: "o", paneId: "p", terminalId: "t", sessionId: null }) },
      capabilitiesFor: () => ["agent.ticket.set"], isConnectedFor: () => true, callDeadlineMs: 10_000,
      onConfirmed: () => heard.push(`${outcome}: confirmed`), onUnconfirmed: () => heard.push(`${outcome}: unconfirmed`),
    } as unknown as ConstructorParameters<typeof AgentTicketHandler>[0]);
    await handler.handle({ type: "agent.ticket.set", requestId: "r", nodeId: "a", agentId: "lane", occurrenceId: "o", ticket: "CAI-2" }, "changer", () => true);
  }
  assert.deepEqual(heard, ["unknown: unconfirmed"]);
});
