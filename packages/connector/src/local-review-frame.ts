import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";
import type { Socket } from "node:net";
import type { authenticateLocalServer } from "./local-socket.ts";

export const reviewHistoryDomain = "cairn-review-history-v1";
type Nonces = Awaited<ReturnType<typeof authenticateLocalServer>>;
type Direction = "request" | "reply";

const headerBytes = 6;
const tagBytes = 16;
// Each direction uses its nonce-derived key for exactly one frame.
const oncePerKeyIv = Buffer.alloc(12);

function directionByte(direction: Direction): number {
  return direction === "request" ? 1 : 2;
}

function frameKey(key: Buffer, nonces: Nonces, direction: Direction): Buffer {
  return Buffer.from(hkdfSync("sha256", key, Buffer.from(nonces.client + nonces.server, "hex"),
    `${reviewHistoryDomain}/frame/${direction}`, 32));
}

export function sealReviewFrame(body: Buffer, key: Buffer, nonces: Nonces, direction: Direction): Buffer {
  const header = Buffer.alloc(headerBytes);
  header[0] = 1;
  header[1] = directionByte(direction);
  header.writeUInt32BE(body.length, 2);
  const cipher = createCipheriv("aes-256-gcm", frameKey(key, nonces, direction), oncePerKeyIv, { authTagLength: tagBytes });
  cipher.setAAD(header);
  return Buffer.concat([header, cipher.update(body), cipher.final(), cipher.getAuthTag()]);
}

function readFrame(socket: Socket, direction: Direction, cap: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const header = Buffer.alloc(headerBytes);
    let offset = 0;
    let frame: Buffer | undefined;
    const finish = (error?: Error): void => {
      socket.pause();
      socket.off("data", onData).off("error", interrupted).off("close", interrupted).off("end", interrupted);
      signal.removeEventListener("abort", interrupted);
      if (error) reject(error);
      else resolve(frame!);
    };
    const interrupted = (): void => finish(new Error("Review history frame interrupted"));
    const onData = (chunk: Buffer): void => {
      let consumed = 0;
      if (frame === undefined) {
        consumed = chunk.copy(header, offset);
        offset += consumed;
        if (offset < headerBytes) return;
        const size = header.readUInt32BE(2);
        if (header[0] !== 1 || header[1] !== directionByte(direction) || size < 1 || size > cap) {
          finish(new Error("Invalid review history frame header"));
          return;
        }
        frame = Buffer.allocUnsafe(headerBytes + size + tagBytes);
        header.copy(frame);
      }
      if (chunk.length - consumed > frame.length - offset) {
        finish(new Error("Extra bytes after review history frame"));
        return;
      }
      offset += chunk.copy(frame, offset, consumed);
      if (offset === frame.length) finish(socket.readableLength === 0 ? undefined : new Error("Extra bytes after review history frame"));
    };
    socket.on("data", onData).once("error", interrupted).once("end", interrupted).once("close", interrupted);
    signal.addEventListener("abort", interrupted, { once: true });
    if (signal.aborted || socket.destroyed || socket.readableEnded) interrupted();
    else socket.resume();
  });
}

export async function openReviewFrame(socket: Socket, key: Buffer, nonces: Nonces, direction: Direction,
  cap: number, signal: AbortSignal): Promise<Buffer> {
  const frame = await readFrame(socket, direction, cap, signal);
  const decipher = createDecipheriv("aes-256-gcm", frameKey(key, nonces, direction), oncePerKeyIv, { authTagLength: tagBytes });
  decipher.setAAD(frame.subarray(0, headerBytes));
  decipher.setAuthTag(frame.subarray(-tagBytes));
  return Buffer.concat([decipher.update(frame.subarray(headerBytes, -tagBytes)), decipher.final()]);
}
