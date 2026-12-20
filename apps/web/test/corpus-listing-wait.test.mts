#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";

import {
  awaitCorpusListing,
  claimLoaderAsk,
  CORPUS_LISTING_WAIT_BOUND_MS,
  type CorpusListingWaitClock,
  type CorpusListingWaitOutcome,
  type CorpusListingWaitTransport,
} from "../src/features/corpus/listing-wait.ts";
import { CorpusStateStore, type CorpusListingState } from "../src/features/corpus/state.ts";

const nodeId = "listing-wait-host";

/** A clock that fires timers only when the test steps it. */
class SteppedClock implements CorpusListingWaitClock {
  now = 0;
  readonly timers = new Map<number, { dueAt: number; callback: () => void }>();
  #nextHandle = 1;

  setTimeout = (callback: () => void, delayMilliseconds: number): unknown => {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.timers.set(handle, { dueAt: this.now + delayMilliseconds, callback });
    return handle;
  };

  clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") this.timers.delete(handle);
  };

  step(milliseconds: number): void {
    this.now += milliseconds;
    for (const [handle, timer] of [...this.timers]) {
      if (timer.dueAt > this.now) continue;
      this.timers.delete(handle);
      timer.callback();
    }
  }
}

/** A corpus store and transport that answer only what each test sets. */
class ScriptedCorpus {
  listing: CorpusListingState | undefined;
  requested = false;
  rootRequestId: string | undefined;
  readonly requests: string[] = [];
  readonly listeners = new Set<() => void>();
  ready = true;

  transport(): CorpusListingWaitTransport {
    return {
      store: {
        getListing: () => this.listing,
        hasListingRequest: () => this.requested,
        isListingGenerationCurrent: (_requestedNodeId, rootRequestId) => this.rootRequestId === rootRequestId,
        subscribe: (listener) => {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        },
      },
      hostNodeId: nodeId,
      ready: this.ready,
      requestStatus: (requestedNodeId) => this.requests.push(`status ${requestedNodeId}`),
      requestListing: (requestedNodeId) => {
        this.requested = true;
        this.requests.push(`listing ${requestedNodeId}`);
        this.rootRequestId = `listing-${this.requests.length}`;
        this.listing = { kind: "pending", requestId: this.rootRequestId };
        return this.rootRequestId;
      },
    };
  }

  // As the store's invalidate and clear do: the root request is gone, so nothing holds a listing.
  discardRequests(): void {
    this.requested = false;
    this.rootRequestId = undefined;
    this.listing = undefined;
  }

  answer(listing: CorpusListingState): void {
    this.listing = listing;
    for (const listener of [...this.listeners]) listener();
  }
}

