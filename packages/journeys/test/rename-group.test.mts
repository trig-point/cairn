#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "../support/fixtures.mts";

void test("journey 3: renamed lane and group membership survive a reload @regression", async ({ harness, journeyBrowser }) => {
  const plane = harness.plane!;
  const { agent, rail, spawn } = journeyBrowser;
  await spawn.startLane(plane.members[0]!, "journey-original");
  await agent.rename("journey-renamed");
  await rail.createGroup("journey-group");
  await rail.moveLane("journey-renamed", "journey-group");
  await rail.waitForLane("journey-renamed", "journey-group");
  await agent.reload("journey-renamed");
  await rail.expandGroup("journey-group");
  await rail.waitForLane("journey-renamed", "journey-group");
  assert.equal(await rail.laneCount("journey-renamed", "journey-group"), 1);
  assert.equal(await rail.laneCount("journey-original"), 0);
});
