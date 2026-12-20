#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "../support/fixtures.mts";

void test("journey: a lane started from the menu's spawn form runs in the folder chosen with the picker @smoke", async ({ harness, journeyBrowser }) => {
  const member = harness.plane!.members[0]!;
  const folder = join(harness.daemonHomes.get(member)!, "journey-picked");
  await mkdir(folder);
  const { agent, spawn } = journeyBrowser;
  await spawn.startLaneFromMenu(member, "journey-picked-lane", "journey-picked");
  await agent.showChat();
  await agent.sendPrompt("Report journey folder");
  await agent.waitForChatText(`Journey folder: ${folder}`);
});
