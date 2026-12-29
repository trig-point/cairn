#!/usr/bin/env node
import { test } from "../support/fixtures.mts";

void test("journey: a slash command opens the agent's own picker, Escape from the terminal closes it, and a prompt still reaches the agent @smoke", async ({ harness, journeyBrowser }) => {
  const { agent, spawn } = journeyBrowser;
  await spawn.startLane(harness.plane!.members[0]!, "journey-slash");
  await agent.showChat();
  await agent.sendPrompt("/model");
  await agent.showTerminal();
  await agent.waitForTerminalText("Select Model");
  await agent.pressTerminalKey("Escape");
  await agent.waitForTerminalText("Journey picker closed");
  await agent.waitForTerminalTextGone("Select Model");
  await agent.showChat();
  await agent.sendPrompt("Reply after the picker closed");
  await agent.showTerminal();
  await agent.waitForTerminalText("Journey prompted reply");
});
