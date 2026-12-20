import assert from "node:assert/strict";
import test from "node:test";
import { fenceHarness, HARNESS_NODE_ID } from "./fleet-fence-harness.mts";
import {
  createRemoteDirectoryListing,
} from "../src/directory/index.ts";

function directoryRequest(relativePath: string, nodeId: string): {
  type: "directory.list";
  requestId: string;
  nodeId: string;
  relativePath: string;
} {
  return {
    type: "directory.list",
    requestId: `directory-${nodeId}-${relativePath || "root"}`,
    nodeId,
    relativePath,
  };
}

function directoryReadCaller(nodeId: string) {
  return {
    sessionKey: { nodeId, sessionId: "directory-read" },
    ownerId: "directory-read",
    epoch: 0,
  } as const;
}

void test("returns a connected remote listing with every connector result field; red: the port drops result fields", async () => {
  const harness = await fenceHarness();
  try {
    await harness.settle();
    const remote = createRemoteDirectoryListing({
      authority: harness.authority,
      capabilitiesFor: () => ["directory.list"],
      callDeadlineMs: 5_000,
      callerForNode: directoryReadCaller,
      clock: harness.clock.now,
    });
    const responsePromise = remote.list(directoryRequest("projects", HARNESS_NODE_ID));

    await harness.settle();
    assert.equal(harness.dispatcher.sentFrames.length, 1);
    const frame = harness.dispatcher.sentFrames[0];
    assert.notEqual(frame, undefined);
    if (frame === undefined) return;
    assert.equal(frame.action, "directory.list");
    assert.deepEqual(frame.payload, { relativePath: "projects" });
    harness.dispatcher.settle(HARNESS_NODE_ID, {
      requestId: frame.requestId,
      action: "directory.list",
      outcome: "ok",
      cause: "reply",
      result: {
        relativePath: "projects",
        absolutePath: "/remote/spawn-root/projects",
        directories: [{ name: "alpha", relativePath: "alpha" }, { name: "beta", relativePath: "beta" }],
        truncated: true,
      },
    });

    assert.deepEqual(await responsePromise, {
      type: "directory.listing",
      requestId: "directory-node-alpha-projects",
      nodeId: HARNESS_NODE_ID,
      relativePath: "projects",
      absolutePath: "/remote/spawn-root/projects",
      directories: [{ name: "alpha", relativePath: "alpha" }, { name: "beta", relativePath: "beta" }],
      truncated: true,
    });
  } finally {
    await harness.stop();
  }
});

void test("rejects traversal through the shared grammar before authority dispatch; red: dispatch occurs before path validation", async () => {
  const harness = await fenceHarness();
  try {
    const remote = createRemoteDirectoryListing({
      authority: harness.authority,
      capabilitiesFor: () => ["directory.list"],
      callDeadlineMs: 5_000,
      callerForNode: directoryReadCaller,
      clock: harness.clock.now,
    });

    const responsePromise = remote.list(directoryRequest("../outside", HARNESS_NODE_ID));
    await harness.settle();
    const dispatchedFrame = harness.dispatcher.sentFrames.at(-1);
    if (dispatchedFrame !== undefined) {
      harness.dispatcher.settle(HARNESS_NODE_ID, {
        requestId: dispatchedFrame.requestId,
        action: "directory.list",
        outcome: "refused",
        cause: "reply",
        reason: "not-connected",
      });
    }
    const response = await responsePromise;

    assert.equal(response.type, "error");
    if (response.type === "error") {
      assert.equal(response.code, "path-outside-root");
    }
    assert.equal(harness.dispatcher.sentFrames.length, 0);
  } finally {
    await harness.stop();
  }
});
