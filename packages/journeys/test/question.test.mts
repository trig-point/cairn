#!/usr/bin/env node
import { test } from "../support/fixtures.mts";

void test("journey: an agent's question is answered in the web app and the agent continues with that answer @smoke", async ({ harness, journeyBrowser }) => {
  const { agent, spawn } = journeyBrowser;
  await spawn.startLane(harness.plane!.members[0]!, "journey-question");
  await agent.showChat();
  await agent.sendPrompt("Ask journey question");
  await agent.answerQuestion("Right");
  await agent.waitForChatText("Journey answer received: Right");
  await agent.waitForIdle();
});
