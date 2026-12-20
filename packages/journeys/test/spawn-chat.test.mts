#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";

void test("journey 1: start a lane on member A and stream its prompted reply into chat @smoke", async ({ harness, journeyBrowser }) => {
  const plane = harness.plane!;
  const { agent, spawn } = journeyBrowser;
  journeyBrowser.page.on("pageerror", (error) => console.error(`BROWSER ${error.message}`));
  await spawn.startLane(plane.members[0]!, "journey-chat");
  await agent.showChat();
  await agent.sendPrompt("Reply with the journey prompt marker");
  try {
    await agent.waitForChatText("Journey prompted reply");
  } catch (error) {
    if (!harness.signal.aborted) throw error;
    assert.fail(`Missing prompted reply in chat: Journey prompted reply; ${String(error)}`);
  }
  await agent.waitForIdle();
});
