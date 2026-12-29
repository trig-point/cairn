import { constants } from "node:fs";
import { open } from "node:fs/promises";

export const BODY_BYTE_LIMIT = 80_000;

export function bodyTooLarge(name: string): Error {
  return new Error(`${name} exceeds ${BODY_BYTE_LIMIT.toLocaleString("en-US")} bytes`);
}

export async function readBody(path: string, name = "Body"): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${name} must be a regular file`);
    if (stat.size > BODY_BYTE_LIMIT) throw bodyTooLarge(name);
    const bytes = Buffer.alloc(BODY_BYTE_LIMIT + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
      length += bytesRead;
    }
    throw bodyTooLarge(name);
  } finally { await file.close(); }
}
