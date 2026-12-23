import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import {
  LeaseKeepaliveController,
  LeaseStateStore,
  type LeaseKeepaliveCancel,
  type LeaseKeepaliveScheduler,
} from "../src/features/lease/index.ts";
import { closeDashboardPage, openDashboardPage, type DashboardPageOptions } from "./support/fleet-dashboard-page.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

interface ScheduledKeepalive {
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class ManualKeepaliveClock {
  public nowMs = 0;
  public readonly tasks: ScheduledKeepalive[] = [];

  public readonly schedule: LeaseKeepaliveScheduler = (delayMs, callback): LeaseKeepaliveCancel => {
    const task: ScheduledKeepalive = {
      dueAt: this.nowMs + delayMs,
      callback,
      cancelled: false,
      fired: false,
    };
    this.tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  };

  public advanceTo(targetMs: number): void {
    while (true) {
      const nextTask = this.tasks
        .filter((task) => !task.cancelled && !task.fired && task.dueAt <= targetMs)
        .sort((leftTask, rightTask) => leftTask.dueAt - rightTask.dueAt)[0];
      if (nextTask === undefined) {
        this.nowMs = targetMs;
        return;
      }
      this.nowMs = nextTask.dueAt;
      nextTask.fired = true;
      nextTask.callback();
    }
  }

  public advanceBy(durationMs: number): void {
    this.advanceTo(this.nowMs + durationMs);
  }
}

const leaseKey = { nodeId: "node-a", sessionId: "session-a" } as const;

void test("an open agent screen keeps its lease held past the TTL and stops on unmount", () => {
  const clock = new ManualKeepaliveClock();
  const store = new LeaseStateStore({ now: () => new Date(clock.nowMs).toISOString() });
  store.setConnectionIdentity("operator-a");
  store.beginClaim(leaseKey, "initial-claim");
  store.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "initial-claim",
    sessionId: leaseKey.sessionId,
    ownerId: "operator-a",
    epoch: 1,
    expiresAt: "1970-01-01T00:00:03.000Z",
  });
  let renewalCount = 0;
  const keepalive = new LeaseKeepaliveController({
    key: leaseKey,
    store,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    renewLease: (key, epoch) => {
      renewalCount += 1;
      const requestId = `renew-${String(renewalCount)}`;
      assert.equal(store.beginRenewal(key, requestId, epoch), true);
      store.receive({
        type: "lease.granted",
        nodeId: key.nodeId,
        requestId,
        sessionId: key.sessionId,
        ownerId: "operator-a",
        epoch,
        expiresAt: new Date(clock.nowMs + 3_000).toISOString(),
      });
      return true;
    },
  });

  keepalive.start();
  clock.advanceTo(10_000);

  assert.equal(store.get(leaseKey).kind, "yours");
  assert.equal(store.get(leaseKey).epoch, 1);
  assert.ok(renewalCount >= 3);

  keepalive.stop();
  const renewalsAtUnmount = renewalCount;
  clock.advanceTo(20_000);
  assert.equal(renewalCount, renewalsAtUnmount);
});

void test("a keepalive with a hold renews until the hold ends and not after", () => {
  const clock = new ManualKeepaliveClock();
  const store = new LeaseStateStore({ now: () => new Date(clock.nowMs).toISOString() });
  store.setConnectionIdentity("operator-a");
  store.beginClaim(leaseKey, "initial-claim");
  const grant = (requestId: string) => store.receive({
    type: "lease.granted", nodeId: leaseKey.nodeId, requestId, sessionId: leaseKey.sessionId, ownerId: "operator-a", epoch: 1,
    expiresAt: new Date(clock.nowMs + 60_000).toISOString(),
  });
  grant("initial-claim");
  const renewedAt: number[] = [];
  const keepalive = new LeaseKeepaliveController({
    key: leaseKey, store, now: () => clock.nowMs, schedule: clock.schedule, holdForMs: 100_000,
    renewLease: (key, epoch) => {
      renewedAt.push(clock.nowMs);
      const requestId = `renew-${String(renewedAt.length)}`;
      assert.equal(store.beginRenewal(key, requestId, epoch), true);
      grant(requestId);
      return true;
    },
  });
  keepalive.start();
  clock.advanceTo(500_000);
  assert.deepEqual(renewedAt, [20_000, 40_000, 60_000, 80_000]);
});

