#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";
test.use({ standInWaitsForPrompt: true });
void test("journey: a prompt sent before the agent is ready reaches it exactly once @smoke", async ({ harness, journeyBrowser }) => {
  const { agent, page, spawn } = journeyBrowser;
  await spawn.startLane(harness.plane!.members[0]!, "journey-slow-start", false);
  await agent.showChat();
  assert.equal(await page.locator('[data-agent-status="idle"]').count(), 0, "The agent must not be ready when the early prompt is sent");
  await agent.sendPrompt("Journey early prompt");
  await agent.waitForChatText("Journey early prompt received count=1");
  await agent.waitForIdle();
  await agent.sendPrompt("Reply after the early prompt");
  await agent.waitForChatText("Journey prompted reply");
  assert.equal(await page.getByText("Journey early prompt received count=2", { exact: true }).count(), 0);
});
