#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";

void test("journey: reloading a running lane's screen repaints its whole terminal without a reset notice @smoke", async ({ harness, journeyBrowser }) => {
  const { agent, page, spawn } = journeyBrowser;
  await spawn.startLane(harness.plane!.members[0]!, "journey-reload");
  await agent.showChat();
  await agent.sendPrompt("Reply before the reload");
  await agent.showTerminal();
  await agent.waitForTerminalText("Journey prompted reply");
  await agent.reload("journey-reload");
  await agent.showTerminal();
  await page.locator('[data-terminal-state="attached"]').waitFor();
  // The lane prints nothing after the reload, so both lines can only come from the repainted screen.
  await agent.waitForTerminalText("Journey stand-in reply");
  await agent.waitForTerminalText("Journey prompted reply");
  assert.equal(await page.locator("[data-epoch-reason]").count(), 0, "The reloaded terminal must not state a screen reset");
});