function recurringKeepaliveWithSkew(browserNowMs: number, hasLifetime = true): {
  readonly clock: ManualKeepaliveClock;
  readonly renewalCount: () => number;
} {
  const clock = new ManualKeepaliveClock();
  clock.nowMs = browserNowMs;
  const store = new LeaseStateStore({ now: () => new Date(clock.nowMs).toISOString() });
  store.setConnectionIdentity("operator-a");
  const receiveGrant = (requestId: string): void => {
    store.receive({
      type: "lease.granted",
      nodeId: leaseKey.nodeId,
      requestId,
      sessionId: leaseKey.sessionId,
      ownerId: "operator-a",
      epoch: 1,
      expiresAt: "1970-01-01T00:00:03.000Z",
      ...(hasLifetime ? { expiresInMilliseconds: 3_000 } : {}),
    });
  };
  store.beginClaim(leaseKey, "initial-claim");
  receiveGrant("initial-claim");
  let renewalCount = 0;
  const keepalive = new LeaseKeepaliveController({
    key: leaseKey,
    store,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    renewLease: (key, epoch) => {
      renewalCount += 1;
      const requestId = `renew-${String(renewalCount)}`;
      assert.equal(store.beginRenewal(key, requestId, epoch), true);
      receiveGrant(requestId);
      return true;
    },
  });
  keepalive.start();
  return { clock, renewalCount: () => renewalCount };
}

void test("a browser clock five minutes ahead renews once per third of the granted lifetime", () => {
  const keepalive = recurringKeepaliveWithSkew(300_000);
  keepalive.clock.advanceBy(999);
  assert.equal(keepalive.renewalCount(), 0);
  keepalive.clock.advanceBy(1);
  assert.equal(keepalive.renewalCount(), 1);
});

void test("a browser clock five minutes behind still renews before the granted lifetime expires", () => {
  const keepalive = recurringKeepaliveWithSkew(-300_000);
  keepalive.clock.advanceBy(999);
  assert.equal(keepalive.renewalCount(), 0);
  keepalive.clock.advanceBy(1);
  assert.equal(keepalive.renewalCount(), 1);
});

function startCancellableKeepalive(failFirstSend = false): {
  readonly clock: ManualKeepaliveClock;
  readonly controller: LeaseKeepaliveController;
  readonly renewalCount: () => number;
  readonly store: LeaseStateStore;
} {
  const clock = new ManualKeepaliveClock();
  const store = new LeaseStateStore({ now: () => new Date(clock.nowMs).toISOString() });
  store.setConnectionIdentity("operator-a");
  store.beginClaim(leaseKey, "initial-claim");
  store.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "initial-claim",
    sessionId: leaseKey.sessionId,
    ownerId: "operator-a",
    epoch: 1,
    expiresAt: "1970-01-01T00:00:03.000Z",
    expiresInMilliseconds: 3_000,
  });
  let renewals = 0;
  const controller = new LeaseKeepaliveController({
    key: leaseKey,
    store,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    renewLease: (key, epoch) => {
      renewals += 1;
      const requestId = `renew-${String(renewals)}`;
      const began = store.beginRenewal(key, requestId, epoch);
      if (began && failFirstSend && renewals === 1) {
        store.cancelRequest(key, requestId);
        return false;
      }
      return began;
    },
  });
  controller.start();
  return { clock, controller, renewalCount: () => renewals, store };
}

void test("lease.released cancels keepalive renewal", () => {
  const keepalive = startCancellableKeepalive();
  keepalive.store.receive({
    type: "lease.released",
    nodeId: leaseKey.nodeId,
    requestId: "server-release",
    sessionId: leaseKey.sessionId,
    epoch: 1,
    reason: "released",
  });

  assert.equal(keepalive.clock.tasks[0]?.cancelled, true);
  keepalive.clock.advanceBy(10_000);
  assert.equal(keepalive.renewalCount(), 0);
  keepalive.controller.stop();
});

