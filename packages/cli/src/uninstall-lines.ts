import { open } from "node:fs/promises";

/** The text without the last copy of `line`, or undefined when the line is not there. */
export function withoutLastCopy(text: string, line: string): string | undefined {
  const lines = text.split("\n");
  const index = lines.lastIndexOf(line) >= 0 ? lines.lastIndexOf(line) : lines.lastIndexOf(`${line}\r`);
  return index < 0 ? undefined : [...lines.slice(0, index), ...lines.slice(index + 1)].join("\n");
}

/**
 * Takes the last copy of `line` out of the file in place, so its owner, mode and Windows access rules stay; returns what is left,
 * or undefined when the line was not there and nothing changed.
 */
export async function removeLineInPlace(path: string, line: string): Promise<string | undefined> {
  const handle = await open(path, "r+");
  try {
    const remaining = withoutLastCopy(await handle.readFile("utf8"), line);
    if (remaining === undefined) return undefined;
    const bytes = Buffer.from(remaining);
    // Write before truncating: a crash between the two leaves a stale tail, never an empty file.
    await handle.write(bytes, 0, bytes.length, 0);
    await handle.truncate(bytes.length);
    await handle.sync();
    return remaining;
  } finally { await handle.close(); }
}
