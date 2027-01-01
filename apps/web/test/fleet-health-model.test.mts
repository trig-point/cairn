import assert from "node:assert/strict";
import test from "node:test";

import {
  evidenceCurrent, healthClock, laneSignInHelp, memberFeedState, reviewSignInHelp,
  type LaneReading, type ReviewReading, type ServiceReading,
} from "../src/features/fleet/health/model.ts";

const host: ServiceReading = {
  kind: "host", nodeId: "host-fixture", source: "host-reply", state: "live", ageMs: 0, expiresInMs: 15_000,
};
const lane: LaneReading = {
  nodeId: "member-fixture", agent: "claude", setup: "present", qualification: "allowed", authMode: "own-login",
  providerAcceptance: "unverified", ageMs: 0, expiresInMs: 40_000,
  localSignIn: { state: "signed-out", source: "launch-preflight", ageMs: 4_000, expiresInMs: 10_000 },
};
const review: ReviewReading = {
  nodeId: lane.nodeId, seat: "codex-gpt-6.2-sol", platform: "supported", policy: "allowed", version: "qualified",
  requiredAuthMode: "codex-chatgpt-file", login: "unqualified", providerAcceptance: "unverified", ageMs: 0, expiresInMs: 90_000,
};

void test("host silence expires dependent evidence and login expires independently", () => {
  const live = healthClock([host], 100, 10_099, true);
  assert.equal(laneSignInHelp(lane, live), "claude");
  const loginExpired = healthClock([host], 100, 10_100, true);
  assert.equal(evidenceCurrent(lane, loginExpired), true);
  assert.equal(laneSignInHelp(lane, loginExpired), undefined);
  const hostExpired = healthClock([host], 100, 15_100, true);
  assert.equal(evidenceCurrent(review, hostExpired), false);
  assert.equal(reviewSignInHelp(review, hostExpired), undefined);
  assert.equal(healthClock([host], 100, 101, false).hostCurrent, false);
  assert.equal(healthClock([], 100, 101, true).hostCurrent, false);
});

void test("manual help applies only to qualifying local credential profiles", () => {
  const clock = healthClock([host], 100, 101, true);
  assert.equal(reviewSignInHelp(review, clock), "codex");
  assert.equal(reviewSignInHelp({ ...review, seat: "sonnet" }, clock), undefined);
  assert.equal(laneSignInHelp({ ...lane, authMode: "gateway" }, clock), undefined);
  assert.equal(laneSignInHelp({ ...lane, setup: "missing" }, clock), undefined);
  assert.equal(reviewSignInHelp({ ...review, platform: "process-containment-unavailable" }, clock), undefined);
  assert.equal(reviewSignInHelp({ ...review, version: "unsupported" }, clock), undefined);
  assert.equal(reviewSignInHelp({ ...review, policy: "unavailable" }, clock), undefined);
  assert.equal(reviewSignInHelp({ ...review, login: "signed-in" }, clock), undefined);
});

void test("member health follows the held agent feed at 11 seconds and the confirmed loss", () => {
  const clock = healthClock([host], 0, 11_000, true);
  const reading: ServiceReading = { kind: "member-feed", nodeId: "orbit", source: "feed-authority",
    state: "stale", reason: "expired", ageMs: 11_000, expiresInMs: 0 };
  const held = { machine: "orbit", feed: "live" as const, since: null, reason: "Reconnecting to orbit." };
  assert.equal(memberFeedState(reading, clock, held), "live");
  assert.equal(memberFeedState(reading, clock, { machine: "orbit", feed: "live", since: null }), "stale");
  assert.equal(memberFeedState({ ...reading, state: "unavailable", reason: "feed-unavailable", expiresInMs: 10_000 },
    { ...clock, elapsedMs: 0 }, { machine: "orbit", feed: "unreachable", since: "now" }), "unavailable");
  assert.equal(memberFeedState(reading, { ...clock, hostCurrent: false }, held), "stale");
});
