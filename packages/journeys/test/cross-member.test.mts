#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "../support/fixtures.mts";
import WebSocket from "ws";
import { FLEET_REFUSAL_HEADER, FLEET_REFUSAL_REVOKED, machineSubprotocols } from "@cairn/contract/fleet";
import { standInScript, type JourneyHarness } from "../support/harness.mts";
import { PlaneClient } from "../support/client.mts";
import { bounded } from "../support/processes.mts";

test.use({ revokedCredential: true });

function laneProcesses<Row extends { command: string }>(inventory: readonly Row[], executable: string): Row[] {
  // Version probes share the lane executable without starting a session.
  return inventory.filter((row) => {
    const argumentsList = row.command.split(/\s+/u);
    return argumentsList.includes(executable) && argumentsList.includes("--session-id");
  });
}

void test("lane process inventory ignores CLI version probes and retains duplicate lanes @smoke", () => {
  const executable = standInScript("/tmp/cj-inventory");
  const lane = { pid: 101, command: `node ${executable} --session-id journey-session` };
  const duplicate = { pid: 102, command: lane.command };
  const probe = { pid: 103, command: `node ${executable} --version` };
  assert.deepEqual(laneProcesses([probe, lane, duplicate], executable), [lane, duplicate]);
});

async function roster(harness: JourneyHarness) {
  const client = new PlaneClient(harness.plane!.address, harness.signal);
  try {
    await client.connect();
    client.send({ type: "directory.resolve", requestId: "roster-barrier", nodeId: harness.plane!.members[1]!, path: "." });
    const reply = await client.wait((message) => "requestId" in message && message.requestId === "roster-barrier", "Roster barrier missing");
    assert.equal(reply.type, "directory.resolved");
    return {
      members: client.messages.filter((message) => message.type === "agent.feed.status").map((message) => ({ nodeId: message.nodeId, status: message.status })).sort((left, right) => String(left.nodeId).localeCompare(String(right.nodeId))),
      panes: client.messages.filter((message) => message.type === "agent.state"),
    };
  } finally { client.close(); }
}

void test("journey 5: revoked admission changes nothing and a web lane runs on member B @smoke", async ({ harness, journeyBrowser }) => {
  const plane = harness.plane!;
  const probe = harness.revokedProbe!;
  const beforeState = await readFile(probe.statePath, "utf8");
  const beforeRoster = await roster(harness);
  assert.deepEqual(beforeRoster.members.filter((member) => plane.members.includes(member.nodeId!)), plane.members.map((nodeId) => ({ nodeId, status: "feed-available" })));
  assert.deepEqual(beforeRoster.panes, []);
  const socket = new WebSocket(probe.url, [...machineSubprotocols(probe.secret)]);
  try {
    const refused = await bounded(new Promise<{ status: number | undefined; reason: string | string[] | undefined }>((resolve, reject) => {
      socket.on("error", reject);
      socket.once("open", () => reject(new Error("Revoked credential was admitted")));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve({ status: response.statusCode, reason: response.headers[FLEET_REFUSAL_HEADER] });
      });
    }), harness.signal);
    assert.deepEqual(refused, { status: 403, reason: FLEET_REFUSAL_REVOKED });
  } finally { socket.terminate(); }
  assert.equal(await readFile(probe.statePath, "utf8"), beforeState, "Revoked admission changed durable fleet state");
  assert.deepEqual(await roster(harness), beforeRoster, "Revoked admission changed members or pane roster");
  console.log("REFUSAL revoked credential: HTTP 403 revoked; fleet state and roster unchanged");
  const { agent, rail, spawn } = journeyBrowser;
  await spawn.startLane(plane.members[1]!, "journey-remote");
  await agent.showChat();
  await agent.waitForChatText("Journey stand-in reply");
  const inventory = await harness.processes.capture();
  const panes = laneProcesses(inventory, standInScript(harness.root));
  assert.equal(panes.length, 1, "Exactly one agent pane must run across both members");
  const pane = panes[0]!;
  const environment = process.platform === "linux" ? (await readFile(`/proc/${pane.pid}/environ`, "utf8")).split("\0") : pane.command.split(/\s+/u);
  assert.ok(environment.includes(`HOME=${harness.daemonHomes.get(plane.members[1]!)}`), "Lane pane must run on member B");
  assert.ok(!environment.includes(`HOME=${harness.daemonHomes.get(plane.members[0]!)}`), "No lane pane may run on member A");
  console.log("ROUTING one pane on B, none on A; Journey stand-in reply reached web chat");
  await agent.sendPrompt("Journey prompt for member B");
  await agent.waitForChatText("Journey prompted reply");
  await agent.sendPrompt("Ask journey question");
  await agent.answerQuestion("Right");
  await agent.waitForChatText("Journey answer received: Right");
  await rail.waitForLaneRow("journey-remote", "attached");
  await agent.kill();
  while (laneProcesses(await harness.processes.capture(), standInScript(harness.root)).length > 0) {
    if (harness.signal.aborted) assert.fail("Killed lane on member B survived");
  }
  await rail.waitForLaneRow("journey-remote", "detached");
  console.log("REMOTE prompt, answer and kill on B reached the lane; its row left the list");
});
