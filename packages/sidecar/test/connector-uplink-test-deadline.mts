import {
  withUplinkFixture,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

export const UPLINK_TEST_DEADLINE_MS = TEST_HANG_CEILING_MILLISECONDS;

// Capture the native clock before tests replace globals with mocked timers.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realPerformanceNow = globalThis.performance.now.bind(globalThis.performance);

export async function awaitUplinkOperation<TValue>(
  operation: Promise<TValue>,
  operationName: string,
  timeoutMilliseconds = UPLINK_TEST_DEADLINE_MS,
): Promise<TValue> {
  return await new Promise<TValue>((resolve, reject) => {
    let settled = false;
    const timeout = realSetTimeout(() => {
      settled = true;
      reject(new Error(`${operationName} timed out after ${timeoutMilliseconds} ms`));
    }, timeoutMilliseconds);
    operation.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        realClearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        realClearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export async function waitForUplinkCondition(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMilliseconds = UPLINK_TEST_DEADLINE_MS,
): Promise<void> {
  const deadline = realPerformanceNow() + timeoutMilliseconds;
  while (realPerformanceNow() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error(`${description} timed out after ${timeoutMilliseconds} ms`);
}

export async function withBoundedUplinkFixture<TValue>(
  build: (register: ResourceRegistrar) => Promise<TValue>,
  run: (value: TValue) => Promise<void>,
  operationName = "uplink fixture",
): Promise<void> {
  const fixture = withUplinkFixture(build, (value) =>
    awaitUplinkOperation(run(value), `${operationName} round trip`));
  await awaitUplinkOperation(fixture, `${operationName} setup or teardown`);
}
