import assert from "node:assert/strict";
import test from "node:test";

import {
  listSpawnMachineOptions,
  updateSpawnDraft,
  emptySpawnDraft,
} from "../src/features/spawn/state.ts";
import {
  machineSupportsDirectoryListing,
  machineSupportsSpawn,
  missingDirectoryCapability,
  missingSpawnCapability,
} from "../src/features/spawn/capabilities.ts";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";

const remoteSpawnCapabilities = [
  "workspace.create",
  "agent.start",
  "pane.occupancy",
  "pane.readiness",
  "pane.close",
] as const;
const remoteAllCapabilities = [
  ...remoteSpawnCapabilities,
  "directory.list",
] as const;

function liveFeed(
  machine: string,
  actionCapabilities: readonly string[] | undefined,
): MachineFeed {
  return {
    machine,
    feed: "live",
    since: null,
    ...(actionCapabilities === undefined ? {} : { actionCapabilities }),
  };
}

function snapshotWithFeeds(feeds: MachineFeed[]): FleetSnapshot {
  return {
    agents: [],
    feeds,
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

void test("C3: a remote hello with the complete action set qualifies for spawn and browsing", () => {
  const feed = liveFeed("remote", remoteAllCapabilities);

  assert.equal(machineSupportsSpawn(feed), true);
  assert.equal(machineSupportsDirectoryListing(feed), true);
  assert.equal(missingSpawnCapability(feed), null);
  assert.equal(missingDirectoryCapability(feed), null);
});

void test("a live remote feed without action capabilities is disabled with a visible spawn reason", () => {
  const feed = liveFeed("remote", []);
  const machineOptions = listSpawnMachineOptions(snapshotWithFeeds([feed]));

  assert.deepEqual(machineOptions, [{
    machine: "remote",
    feed,
    disabled: true,
    statusText: "feed live; spawn unavailable",
  }]);
  assert.equal(
    missingSpawnCapability(feed),
    "This machine cannot act yet: its hello did not advertise the actions required to spawn.",
  );
});

void test("spawn and directory browsing show the reconnecting reason while the connector is away", () => {
  const feed = { ...liveFeed("remote", []), reason: "Reconnecting to remote." };
  assert.equal(missingSpawnCapability(feed), "Reconnecting to remote.");
  assert.equal(missingDirectoryCapability(feed), "Reconnecting to remote.");
});

void test("changing the machine clears the directory and keeps the parent selection", () => {
  // Test contract corrected because: a parent may now run on any machine, so only the working
  // directory belongs to the machine being spawned onto.
  const updatedDraft = updateSpawnDraft(
    {
      ...emptySpawnDraft,
      machine: "machine-a",
      workingDirectory: "/workspace/machine-a",
      parentAgentId: "parent-agent",
      parentNodeId: "machine-a",
      model: "",
      effort: "",
    },
    "machine",
    "machine-b",
  );

  assert.deepEqual(updatedDraft, {
    ...emptySpawnDraft,
    machine: "machine-b",
    parentAgentId: "parent-agent",
    parentNodeId: "machine-a",
    model: "",
    effort: "",
  });
});
