import assert from "node:assert/strict";
import test from "node:test";

import { QueryClient } from "@tanstack/react-query";

import {
  clearStoredAuthToken,
  readStoredAuthToken,
  storeAuthToken,
  type AuthStorage,
} from "../src/app/auth.ts";
import { resetAppSessionState } from "../src/app/session.ts";
import { readRememberedAgent, rememberAgent } from "../src/app/layout/agentsViewTarget.ts";
import { leaseQueryKeys } from "../src/features/lease/queries/queryKeys.ts";
import { createUnclaimedLeaseState, LeaseStateStore } from "../src/features/lease/state.ts";
import { fleetQueryKeys } from "../src/features/fleet/queries/queryKeys.ts";
import { KillStateStore, renderedKillState } from "../src/features/kill/state.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { DirectoryListingStore } from "../src/features/spawn/directory.ts";
import { chatTranscriptCacheFor, resetChatTranscriptCaches } from "../src/features/chat/transcriptCache.ts";
import { floorTransport, SteppedClock } from "./support/transcript-test-support.mts";

class MemoryAuthStorage implements AuthStorage {
  private readonly values = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  public removeItem(key: string): void {
    this.values.delete(key);
  }
}

void test("forget reset leaves empty lease and fleet state for a second token", () => {
  const firstToken = "first-session-token";
  const secondToken = "second-session-token";
  const storage = new MemoryAuthStorage();
  const agentsViewStorage = new MemoryAuthStorage();
  rememberAgent({ kind: "session", selection: { sessionId: "session-a" } }, agentsViewStorage);
  const queryClient = new QueryClient();
  const leaseKey = { nodeId: "node-a", sessionId: "session-a" };
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("owner-a");
  leaseStore.beginClaim(leaseKey, "claim-a");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-a",
    sessionId: leaseKey.sessionId,
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
  });
  const fleetSource = new LiveFleetSource({
    initialSnapshot: {
      agents: [],
      feeds: [{ machine: "machine-a", feed: "live", since: null }],
      departures: [],
      transport: { state: "live", since: null, reason: null },
    },
  });
  storeAuthToken(firstToken, storage);
  const unsubscribeLeaseQuery = leaseStore.subscribe((changedKey, state) => {
    queryClient.setQueryData(leaseQueryKeys.session(changedKey), state);
  });
  queryClient.setQueryData(leaseQueryKeys.session(leaseKey), leaseStore.get(leaseKey));
  queryClient.setQueryData(fleetQueryKeys.snapshot, fleetSource.snapshot());

  resetAppSessionState({
    queryClient,
    leaseStore,
    resetFleetSource: () => fleetSource.reset(),
    agentsViewStorage,
  });
  clearStoredAuthToken(storage);
  storeAuthToken(secondToken, storage);

  assert.equal(readStoredAuthToken(storage), secondToken);
  assert.deepEqual(leaseStore.get(leaseKey), createUnclaimedLeaseState());
  assert.equal(leaseStore.ownerId, null);
  assert.equal(readRememberedAgent(agentsViewStorage), null);
  assert.equal(queryClient.getQueryData(leaseQueryKeys.session(leaseKey)), undefined);
  assert.equal(queryClient.getQueryData(fleetQueryKeys.snapshot), undefined);
  assert.deepEqual(fleetSource.snapshot(), {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
    joinRequests: { state: "disconnected", requests: [] },
    joinAnswers: { sending: [], notices: [] },
  });
  unsubscribeLeaseQuery();
});

void test("forget reset clears a kill the previous session left in flight", () => {
  const queryClient = new QueryClient();
  const leaseStore = new LeaseStateStore();
  const killStore = new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
  const occurrenceId = "occurrence-forgotten";
  const killTarget = {
    nodeId: "node-a",
    sessionId: "session-a",
    agentId: "agent-a",
    occurrenceId,
    paneId: "pane-a",
  };
  // Test contract corrected because: a kill now starts only from a confirmed confirmation (CAI-1948).
  const confirmationId = killStore.beginConfirm(killTarget) ?? "";
  killStore.confirm(occurrenceId, confirmationId);
  killStore.beginKill({ ...killTarget, requestId: "kill-forgotten", confirmationId });
  assert.equal(renderedKillState(killStore.get(occurrenceId), true), "ending");

  resetAppSessionState({ queryClient, leaseStore, killStore });

  assert.equal(killStore.get(occurrenceId), undefined);
  assert.equal(renderedKillState(killStore.get(occurrenceId), true), "idle");
});

void test("forget reset settles an in-flight directory listing", () => {
  const queryClient = new QueryClient();
  const leaseStore = new LeaseStateStore();
  const directoryStore = new DirectoryListingStore();
  directoryStore.begin("directory-before-logout", "node-a", "projects");
  assert.equal(directoryStore.get("node-a", "projects")?.kind, "pending");

  resetAppSessionState({ queryClient, leaseStore, directoryStore });

  assert.deepEqual(directoryStore.get("node-a", "projects"), {
    kind: "unknown",
    message: "session reset while listing",
  });
});

void test("forget reset ends every cached chat transcript and its background refresh", () => {
  const clock = new SteppedClock();
  const floor = floorTransport(clock);
  const orchestrator = { nodeId: "node-a", vendor: "claude", sessionId: "orch-session" } as const;
  const cache = chatTranscriptCacheFor(floor.transport, clock, 1_000);
  cache.sync({ liveNodes: new Set(["node-a"]), panes: [], sessions: [orchestrator], orchestrators: [orchestrator] });
  floor.dispatched.at(-1)?.settle({ kind: "page", items: [], cursor: "after-empty", reachedEnd: true });
  clock.advance(500);
  floor.dispatched.at(-1)?.settle({ kind: "page", items: [], cursor: "head", reachedEnd: true });
  const readsBeforeReset = floor.dispatched.length;

  resetAppSessionState({ queryClient: new QueryClient(), leaseStore: new LeaseStateStore(), resetChatTranscripts: resetChatTranscriptCaches });

  clock.advance(60 * 60 * 1_000);
  assert.equal(floor.dispatched.length, readsBeforeReset, "no refresh loop survives sign-out");
  assert.equal(cache.queryClient.getQueryCache().getAll().length, 0);
  assert.notEqual(chatTranscriptCacheFor(floor.transport, clock, 1_000), cache, "the next sign-in starts an empty cache");
  resetChatTranscriptCaches();
});
