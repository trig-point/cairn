import type { Frame } from "./windows-atomic-frame.ts";
import type { OwnerTranscript } from "./windows-atomic-proof.ts";

export const ATOMIC_PROTOCOL = "cairn-atomic-1";
const HELLO_BYTES = 64;

/** What the guardian says first: who it is, who it thinks owns it, when it started and its challenge. */
export type ServerHello = Readonly<{ guardianPid: number; guardianBirth: bigint; ownerPid: number; ownerBirth: bigint; nativeOrigin: number; serverChallenge: Buffer }>;

export function parseServerHello(frame: Frame): ServerHello {
  const payload = frame.payload;
  if (frame.kind !== "server-hello" || payload.byteLength !== HELLO_BYTES) throw new Error("the guardian's greeting is invalid");
  const nativeOrigin = payload.readBigUInt64LE(24);
  if (nativeOrigin > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("the guardian's greeting is invalid");
  return {
    guardianPid: payload.readUInt32LE(0), guardianBirth: payload.readBigUInt64LE(4), ownerPid: payload.readUInt32LE(12), ownerBirth: payload.readBigUInt64LE(16),
    nativeOrigin: Number(nativeOrigin), serverChallenge: Buffer.from(payload.subarray(32)),
  };
}

export function ownerTranscript(runId: string, hello: ServerHello, clientChallenge: Buffer): OwnerTranscript {
  return {
    protocol: ATOMIC_PROTOCOL, runId, owner: { pid: hello.ownerPid, birth: hello.ownerBirth }, guardian: { pid: hello.guardianPid, birth: hello.guardianBirth },
    nativeOrigin: hello.nativeOrigin, serverChallenge: hello.serverChallenge, clientChallenge,
  };
}
