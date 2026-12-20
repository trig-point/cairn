export const TEST_HANG_CEILING_MILLISECONDS = 30_000;

export async function waitForPromiseWithTimeout<TValue>(label: string, promise: Promise<TValue>): Promise<TValue> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((resolveTimeout, rejectTimeout) => {
    void resolveTimeout;
    timeoutHandle = setTimeout(
      () => rejectTimeout(new Error(`Waiting for ${label} timed out after ${TEST_HANG_CEILING_MILLISECONDS}ms`)),
      TEST_HANG_CEILING_MILLISECONDS,
    );
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}
