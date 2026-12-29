#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";

void test("journey 2: terminal shows the selected lane output @smoke", async ({ harness, journeyBrowser }) => {
  const plane = harness.plane!;
  const { agent, spawn } = journeyBrowser;
  await spawn.startLane(plane.members[0]!, "journey-terminal");
  await agent.showTerminal();
  await agent.waitForTerminalText("Journey stand-in reply");
  await agent.showChat();
  await agent.sendPrompt("Reply with the terminal marker");
  await agent.showTerminal();
  await agent.waitForTerminalText("Journey prompted reply");
  assert.match(await agent.terminalText(), /Journey prompted reply/u);
});