void test("lease.rejected after a renewal request stops keepalive", () => {
  const keepalive = startCancellableKeepalive();
  keepalive.clock.advanceBy(1_000);
  assert.equal(keepalive.renewalCount(), 1);
  keepalive.store.receive({
    type: "lease.rejected",
    nodeId: leaseKey.nodeId,
    requestId: "renew-1",
    sessionId: leaseKey.sessionId,
    reason: "no-lease",
  });

  keepalive.clock.advanceBy(10_000);
  assert.equal(keepalive.renewalCount(), 1);
  assert.equal(keepalive.store.get(leaseKey).kind, "unclaimed");
  keepalive.controller.stop();
});

void test("connection loss cancels keepalive renewal", () => {
  const keepalive = startCancellableKeepalive();
  keepalive.store.markConnectionLost();

  assert.equal(keepalive.clock.tasks[0]?.cancelled, true);
  keepalive.clock.advanceBy(10_000);
  assert.equal(keepalive.renewalCount(), 0);
  keepalive.controller.stop();
});

void test("returning to a held lane renews before the existing expiry", () => {
  const keepalive = startCancellableKeepalive();
  keepalive.controller.stop();
  keepalive.clock.advanceTo(2_500);
  assert.equal(keepalive.renewalCount(), 0);
  keepalive.controller.start();
  keepalive.clock.advanceTo(2_999);
  assert.equal(keepalive.renewalCount(), 1);
  keepalive.controller.stop();
});

void test("a skewed absolute expiry keeps the minimum renewal delay", () => {
  const keepalive = recurringKeepaliveWithSkew(300_000, false);
  assert.equal(keepalive.clock.tasks[0]?.dueAt, 301_000);
});

void test("a failed renewal send retries after the held state is restored", () => {
  const keepalive = startCancellableKeepalive(true);
  keepalive.clock.advanceTo(1_999);
  assert.equal(keepalive.renewalCount(), 1);
  keepalive.clock.advanceTo(2_000);
  assert.equal(keepalive.renewalCount(), 2);
  keepalive.controller.stop();
});

void test("a page that comes back replaces the renewal timer it throttled while hidden with one due now", () => {
  const keepalive = startCancellableKeepalive();
  const throttled = keepalive.clock.tasks[0];
  keepalive.clock.nowMs = 60_000;
  keepalive.controller.resume();
  assert.equal(throttled?.cancelled, true);
  assert.equal(keepalive.clock.tasks.at(-1)?.dueAt, 60_000);
});

/** The cases below open the real agent page on a held lease and leave it. */
let browser: Browser;
before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => {
  await browser.close();
});

const AGENT = "cairn-web-cai-2566";
const SESSION = `session-${AGENT}`;

async function onHeldAgent(options: DashboardPageOptions, body: (page: Page) => Promise<void>): Promise<void> {
  const page = await openDashboardPage(browser, { width: 390, height: 844 }, {
    route: `/agents/${SESSION}`, wire: true, heldLeases: [{ nodeId: "mac", sessionId: SESSION, ownerId: "story-operator" }], ...options,
  });
  try {
    await page.locator("#agent-send-prompt").waitFor();
    await body(page);
  } finally {
    await closeDashboardPage(page);
  }
}

const releases = (page: Page) => page.evaluate(() => window.storyWire!.releases);
const leave = async (page: Page) => {
  await page.evaluate(() => window.dashboardHistory!.push("/"));
  await page.locator("#agent-send-prompt").waitFor({ state: "detached" });
};

void test("leaving an agent's page releases its lease at the held epoch", () =>
  onHeldAgent({}, async (page) => {
    assert.deepEqual(await releases(page), []);
    await leave(page);
    assert.deepEqual(await releases(page), [{ sessionId: SESSION, epoch: 1 }]);
  }));

void test("a page refresh releases nothing", () =>
  onHeldAgent({}, async (page) => {
    await page.evaluate(() => {
      for (const name of ["beforeunload", "pagehide"]) window.dispatchEvent(new Event(name));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    assert.deepEqual(await releases(page), []);
  }));

void test("leaving the page of an agent that is restarting keeps its lease", () =>
  onHeldAgent({ restart: { nodeId: "mac", agentId: `term-${AGENT}`, occurrenceId: "occurrence-restarting", agentName: AGENT } }, async (page) => {
    await leave(page);
    assert.deepEqual(await releases(page), []);
  }));
