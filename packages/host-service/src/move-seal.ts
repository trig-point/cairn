import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  preOpenImageItem, preOpenImagePipeKey, preOpenImageTransferSchema, type PreOpenImageTransfer,
  MOVE_SEAL_CHECKPOINT_BYTES, MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_CHUNK_HEADER_BYTES, MOVE_SEAL_KEY_BYTES, MOVE_SEAL_VERSION,
} from "@cairn/contract/host-move";
import { keyFingerprintSchema, type HostRecordEntry } from "@cairn/contract/host-record";
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
export const moveTransferError = (message: string, cause: unknown) => Object.assign(new Error(message,
  { cause: cause instanceof Error ? cause.name : undefined }), cause instanceof Error && "code" in cause
  && typeof cause.code === "string" && ["ENOSPC", "GATEWAY_HOLD", "GATEWAY_LEFTOVER", "MOVE_DAMAGED"].includes(cause.code) ? { code: cause.code } : {});
export const damagedMove = (cause?: unknown) => Object.assign(moveTransferError("The move data is damaged or out of order.", cause), { code: "MOVE_DAMAGED" });
export const moveFingerprint = (publicKey: Buffer): string => createHash("sha256").update(publicKey).digest("hex");

export type MoveSealRecord = Pick<HostRecordEntry, "role" | "number" | "outcome" | "receiverKey"> | PreOpenImageTransfer;

export function moveSealInfo(record: MoveSealRecord, names: readonly string[]) {
  if (record.outcome === "pre-open") {
    const image = preOpenImageTransferSchema.parse(record);
    if (names.length !== 1 || names[0] !== preOpenImageItem(image)) throw new Error("Only the approved image may be sent before the move opens.");
    const { role, number, receiverKey, planDigest, imageId } = image;
    return { fingerprint: receiverKey, pipeKey: preOpenImagePipeKey(image), info: Buffer.from(JSON.stringify([MOVE_SEAL_VERSION, role, number, receiverKey, names, planDigest, imageId])) };
  }
  const { role, number, outcome, receiverKey } = record;
  if (outcome !== "open" || receiverKey === undefined || !keyFingerprintSchema.safeParse(receiverKey).success) {
    throw new Error("The open move has no receiver fingerprint.");
  }
  if (names.length === 0 || new Set(names).size !== names.length || names.some(name => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(name))) {
    throw new Error("Give the move unique item names.");
  }
  // The fingerprint identifies the attempt. A restarted receiver makes a new one.
  return { fingerprint: receiverKey, pipeKey: receiverKey, info: Buffer.from(JSON.stringify([MOVE_SEAL_VERSION, role, number, receiverKey, names])) };
}

type Context = Awaited<ReturnType<typeof suite.createRecipientContext>>;
const chunkAad = (name: string, number: number) => Buffer.from(JSON.stringify([name, number]));
const receiptLabel = Buffer.from("move checkpoint v1");

async function checkpoints(context: Context) {
  const key = Buffer.from(await context.export(receiptLabel, MOVE_SEAL_KEY_BYTES));
  const make = (kind: "saved" | "received" | "accepted" | "confirmed", next: number) => {
    const checkpoint = Buffer.alloc(MOVE_SEAL_CHECKPOINT_BYTES);
    checkpoint.writeBigUInt64BE(BigInt(next));
    createHmac("sha256", key).update(kind).update(checkpoint.subarray(0, 8)).digest().copy(checkpoint, 8);
    return checkpoint;
  };
  return {
    make,
    matches: (bytes: Buffer, kind: Parameters<typeof make>[0], next: number) => timingSafeEqual(bytes, make(kind, next)),
  };
}

export type ClearChunk = Readonly<{ bytes: Buffer; end: boolean }>;

export async function openMoveSender(publicKey: Buffer, info: Buffer) {
  try {
    const context = await suite.createSenderContext({ recipientPublicKey: await suite.kem.deserializePublicKey(publicKey), info });
    return {
      enc: Buffer.from(context.enc),
      checkpoint: await checkpoints(context),
      async seal({ bytes, end }: ClearChunk, name: string, number: number) {
        const padded = Buffer.alloc(MOVE_SEAL_CHUNK_HEADER_BYTES + MOVE_SEAL_CHUNK_BYTES);
        padded.writeUInt8(Number(end));
        padded.writeUInt32BE(bytes.length, 1);
        bytes.copy(padded, MOVE_SEAL_CHUNK_HEADER_BYTES);
        return Buffer.from(await context.seal(padded, chunkAad(name, number)));
      },
    };
  } catch (error) {
    throw moveTransferError("Could not start a seal for the move.", error);
  }
}

export async function makeMoveReceiver() {
  const pair = await suite.kem.generateKeyPair();
  const publicKey = Buffer.from(await suite.kem.serializePublicKey(pair.publicKey));
  return {
    publicKey,
    fingerprint: moveFingerprint(publicKey),
    async open(enc: Buffer, info: Buffer) {
      try {
        const context = await suite.createRecipientContext({ recipientKey: pair.privateKey, enc, info });
        return {
          enc,
          checkpoint: await checkpoints(context),
          async read(frame: Buffer, name: string, number: number): Promise<ClearChunk> {
            const clear = Buffer.from(await context.open(frame, chunkAad(name, number)).catch((error: unknown) => {
              throw damagedMove(error);
            }));
            const end = clear.readUInt8();
            const size = clear.readUInt32BE(1);
            if ((end !== 0 && end !== 1) || size > MOVE_SEAL_CHUNK_BYTES || (end === 1 ? size !== 0 : size === 0)) throw damagedMove();
            return { bytes: clear.subarray(MOVE_SEAL_CHUNK_HEADER_BYTES, MOVE_SEAL_CHUNK_HEADER_BYTES + size), end: end === 1 };
          },
        };
      } catch (error) {
        throw moveTransferError("Could not open the move seal.", error);
      }
    },
  };
}