// Records the outcome when it settles, so a test can assert it has not settled yet.
function track(wait: Promise<CorpusListingWaitOutcome>): { outcome: CorpusListingWaitOutcome | undefined; settled: Promise<void> } {
  const tracked: { outcome: CorpusListingWaitOutcome | undefined; settled: Promise<void> } = {
    outcome: undefined,
    settled: Promise.resolve(),
  };
  tracked.settled = wait.then((outcome) => {
    tracked.outcome = outcome;
  });
  return tracked;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const firstListingPage = { kind: "listing" } as unknown as CorpusListingState;

void test("an unanswered listing releases navigation at the bound and not a step before", async () => {
  const corpus = new ScriptedCorpus();
  const clock = new SteppedClock();
  const wait = track(awaitCorpusListing(corpus.transport(), undefined, clock));
  clock.step(CORPUS_LISTING_WAIT_BOUND_MS - 1);
  await flushMicrotasks();
  assert.equal(wait.outcome, undefined, "the wait must still hold one millisecond before the bound");
  clock.step(1);
  await wait.settled;
  assert.equal(wait.outcome, "bound");
  assert.equal(corpus.listeners.size, 0, "the store subscription is released");
});

void test("the first listing page releases navigation before the bound and clears the timer", async () => {
  const corpus = new ScriptedCorpus();
  const clock = new SteppedClock();
  const wait = track(awaitCorpusListing(corpus.transport(), undefined, clock));
  clock.step(100);
  corpus.answer(firstListingPage);
  await wait.settled;
  assert.equal(wait.outcome, "listing");
  assert.equal(clock.timers.size, 0);
  assert.equal(corpus.listeners.size, 0);
});

void test("no-corpus, error and unknown answers release navigation to the page that names them", async () => {
  const answers: Array<[CorpusListingState, CorpusListingWaitOutcome]> = [
    [{ kind: "no-corpus", message: "no corpus configured" }, "no-corpus"],
    [{ kind: "error", code: "internal", message: "read failed" }, "error"],
    [{ kind: "unknown", message: "sidecar restarted" }, "error"],
  ];
  for (const [answer, expected] of answers) {
    const corpus = new ScriptedCorpus();
    const wait = track(awaitCorpusListing(corpus.transport(), undefined, new SteppedClock()));
    corpus.answer(answer);
    await wait.settled;
    assert.equal(wait.outcome, expected);
  }
});

void test("a loader ask is claimed once by the page, answered or not; without a loader there is nothing to claim", async () => {
  const corpus = new ScriptedCorpus();
  const transport = corpus.transport();
  assert.equal(claimLoaderAsk(transport.store, nodeId), false, "no loader ran");

  const clock = new SteppedClock();
  const wait = awaitCorpusListing(transport, undefined, clock);
  corpus.answer(firstListingPage);
  assert.equal(await wait, "listing");
  assert.equal(claimLoaderAsk(transport.store, nodeId), true, "the settled ask still counts for this visit");
  assert.equal(claimLoaderAsk(transport.store, nodeId), false, "claimed only once");
});

void test("a loader ask whose root request the store discarded before the page claimed it is not claimed", async () => {
  const corpus = new ScriptedCorpus();
  const transport = corpus.transport();
  const clock = new SteppedClock();
  const wait = awaitCorpusListing(transport, undefined, clock);
  clock.step(CORPUS_LISTING_WAIT_BOUND_MS);
  assert.equal(await wait, "bound");
  corpus.discardRequests();
  assert.equal(claimLoaderAsk(transport.store, nodeId), false, "the page must send the replacement");
});

/** Wires the real store the way the live transport does: each root listing request prepares it. */
function realStoreTransport(store: CorpusStateStore): CorpusListingWaitTransport & { readonly asked: () => number } {
  let asked = 0;
  return {
    store,
    hostNodeId: nodeId,
    ready: true,
    requestStatus: () => null,
    requestListing: (requestedNodeId) => {
      asked += 1;
      const requestId = `root-${String(asked)}`;
      store.prepareListing(requestId, requestedNodeId);
      return requestId;
    },
    asked: () => asked,
  };
}

void test("with the real store, an invalidate or a clear between the loader's ask and the page's claim leaves the page to ask", async (context) => {
  const discards: ReadonlyArray<Readonly<{ name: string; discard: (store: CorpusStateStore) => void; claimed: boolean }>> = [
    { name: "invalidate", discard: (store) => store.invalidate(), claimed: false },
    { name: "clear", discard: (store) => store.clear(), claimed: false },
    { name: "control: nothing discarded", discard: () => undefined, claimed: true },
  ];
  for (const discard of discards) {
    await context.test(discard.name, async () => {
      const store = new CorpusStateStore();
      const transport = realStoreTransport(store);
      const clock = new SteppedClock();
      const wait = awaitCorpusListing(transport, undefined, clock);
      assert.equal(transport.asked(), 1);
      discard.discard(store);
      clock.step(CORPUS_LISTING_WAIT_BOUND_MS);
      assert.equal(await wait, "bound");
      assert.equal(claimLoaderAsk(store, nodeId), discard.claimed);
    });
  }
});
