import { constants } from "node:fs";
import { open } from "node:fs/promises";

export async function readBody(path: string, name = "Body"): Promise<string> {
  const limit = 80_000;
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${name} must be a regular file`);
    if (stat.size > limit) throw new Error(`${name} exceeds 80,000 bytes`);
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
      length += bytesRead;
    }
    throw new Error(`${name} exceeds 80,000 bytes`);
  } finally { await file.close(); }
}
