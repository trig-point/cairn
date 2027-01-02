import assert from "node:assert/strict";
import test from "node:test";

import { connectCauseRetryable, CONNECT_RETRY_BUDGET_MILLISECONDS, describeConnectCause, retryConnect, type RetryClock } from "../src/connect-retry.ts";

function steppedClock() {
  const waits: number[] = [];
  let instant = 0;
  const clock: RetryClock = {
    now: () => instant,
    wait: (milliseconds) => { waits.push(milliseconds); instant += milliseconds; return Promise.resolve(); },
  };
  return { clock, waits, elapsed: () => instant };
}

const refused = { ok: false, cause: "ECONNREFUSED" } as const;
const accepted = { ok: true } as const;
type Attempt = typeof refused | typeof accepted | { ok: false; cause: undefined };
const causeOf = (result: Attempt) => result.ok ? undefined : result.cause;

void test("a refused connection that is accepted on a later attempt succeeds after the doubling backoff", async () => {
  const stepped = steppedClock();
  const results: Attempt[] = [refused, refused, refused, accepted];
  let attempts = 0;
  const result = await retryConnect(() => Promise.resolve(results[attempts++]!), causeOf, { clock: stepped.clock });
  assert.deepEqual([result, attempts, stepped.waits], [accepted, 4, [250, 500, 1_000]]);
});

void test("a plane refused past the budget returns the last refusal after about 15 s, capping each wait at 2 s", async () => {
  const stepped = steppedClock();
  const retries: Array<readonly [string, number]> = [];
  let attempts = 0;
  const result = await retryConnect(() => { attempts += 1; return Promise.resolve(refused); }, causeOf,
    { clock: stepped.clock, onRetry: (cause, elapsed) => retries.push([cause, elapsed]) });
  assert.deepEqual(result, refused);
  assert.deepEqual(stepped.waits, [250, 500, 1_000, 2_000, 2_000, 2_000, 2_000, 2_000, 2_000, 1_250]);
  assert.equal(stepped.elapsed(), CONNECT_RETRY_BUDGET_MILLISECONDS);
  assert.equal(attempts, stepped.waits.length + 1);
  assert.deepEqual(retries[0], ["ECONNREFUSED", 0]);
  assert.deepEqual(retries.at(-1), ["ECONNREFUSED", 13_750]);
});

void test("a failure without a retryable cause is returned at once", async () => {
  const stepped = steppedClock();
  let attempts = 0;
  const failed: Attempt = { ok: false, cause: undefined };
  assert.deepEqual(await retryConnect(() => { attempts += 1; return Promise.resolve(failed); }, causeOf, { clock: stepped.clock }), failed);
  assert.deepEqual([attempts, stepped.waits], [1, []]);
});

void test("an aborted signal stops the retry with the last refusal", async () => {
  const stepped = steppedClock();
  const abort = new AbortController();
  let attempts = 0;
  const result = await retryConnect(() => { attempts += 1; if (attempts === 2) abort.abort(); return Promise.resolve(refused); }, causeOf,
    { clock: stepped.clock, signal: abort.signal });
  assert.deepEqual([result, attempts, stepped.waits], [refused, 2, [250]]);
});

void test("only the causes a restarting plane produces are retryable, and each is named", () => {
  const retryable = [{ errno: "ECONNREFUSED" }, { errno: "ECONNRESET" }, { status: 502 }, { status: 503 },
    { close: 1001 }, { close: 1006 }, { close: 1012 }, { close: 1013 }];
  const final = [{ errno: "ENOENT" }, { errno: "EACCES" }, { status: 401 }, { status: 500 }, { close: 1000 }, { close: 1008 }, { close: 4001 }];
  assert.deepEqual(retryable.map(connectCauseRetryable), retryable.map(() => true));
  assert.deepEqual(final.map(connectCauseRetryable), final.map(() => false));
  assert.deepEqual([{ errno: "ECONNREFUSED" }, { status: 503 }, { close: 1013 }].map(describeConnectCause), ["ECONNREFUSED", "HTTP 503", "close 1013"]);
});

void test("transient DNS, timeout and route errors are retryable while TLS certificate, pin and auth failures are not", () => {
  const retryable = [
    { errno: "ENOTFOUND" }, { errno: "EAI_AGAIN" }, { errno: "ETIMEDOUT" },
    { errno: "ENETUNREACH" }, { errno: "EHOSTUNREACH" },
  ];
  const final = [
    { errno: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }, { errno: "DEPTH_ZERO_SELF_SIGNED_CERT" },
    { errno: "CERT_HAS_EXPIRED" }, { errno: "ERR_TLS_CERT_ALTNAME_INVALID" },
    { errno: "ERR_TLS_PIN_MISMATCH" }, { status: 401 }, { status: 403 }, { close: 1008 }, { close: 4001 },
  ];
  assert.deepEqual(retryable.map(connectCauseRetryable), retryable.map(() => true));
  assert.deepEqual(final.map(connectCauseRetryable), final.map(() => false));
});
