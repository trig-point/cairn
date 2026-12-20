import { constants } from "node:fs";
import { open } from "node:fs/promises";

export class LaneBriefError extends Error {
  readonly kind: "not-regular-file" | "invalid-size" | "empty";
  constructor(kind: LaneBriefError["kind"]) {
    super(kind);
    this.name = "LaneBriefError";
    this.kind = kind;
  }
}

export async function readLaneBrief(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new LaneBriefError("not-regular-file");
    if (metadata.size >= 65536) throw new LaneBriefError("invalid-size");
    const buffer = Buffer.alloc(65536);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total >= buffer.length) throw new LaneBriefError("invalid-size");
    const text = buffer.subarray(0, total).toString("utf8");
    if (text.trim() === "") throw new LaneBriefError("empty");
    return text;
  } finally { await handle.close(); }
}
