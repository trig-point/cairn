// A hang ceiling catches stuck tests without asserting their normal completion time.
export const CONNECTOR_TEST_HANG_CEILING_MILLISECONDS = 30_000;

export async function awaitWithDeadline<TValue>(
  operation: Promise<TValue>,
  operationName: string,
  timeoutMilliseconds = CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
): Promise<TValue> {
  return await new Promise<TValue>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      settled = true;
      reject(new Error(`${operationName} timed out after ${timeoutMilliseconds} ms`));
    }, timeoutMilliseconds);
    operation.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
