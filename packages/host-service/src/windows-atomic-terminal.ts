import { createHash } from "node:crypto";
import { frameBody, type Frame } from "./windows-atomic-frame.ts";

export const ATOMIC_TERMINAL_STATUS = { normal: 0, unconfirmed: 1, fault: 2, deadline: 124 } as const;

export function readAtomicTerminal(frame: Frame): Readonly<{ status: number; cleanupUntil: number; workerExit: number; folderRemoved: boolean }> {
  if (frame.kind !== "terminal" || frame.payload.byteLength !== 14) throw new Error("terminal payload is invalid");
  const status = frame.payload.readUInt8(0);
  if (!Object.values(ATOMIC_TERMINAL_STATUS).some((allowed) => allowed === status)) throw new Error("terminal status is invalid");
  const cleanupUntil = frame.payload.readBigUInt64LE(1);
  const removed = frame.payload.readUInt8(13);
  if (cleanupUntil < 1n || cleanupUntil > BigInt(Number.MAX_SAFE_INTEGER) || removed > 1 || (status !== ATOMIC_TERMINAL_STATUS.unconfirmed && removed !== 1)) throw new Error("terminal observations are invalid");
  return { status, cleanupUntil: Number(cleanupUntil), workerExit: frame.payload.readUInt32LE(9), folderRemoved: removed === 1 };
}

/** What the acknowledgement commits to: every byte of the terminal frame, header included. */
export function terminalDigest(terminal: Frame): Buffer {
  if (terminal.kind !== "terminal") throw new Error("not a terminal frame");
  return createHash("sha256").update(frameBody(terminal)).digest();
}

/** Names the terminal sequence and its digest, so only this exact frame is acknowledged. */
export function terminalAck(terminal: Frame, ackSequence: bigint): Frame {
  const payload = Buffer.alloc(40);
  payload.writeBigUInt64LE(terminal.sequence, 0);
  terminalDigest(terminal).copy(payload, 8);
  return { kind: "terminal-ack", runId: terminal.runId, sequence: ackSequence, payload };
}
