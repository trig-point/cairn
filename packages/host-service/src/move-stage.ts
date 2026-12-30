import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_KEY_BYTES, MOVE_SEAL_TAG_BYTES } from "@cairn/contract/host-move";
import { moveTransferError } from "./move-seal.ts";

export type MoveReceivedItem = Readonly<{ name: string; open(): Readable }>;

const STAGING_CIPHER = "aes-256-gcm";
const STAGING_SIZE_BYTES = 4;
const nonceFor = (chunk: number) => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(chunk), 4);
  return nonce;
};

async function readExact(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, null);
    if (bytesRead === 0) throw new Error("The staged move item was cut.");
    offset += bytesRead;
  }
  return bytes;
}

function readStaged(path: string, key: Buffer, chunks: number): Readable {
  return Readable.from((async function* () {
    const file = await open(path, "r");
    try {
      for (let chunk = 0; chunk < chunks; chunk++) {
        const header = await readExact(file, STAGING_SIZE_BYTES);
        const size = header.readUInt32BE();
        if (size > MOVE_SEAL_CHUNK_BYTES || size === 0) throw new Error("The staged move item is damaged.");
        const sealed = await readExact(file, size + MOVE_SEAL_TAG_BYTES);
        const cipher = createDecipheriv(STAGING_CIPHER, key, nonceFor(chunk), { authTagLength: MOVE_SEAL_TAG_BYTES });
        cipher.setAAD(header);
        cipher.setAuthTag(sealed.subarray(size));
        const bytes = cipher.update(sealed.subarray(0, size));
        cipher.final();
        yield bytes;
      }
    } catch (error) {
      throw moveTransferError("Could not read the staged move item.", error);
    } finally {
      await file.close();
    }
  })(), { objectMode: false });
}

/** Staging survives a process kill only as ciphertext. Each item has its own in-memory key. */
export function stageMoveItem(name: string, path: string, file: FileHandle) {
  const key = randomBytes(MOVE_SEAL_KEY_BYTES);
  let chunks = 0;
  return {
    async write(bytes: Buffer): Promise<void> {
      const header = Buffer.allocUnsafe(STAGING_SIZE_BYTES);
      header.writeUInt32BE(bytes.length);
      const cipher = createCipheriv(STAGING_CIPHER, key, nonceFor(chunks++), { authTagLength: MOVE_SEAL_TAG_BYTES });
      cipher.setAAD(header);
      await file.writeFile(Buffer.concat([header, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]));
    },
    complete: (): MoveReceivedItem => ({ name, open: () => readStaged(path, key, chunks) }),
  };
}
