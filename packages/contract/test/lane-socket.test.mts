import assert from "node:assert/strict";
import test from "node:test";
import { LANE_MESSAGE_TYPES, laneSenderSuffix, withLaneSender } from "../src/fleet.ts";

void test("a lane may send orchestration messages, parent and ticket changes, profile actions, operator ask and ruling requests, design decisions, tracked-work reads and the named director's tracked-work and role writes, and repository renames only", () => {
  const expected = [
    "agent.command.request",
    "agent.feed.subscribe",
    "agent.inbox.request",
    "agent.kill",
    "agent.message.request",
    "agent.parent.set",
    "agent.previous-conversation.request",
    "agent.restarts.request",
    "agent.spawn",
    "agent.spawn.managed",
    "agent.spawn.release",
    "agent.spawn.stuck.list",
    "agent.ticket.set",
    "corpus.discard",
    "corpus.inbox",
    "corpus.promote",
    "design-decision.request",
    "director.crew.request",
    "director.gateway.request",
    "director.inbox.request",
    "director.pane-size.request",
    "director.role.request",
    "director.startup-asks.request",
    "fleet-agents-request",
    "fleet.health.get",
    "gateway.move.agents.request",
    "gateway.pause.request",
    "lane-model-settings.request",
    "lane.copies.request",
    "lease.claim",
    "lease.release",
    "operator.ask.request",
    "operator.ruling.request",
    "profile.propose",
    "profile.read",
    "pull-request-agent.find",
    "pull-request-agent.request",
    "receipt-check.request",
    "report.status.get",
    "repository.rename.request",
    "review-model-settings.request",
    "session.prompt",
    "tracked-work.director.request",
    "tracked-work.lifted-stops.get",
    "tracked-work.may-start.get",
    "tracked-work.page.get",
    "tracked-work.pull-request.get",
    "tracked-work.pull-request.merge-check",
    "tracked-work.slice.get",
    "tracked-work.summary.get",
    "transcript.read",
    "usage.get",
    "workflow-change.request",
  ];
  assert.deepEqual([...LANE_MESSAGE_TYPES].sort(), expected);
});

void test("a lane prompt ends with the sending machine, after the reporter's send id", () => {
  assert.equal(laneSenderSuffix("member-a"), " [from member-a]");
  assert.equal(withLaneSender("REPORT lane DONE [send 0a1b]", "member-a"), "REPORT lane DONE [send 0a1b] [from member-a]");
});
