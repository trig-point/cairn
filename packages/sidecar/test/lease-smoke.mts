#!/usr/bin/env node

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { LeaseGrantedMessage, LeaseRejectedMessage } from "@cairn/contract";
import {
  LeaseRegistry,
  type LeaseTransitionEvent,
} from "../src/lease/index.ts";

const SMOKE_TTL_MS = 40;
const EXPIRY_WAIT_MARGIN_MS = 30;
const key = { nodeId: "node-smoke", sessionId: "session-smoke" };
const registry = new LeaseRegistry({ ttlMs: SMOKE_TTL_MS });
const events: LeaseTransitionEvent[] = [];
registry.onLeaseEvent((leaseEvent) => events.push(leaseEvent));

const claimStartedAt = Date.now();
const claimResults = await Promise.all([
  Promise.resolve().then(() => registry.claim(key, "owner-a", "claim-a")),
  Promise.resolve().then(() => registry.claim(key, "owner-b", "claim-b")),
]);
const granted = claimResults.find(
  (claimResult): claimResult is LeaseGrantedMessage => claimResult.type === "lease.granted",
);
const rejected = claimResults.find(
  (claimResult): claimResult is LeaseRejectedMessage => claimResult.type === "lease.rejected",
);
if (granted === undefined || rejected === undefined) {
  assert.fail("the claim race did not produce one grant and one rejection");
}
const winnerId = granted.ownerId;
const loserId = winnerId === "owner-a" ? "owner-b" : "owner-a";
console.log(`claim ${winnerId}: granted epoch=${granted.epoch}`);
console.log(
  `claim ${loserId}: rejected reason=${rejected.reason} owner=${rejected.ownerId} epoch=${rejected.epoch}`,
);

const acceptedInput = registry.authorizeInput(key, winnerId, 1);
assert.equal(acceptedInput.ok, true);
console.log(`input ${winnerId} epoch=1: accepted`);
const staleInput = registry.authorizeInput(key, winnerId, 0);
assert.equal(staleInput.ok, false);
assert.equal(staleInput.reason, "stale-owner");
console.log(`input ${winnerId} epoch=0: rejected reason=${staleInput.reason}`);
const loserInput = registry.authorizeInput(key, loserId, 1);
assert.equal(loserInput.ok, false);
assert.equal(loserInput.reason, "no-lease");
console.log(`input ${loserId} epoch=1: rejected reason=${loserInput.reason}`);

await delay(SMOKE_TTL_MS + EXPIRY_WAIT_MARGIN_MS);
const expiryEvents = events.filter(
  (leaseEvent) => leaseEvent.kind === "released" && leaseEvent.reason === "expired",
);
assert.equal(expiryEvents.length, 1);
const expiryEvent = expiryEvents[0]!;
const expiredKey = expiryEvent.kind === "transferred" ? expiryEvent.toKey : expiryEvent.key;
console.log(
  `event expired session=${expiredKey.sessionId} epoch=${expiryEvent.epoch} deltaMs=${Date.now() - claimStartedAt}`,
);

const reclaimed = registry.claim(key, loserId, "claim-after-expiry");
assert.equal(reclaimed.type, "lease.granted");
assert.equal(reclaimed.epoch, 2);
console.log(`claim ${loserId}: granted epoch=${reclaimed.epoch}`);
