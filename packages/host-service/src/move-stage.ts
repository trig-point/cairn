import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstat, mkdtemp, open, readdir, rm, statfs, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_KEY_BYTES, MOVE_SEAL_TAG_BYTES } from "@cairn/contract/host-move";
import { moveTransferError } from "./move-seal.ts";
import { tryTakeRunLock } from "./run-lock.ts";

export type MoveReceivedItem = Readonly<{ name: string; open(): Readable }>;

const STAGING_CIPHER = "aes-256-gcm";
const STAGING_SIZE_BYTES = 4;
const STAGING_HEADROOM_BYTES = 1024n ** 3n;
const STAGING_PREFIX = ".move-";
const stagingName = new RegExp(`^\\${STAGING_PREFIX}[a-zA-Z0-9]{6}$`, "u");

async function removeStaging(path: string): Promise<void> {
  try { await rm(path, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) {
    if (!(error instanceof Error) || !("code" in error) || (error.code !== "EBUSY" && error.code !== "EPERM")) throw error;
    process.emitWarning(`Move staging could not be removed (${error.code}). The next move will retry cleanup.`);
  }
}

async function stagingFree(path: string): Promise<bigint> {
  const { bavail, bsize } = await statfs(path, { bigint: true });
  return bavail * bsize;
}

/** Setup secures the Windows state root and its inherited ACL. Callers must supply that root, since Node's stat cannot check the ACL. */
export async function openMoveStaging(root: string, maxBytes?: number) {
  const directory = await lstat(root);
  const uid = process.getuid?.();
  if (!directory.isDirectory() || (uid !== undefined && (directory.uid !== uid || (directory.mode & 0o077) !== 0))) {
    throw new Error("The move staging root must be a private Cairn state directory.");
  }
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new Error("Invalid move staging limit.");
  const attempt = await tryTakeRunLock(join(root, ".move-staging.db"));
  if (attempt.kind !== "held") throw new Error("Could not lock the move staging directory.", { cause: attempt.kind });
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && stagingName.test(entry.name)) await removeStaging(join(root, entry.name));
    }
    const free = await stagingFree(root);
    const budget = maxBytes === undefined || BigInt(maxBytes) > free - STAGING_HEADROOM_BYTES
      ? free - STAGING_HEADROOM_BYTES : BigInt(maxBytes);
    const path = await mkdtemp(join(root, STAGING_PREFIX));
    let written = 0n;
    return {
      path,
      async reserve(payloadBytes: number): Promise<void> {
        const storedBytes = BigInt(payloadBytes + STAGING_SIZE_BYTES + MOVE_SEAL_TAG_BYTES);
        if (written + storedBytes > budget || storedBytes + STAGING_HEADROOM_BYTES > await stagingFree(path)) {
          throw Object.assign(new Error("The move exceeds the staging space limit."), { code: "ENOSPC" });
        }
        written += storedBytes;
      },
      async close(): Promise<void> {
        try { await removeStaging(path); }
        catch (error) { process.emitWarning(moveTransferError("Move staging could not be removed. Check the private state directory before the next move.", error).message); }
        finally { attempt.lock.release(); }
      },
    };
  } catch (error) {
    attempt.lock.release();
    throw error;
  }
}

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
