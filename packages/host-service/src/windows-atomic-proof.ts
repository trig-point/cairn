import { createHmac, timingSafeEqual } from "node:crypto";

const OWNER_SECRET_BYTES = 32;
const CHALLENGE_BYTES = 32;
const DOMAINS = { client: "cairn-atomic-owner-client-v1", server: "cairn-atomic-owner-server-v1" } as const;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_UINT64 = (1n << 64n) - 1n;

export type OwnerRole = keyof typeof DOMAINS;
/** A process as the kernel names it: its id and its creation FILETIME. */
type ProcessIdentity = Readonly<{ pid: number; birth: bigint }>;

export type OwnerTranscript = Readonly<{
  protocol: string;
  runId: string;
  owner: ProcessIdentity;
  guardian: ProcessIdentity;
  nativeOrigin: number;
  serverChallenge: Buffer;
  clientChallenge: Buffer;
}>;

function field(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(value.byteLength, 0);
  return Buffer.concat([length, value]);
}

function identityBytes(identity: ProcessIdentity): Buffer {
  if (!Number.isInteger(identity.pid) || identity.pid < 1 || identity.pid > 0xffffffff || identity.birth < 0n || identity.birth > MAX_UINT64) {
    throw new Error("process identity is invalid");
  }
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32LE(identity.pid, 0);
  bytes.writeBigUInt64LE(identity.birth, 4);
  return bytes;
}

/** Fixed order, every field length-delimited, so no two transcripts share a byte string. */
function transcriptBytes(role: OwnerRole, transcript: OwnerTranscript): Buffer {
  if (transcript.protocol === "" || !transcript.protocol.isWellFormed() || Buffer.byteLength(transcript.protocol, "utf8") > 256) throw new Error("protocol is invalid");
  if (!RUN_ID.test(transcript.runId)) throw new Error("run id is not a lowercase GUID");
  if (!Number.isSafeInteger(transcript.nativeOrigin) || transcript.nativeOrigin < 0) throw new Error("native origin is invalid");
  for (const challenge of [transcript.serverChallenge, transcript.clientChallenge]) if (challenge.byteLength !== CHALLENGE_BYTES) throw new Error("challenge has the wrong size");
  const origin = Buffer.alloc(8);
  origin.writeBigUInt64LE(BigInt(transcript.nativeOrigin), 0);
  return Buffer.concat([
    field(Buffer.from(DOMAINS[role], "utf8")), field(Buffer.from(transcript.protocol, "utf8")), field(Buffer.from(transcript.runId, "ascii")),
    field(identityBytes(transcript.owner)), field(identityBytes(transcript.guardian)), field(origin), field(transcript.serverChallenge), field(transcript.clientChallenge),
  ]);
}

export function ownerProof(role: OwnerRole, secret: Buffer, transcript: OwnerTranscript): Buffer {
  if (secret.byteLength !== OWNER_SECRET_BYTES) throw new Error("owner secret has the wrong size");
  return createHmac("sha256", secret).update(transcriptBytes(role, transcript)).digest();
}

/** The client's proof is never accepted as the server's: the domain is part of what is signed. */
export function verifyOwnerProof(role: OwnerRole, secret: Buffer, transcript: OwnerTranscript, presented: Buffer): boolean {
  const expected = ownerProof(role, secret, transcript);
  return presented.byteLength === expected.byteLength && timingSafeEqual(presented, expected);
}
