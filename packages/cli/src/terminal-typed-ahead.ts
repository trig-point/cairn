import type { Readable } from "node:stream";

/** Drops keys typed before a question appears, so an earlier Enter cannot answer it. A reader already consuming input is left alone. */
export async function discardTypedAhead(input: Readable): Promise<void> {
  if (input.readableFlowing === true) return;
  const discard = (): void => undefined;
  input.on("data", discard);
  try {
    // Reading starts on the next tick; the second turn lets the poll phase deliver what the terminal already holds.
    for (let turn = 0; turn < 2; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
  } finally { input.off("data", discard); input.pause(); }
}
