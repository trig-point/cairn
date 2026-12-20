import type { Readable } from "node:stream";

export function listenForStdinCancel(input: Readable, cancel: (error?: Error) => void): () => void {
  let handled = false;
  let disposed = false;
  const end = (error?: Error): void => {
    if (handled || disposed) return;
    handled = true;
    cancel(error);
  };
  input.on("end", end);
  input.on("error", end);
  if (input.readableEnded) end();
  else input.resume();
  return () => {
    if (disposed) return;
    disposed = true;
    input.off("end", end);
    input.off("error", end);
    input.pause();
  };
}
