import assert from "node:assert/strict";
import { test } from "node:test";
import { openRelayStream } from "../src/clients.ts";
import { MODEL_RELAY_STREAM_PATH } from "../src/protocol.ts";
import {
  echo, FLEET_NODE, HANG_CEILING_MILLISECONDS, OTHER_NODE, rawSocket, readyPoolSocket, secretOf, startBalancer, startHarness, startPool, until, untilIdlePool, type Harness,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };

type Outcome = Awaited<ReturnType<typeof openRelayStream>>;

/** A stream open whose outcome a test can check without awaiting it. */
function tracked(harness: Harness, node = FLEET_NODE): Readonly<{ outcome: Promise<Outcome>; settled: () => boolean }> {
  let done = false;
  const outcome = openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(node), balancer: "claude" }).finally(() => {
    done = true;
  });
  return { outcome, settled: () => done };
}

function abortAll(outcomes: readonly Outcome[]): void {
  for (const outcome of outcomes) if (outcome.kind === "open") outcome.stream.abort();
}

void test("a burst of 8 streams against a gateway pool of 4 pairs all 8 as the pool refills, with no clock step", options, async () => {
  const harness = await startHarness({ poolTarget: 4 });
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 4);
  try {
    await untilIdlePool(harness.relay, 4);
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_unused, index) => tracked(harness, index % 2 === 0 ? FLEET_NODE : OTHER_NODE).outcome));
    assert.deepEqual(outcomes.map((outcome) => (outcome.kind === "open" ? "open" : outcome.reason)), Array.from({ length: 8 }, () => "open"));
    assert.equal(harness.logs.filter((entry) => entry.event === "stream-refused").length, 0);
    abortAll(outcomes);
  } finally {
    pool.stop();
    await balancer.close();
    await harness.close();
  }
});

void test("a waiting stream whose client goes away leaves the queue, and the next pool socket stays idle", options, async () => {
  const harness = await startHarness();
  const busy = await readyPoolSocket(harness);
  const opened: Outcome[] = [];
  try {
    await untilIdlePool(harness.relay, 1);
    opened.push(await tracked(harness).outcome);
    const leaving = rawSocket(harness, `${MODEL_RELAY_STREAM_PATH}?balancer=claude`, secretOf(OTHER_NODE));
    let refusedAtOnce = false;
    leaving.once("unexpected-response", () => {
      refusedAtOnce = true;
    });
    await until(() => harness.relay.counts().pendingStreams === 1 || refusedAtOnce);
    assert.equal(refusedAtOnce, false, "a stream with no idle socket is held, not refused at once");
    leaving.terminate();
    await until(() => harness.relay.counts().pendingStreams === 0);
    const spare = await readyPoolSocket(harness);
    await untilIdlePool(harness.relay, 1);
    spare.terminate();
  } finally {
    abortAll(opened);
    busy.terminate();
    await harness.close();
  }
});
