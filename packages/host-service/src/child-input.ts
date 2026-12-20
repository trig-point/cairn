import type { Writable } from "node:stream";

/**
 * Ends a child's stdin with `input` and always settles: with an error when non-empty input was not fully delivered
 * (the stream errored, was already closed, destroyed or ended, or closed before the write finished), else undefined.
 * A caller treats that error as a failed run even when the child exits 0.
 */
export function deliverChildInput(stdin: Writable | null, input?: string): Promise<Error | undefined> {
  const bytes = input === undefined ? 0 : Buffer.byteLength(input);
  if (stdin === null) return Promise.resolve(bytes === 0 ? undefined : new Error("the child has no stdin"));
  if (stdin.destroyed || stdin.writableEnded || stdin.closed) {
    return Promise.resolve(bytes === 0 ? undefined : new Error("the child's stdin was already closed"));
  }
  return new Promise((settle) => {
    stdin.on("error", (error) => settle(bytes === 0 ? undefined : error));
    stdin.on("close", () => settle(bytes === 0 || stdin.writableFinished ? undefined : new Error("the child's stdin closed before it took the input")));
    stdin.end(input);
  });
}
