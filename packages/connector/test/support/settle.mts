/** Turns of the event loop, for a schedule whose next step is queued rather than timed. */
export async function settle(rounds = 8): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/**
 * A bounded poll. It returns the moment the condition holds, so a test that expects it never to
 * hold spends the whole window only when it is passing, and fails as early as it can when it is not.
 */
export async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return condition();
}
