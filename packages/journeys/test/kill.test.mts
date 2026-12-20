#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";

void test("journey 4: kill removes one lane process tree while another still answers @smoke", async ({ harness, journeyBrowser }) => {
  const plane = harness.plane!;
  const { agent: agentPage, rail, spawn } = journeyBrowser;
  await spawn.startLane(plane.members[0]!, "journey-survivor");
  const survivorUrl = agentPage.url();
  await spawn.startLane(plane.members[0]!, "journey-kill");
  await agentPage.showChat();
  await agentPage.sendPrompt("Start journey child");
  const ready = await agentPage.chatText(/Journey child ready pid=\d+/u);
  const childPid = Number(ready.match(/pid=(\d+)/u)![1]);
  const before = await harness.processes.capture();
  const child = before.find((row) => row.pid === childPid);
  assert.ok(child, "Stand-in descendant must be running before kill");
  const agent = before.find((row) => row.pid === child.parent);
  assert.ok(agent, "Stand-in parent must be running before kill");
  const launcher = before.find((row) => row.pid === agent.parent);
  assert.ok(launcher, "Native launcher must be running before kill");
  const shell = before.find((row) => row.pid === launcher.parent);
  assert.ok(shell, "Lane shell must be running before kill");
  const tree = [shell];
  for (const parent of tree) {
    tree.push(...before.filter((row) => row.parent === parent.pid && !tree.some((known) => known.pid === row.pid)));
  }
  assert.ok(tree.length >= 2, "Kill must exercise a parent and its descendant");
  console.log(`KILL before=${JSON.stringify(tree.map(({ pid, parent, identity }) => ({ pid, parent, identity })))}`);
  await rail.waitForLaneRow("journey-kill", "attached");
  await agentPage.kill();
  while (true) {
    let inventory: Awaited<ReturnType<typeof harness.processes.capture>>;
    try { inventory = await harness.processes.capture(); }
    catch (error) { throw new Error("Killed lane process tree did not disappear", { cause: error }); }
    const remaining = tree.filter((recorded) => inventory.some((row) => row.pid === recorded.pid && row.identity === recorded.identity && !row.state.startsWith("Z")));
    if (remaining.length === 0) break;
    if (harness.signal.aborted) assert.fail(`Killed lane process tree survived: ${remaining.map((row) => row.pid).join(", ")}`);
  }
  await rail.waitForLaneRow("journey-kill", "detached");
  await agentPage.open(survivorUrl, "journey-survivor");
  await agentPage.showChat();
  await agentPage.sendPrompt("Reply after the other lane was killed");
  await agentPage.waitForChatText("Journey prompted reply");
  const after = await harness.processes.capture();
  const remaining = tree.filter((recorded) => after.some((row) => row.pid === recorded.pid && row.identity === recorded.identity && !row.state.startsWith("Z")));
  assert.deepEqual(remaining.map(({ pid, parent }) => ({ pid, parent })), [], "Killed lane process tree must be gone before harness cleanup");
  console.log("KILL after=[]; other lane answered");
});
