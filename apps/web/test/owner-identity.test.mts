import assert from "node:assert/strict";
import test from "node:test";

import type { HelloAckMessage, LeaseGrantedMessage } from "@cairn/contract";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "@cairn/contract/protocol";

import { LeaseStateStore, type LeaseKey, type LeaseState } from "../src/features/lease/index.ts";
import {
  ownershipControlsAvailable,
  withResumeSettling,
} from "../src/features/agent/surfaceState.ts";
import { createClientHelloExchange } from "../src/features/transport/hello.ts";
import {
  readResumeToken,
  rememberResumeToken,
} from "../src/features/transport/ownerIdentity.ts";

const OWNER_ID = "5f2b7a1e-9c3d-4f88-b2a7-0d41e6c9a512";
const RESUME_TOKEN = Buffer.alloc(32, "r").toString("base64url");
const LEASE_KEY: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };

class FakeSessionStorage implements Storage {
  readonly #entries = new Map<string, string>();
  public refuseWrites = false;

  public get length(): number {
    return this.#entries.size;
  }

  public clear(): void {
    this.#entries.clear();
  }

  public getItem(storageKey: string): string | null {
    return this.#entries.get(storageKey) ?? null;
  }

  public key(storageIndex: number): string | null {
    return [...this.#entries.keys()][storageIndex] ?? null;
  }

  public removeItem(storageKey: string): void {
    this.#entries.delete(storageKey);
  }

  public setItem(storageKey: string, storageValue: string): void {
    if (this.refuseWrites) {
      throw new DOMException("storage is not available", "SecurityError");
    }
    this.#entries.set(storageKey, storageValue);
  }
}

function grantedMessage(ownerId: string, epoch = 1): LeaseGrantedMessage {
  return {
    type: "lease.granted",
    nodeId: LEASE_KEY.nodeId,
    requestId: "lease-replay",
    sessionId: LEASE_KEY.sessionId,
    ownerId,
    epoch,
    expiresAt: "2026-09-20T02:00:30.000Z",
    expiresInMilliseconds: 30_000,
  };
}

const LISTED_OCCURRENCE_ID = "occurrence-a";

/** A replayed grant is this tab's only once the feed lists its session (CAI-2220). */
function holdByReplay(store: LeaseStateStore): void {
  store.receive(grantedMessage(OWNER_ID));
  store.observeListed(LEASE_KEY, LISTED_OCCURRENCE_ID);
}

function helloFrameFrom(sentPayloads: readonly string[]): Record<string, unknown> {
  return JSON.parse(sentPayloads[0] ?? "null") as Record<string, unknown>;
}

function startHello(resumeToken: string | undefined, sentPayloads: string[]): void {
  const exchange = createClientHelloExchange({
    ...(resumeToken === undefined ? {} : { resumeToken }),
    send: (payload) => {
      sentPayloads.push(payload);
      return true;
    },
    markAuthenticated: () => true,
    onAuthenticated: () => true,
    closeForReconnect: () => undefined,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
  exchange.start();
}

void test("the resume token survives a simulated reload of the same tab", () => {
  const storage = new FakeSessionStorage();
  assert.equal(readResumeToken(storage), undefined);
  assert.equal(rememberResumeToken(RESUME_TOKEN, storage), true);
  // A reload keeps session storage and drops everything else, so a fresh read is the whole test.
  assert.equal(readResumeToken(storage), RESUME_TOKEN);
  assert.equal(readResumeToken(new FakeSessionStorage()), undefined);
});

void test("both sockets present the stored token and never the public owner id", () => {
  const withToken: string[] = [];
  startHello(RESUME_TOKEN, withToken);
  const withoutToken: string[] = [];
  startHello(undefined, withoutToken);

  const presentedFrame = helloFrameFrom(withToken);
  assert.equal(presentedFrame.resumeToken, RESUME_TOKEN);
  assert.equal("ownerId" in presentedFrame, false);
  assert.equal("resumeToken" in helloFrameFrom(withoutToken), false);
});

void test("a reconnect that keeps the owner id takes a held lease back from the replay with no claim step", () => {
  // Test contract corrected because: the identity surviving a reconnect does not mean the session
  // did, so the replay and the roster decide whether the key is still this tab's (CAI-2220).
  const publishedStates: LeaseState[] = [];
  const store = new LeaseStateStore();
  store.setConnectionIdentity(OWNER_ID);
  holdByReplay(store);
  assert.equal(store.get(LEASE_KEY).kind, "yours");

  store.markConnectionLost();
  assert.equal(store.get(LEASE_KEY).kind, "lease-unknown");

  store.subscribe((_key, state) => publishedStates.push(state));
  store.beginRosterReplay();
  store.setConnectionIdentity(OWNER_ID);
  assert.equal(store.get(LEASE_KEY).kind, "lease-unknown");
  assert.equal(store.get(LEASE_KEY).resumePending, true);

  holdByReplay(store);
  assert.equal(store.get(LEASE_KEY).kind, "yours");
  assert.equal(store.get(LEASE_KEY).epoch, 1);
  assert.deepEqual(publishedStates.map((state) => state.kind), ["yours"]);
});

void test("a refreshed tab reads the replayed grant as its own", () => {
  const acknowledgement: HelloAckMessage = {
    type: "hello.ack",
    requestId: "web-hello-1",
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: OWNER_ID,
    resumeToken: RESUME_TOKEN,
  };
  // A refresh throws the store away, so the replay is the only thing that can name the holder.
  // Test contract corrected because: the replay names the holder, but only the roster listing the
  // session makes it this tab's to act on and renew (CAI-2220).
  const store = new LeaseStateStore();
  store.setConnectionIdentity(acknowledgement.ownerId);
  assert.equal(store.get(LEASE_KEY).kind, "unclaimed");
  store.receive(grantedMessage(OWNER_ID));
  assert.equal(store.get(LEASE_KEY).kind, "unclaimed");
  store.observeListed(LEASE_KEY, LISTED_OCCURRENCE_ID);
  assert.equal(store.get(LEASE_KEY).kind, "yours");
});

void test("a replayed grant naming another tab is not read as this tab's own", () => {
  const store = new LeaseStateStore();
  store.setConnectionIdentity(OWNER_ID);
  store.receive(grantedMessage("9a1c4b77-2de8-4c31-9f60-5b8a2e07d143"));
  assert.equal(store.get(LEASE_KEY).kind, "held-by-someone-else");
});

void test("a reconnect that refuses the identity stops the wait so the operator can claim again", () => {
  const store = new LeaseStateStore();
  store.setConnectionIdentity(OWNER_ID);
  holdByReplay(store);
  store.markConnectionLost();
  assert.equal(store.get(LEASE_KEY).resumePending, true);

  store.setConnectionIdentity("d6e3f0c1-7b52-4a09-8e1d-33c7b90f4a26");
  const settled = store.get(LEASE_KEY);
  assert.equal(settled.kind, "lease-unknown");
  assert.equal(settled.reason, "connection-lost");
  assert.equal(
    settled.resumePending,
    false,
    "a refused identity left the key waiting on a resume that is not coming",
  );
});

void test("a refreshed tab withholds ownership controls on a key it has not heard about yet", () => {
  // The refresh case: the store is new, so a pane arrives from the roster with no lease state at
  // all. Until the replay lands, that key is not unclaimed, it is unheard, and offering a claim
  // control on it hands the owner the prompt CAI-1807 exists to prevent.
  const store = new LeaseStateStore({ schedule: () => () => undefined });
  store.beginResumeSettling();
  store.setConnectionIdentity(OWNER_ID);

  const unheard = store.get(LEASE_KEY);
  assert.equal(unheard.kind, "unclaimed");
  assert.equal(
    ownershipControlsAvailable(withResumeSettling(unheard, store.isResumeSettling())),
    false,
    "a claim control was offered on a pane whose lease has not been replayed yet",
  );

  holdByReplay(store);
  store.endRosterReplay();
  const settled = store.get(LEASE_KEY);
  assert.equal(settled.kind, "yours");
  assert.equal(ownershipControlsAvailable(withResumeSettling(settled, store.isResumeSettling())), true);
});

void test("the settling wait ends on its own when no replay ever lands", () => {
  const scheduled: (() => void)[] = [];
  const store = new LeaseStateStore({
    schedule: (_delayMs, callback) => {
      scheduled.push(callback);
      return () => undefined;
    },
  });
  store.beginResumeSettling();
  assert.equal(store.isResumeSettling(), true);
  // The control: a wait with no way out would hide the claim control from a tab that never
  // reconnects, which is the opposite failure.
  assert.equal(scheduled.length, 1);
  scheduled[0]?.();
  assert.equal(store.isResumeSettling(), false);
});
