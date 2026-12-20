import assert from "node:assert/strict";
import test from "node:test";
import { DirectoryListingStore } from "../src/features/spawn/directory.ts";

void test("directory listing store correlates replies by request and key", () => {
  const store = new DirectoryListingStore();
  store.begin("request-1", "node-a", "");
  assert.equal(store.get("node-a", "")?.kind, "pending");
  assert.equal(store.receive({
    type: "directory.listing",
    requestId: "request-1",
    nodeId: "node-a",
    relativePath: "",
    absolutePath: "/workspace",
    directories: [{ name: "project", relativePath: "project" }],
    truncated: false,
  }), true);
  assert.equal(store.get("node-a", "")?.kind, "listing");
  assert.equal(store.get("node-b", ""), undefined);
});

void test("connection loss settles pending directory requests as unknown", () => {
  const store = new DirectoryListingStore();
  store.begin("request-1", "node-a", "projects");
  store.markConnectionLost("socket closed");
  assert.deepEqual(store.get("node-a", "projects"), { kind: "unknown", message: "socket closed" });
});

void test("a request-local failure leaves other directory requests pending", () => {
  const store = new DirectoryListingStore();
  store.begin("request-a", "node-a", "projects");
  store.begin("request-b", "node-b", "projects");
  assert.equal(store.markRequestUnknown("request-a", "socket send failed"), true);
  assert.deepEqual(store.get("node-a", "projects"), { kind: "unknown", message: "socket send failed" });
  assert.equal(store.get("node-b", "projects")?.kind, "pending");
});

void test("reset fences a late reply for the request it settled", () => {
  const store = new DirectoryListingStore();
  store.begin("request-reset", "node-a", "projects");
  store.reset();
  assert.equal(store.receive({
    type: "directory.listing",
    requestId: "request-reset",
    nodeId: "node-a",
    relativePath: "projects",
    absolutePath: "/workspace/projects",
    directories: [],
    truncated: false,
  }), false);
  assert.deepEqual(store.get("node-a", "projects"), {
    kind: "unknown",
    message: "session reset while listing",
  });
});

void test("a late reply for the previous machine cannot fill the current machine", () => {
  const store = new DirectoryListingStore();
  store.begin("request-a", "node-a", "projects");
  store.begin("request-b", "node-b", "projects");
  store.receive({
    type: "directory.listing",
    requestId: "request-a",
    nodeId: "node-a",
    relativePath: "projects",
    absolutePath: "/workspace/projects",
    directories: [],
    truncated: false,
  });
  assert.equal(store.get("node-a", "projects")?.kind, "listing");
  assert.equal(store.get("node-b", "projects")?.kind, "pending");
});
