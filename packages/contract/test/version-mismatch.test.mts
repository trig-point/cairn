import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readReleaseBuild } from "../src/config.ts";
import {
  CONNECTOR_PROTOCOL_VERSION,
  RELEASE_BUILD_NOT_REPORTED,
  RELEASE_BUILD_UNKNOWN,
  RELEASE_BUILD_UNREADABLE,
  parseConnectorFrame,
  readConnectorHelloVersion,
  versionMismatchCloseReason,
} from "../src/fleet.ts";
import { parseServerMessage } from "../src/index.ts";

const BUILD = "0123456789abcdef0123456789abcdef01234567";

function helloText(fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    ...fields,
  });
}

void test("the version reader names version and build without the full parse", () => {
  assert.deepEqual(readConnectorHelloVersion(helloText({ build: BUILD })), {
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    build: BUILD,
  });
  assert.deepEqual(
    readConnectorHelloVersion(JSON.stringify({ type: "connector.hello", protocolVersion: 99 })),
    { protocolVersion: 99, build: RELEASE_BUILD_NOT_REPORTED },
    "a hello the full parse refuses still names its version",
  );
  assert.deepEqual(
    readConnectorHelloVersion(helloText({ protocolVersion: 3, build: "not a build" })),
    { protocolVersion: 3, build: RELEASE_BUILD_UNREADABLE },
  );
  for (const text of [
    "not json",
    "[]",
    JSON.stringify({ type: "connector.feed.status", protocolVersion: 3 }),
    helloText({ protocolVersion: -1 }),
    helloText({ protocolVersion: 1.5 }),
    helloText({ protocolVersion: "7" }),
  ]) {
    assert.equal(readConnectorHelloVersion(text), undefined, text);
  }
});

void test("both hello readers name a known operating system and read any other value as not reported", () => {
  const systemsOf = (fields: Record<string, unknown>) => {
    const parsed = parseConnectorFrame(helloText(fields));
    return [readConnectorHelloVersion(helloText(fields))?.os, parsed.type === "connector.hello" ? parsed.os : "no hello"];
  };
  for (const os of ["darwin", "linux", "win32"]) assert.deepEqual(systemsOf({ os }), [os, os]);
  for (const fields of [{}, { os: "freebsd" }, { os: "" }, { os: null }, { os: 1 }]) {
    assert.deepEqual(systemsOf(fields), [undefined, undefined], JSON.stringify(fields));
  }
});

void test("the mismatch close reason names both protocol versions", () => {
  const reason = versionMismatchCloseReason(5, 7);
  assert.equal(reason, "connector protocol version 5 is not 7");
});

void test("a version-mismatch status requires both sides, and no other status may carry them", () => {
  const versionMismatch = {
    connector: { protocolVersion: 5, build: RELEASE_BUILD_NOT_REPORTED },
    plane: { protocolVersion: 7, build: BUILD },
  };
  const parsed = parseServerMessage({
    type: "agent.feed.status",
    status: "feed-unavailable",
    reason: "connector protocol version 5 is not 7",
    unavailable: "version-mismatch",
    versionMismatch,
  });
  assert.equal(parsed.type, "agent.feed.status");
  assert.deepEqual(parsed.type === "agent.feed.status" ? parsed.versionMismatch : undefined, versionMismatch);

  assert.throws(() => parseServerMessage({
    type: "agent.feed.status",
    status: "feed-unavailable",
    unavailable: "version-mismatch",
  }));
  assert.throws(() => parseServerMessage({
    type: "agent.feed.status",
    status: "feed-unavailable",
    unavailable: "offline",
    versionMismatch,
  }));
  assert.throws(() => parseServerMessage({
    type: "agent.feed.status",
    status: "feed-available",
    versionMismatch,
  }));
});

void test("the release build comes from the revision file at the checkout root, or is named unknown", (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-release-build-"));
  context.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const checkout = join(root, "checkout");
  const moduleDirectory = join(checkout, "packages", "connector", "dist");
  mkdirSync(moduleDirectory, { recursive: true });
  writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages: []\n");
  const warnings: string[] = [];
  const read = (): string => readReleaseBuild(moduleDirectory, (message) => warnings.push(message));

  // A revision file above the checkout belongs to something else and is never read.
  writeFileSync(join(root, "SOURCE_SHA.txt"), `${BUILD}\n`);
  assert.equal(read(), RELEASE_BUILD_UNKNOWN);
  assert.deepEqual(warnings, []);

  writeFileSync(join(checkout, "SOURCE_SHA.txt"), `${BUILD}\n`);
  assert.equal(read(), BUILD);

  writeFileSync(join(checkout, "SOURCE_SHA.txt"), "\n");
  assert.equal(read(), RELEASE_BUILD_UNREADABLE);
  writeFileSync(join(checkout, "SOURCE_SHA.txt"), "not a commit\n");
  assert.equal(read(), RELEASE_BUILD_UNREADABLE);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? "", /SOURCE_SHA\.txt does not hold a release build/);
});
