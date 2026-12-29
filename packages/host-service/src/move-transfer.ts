import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { retryConnect, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_SEAL_CHECKPOINT_BYTES, MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_FRAME_BYTES, MOVE_SEAL_KEY_BYTES } from "@cairn/contract/host-move";
import { MovePipeCut, type DialMovePipe, type MovePipeEnd } from "./move-pipe-client.ts";
import { damagedMove, makeMoveReceiver, moveFingerprint, moveSealInfo, openMoveSender, type ClearChunk, type MoveSealRecord } from "./move-seal.ts";
import { securePrivateDirectory } from "./windows-private-publication.ts";

export type MoveTransferOptions = Readonly<{
  record: MoveSealRecord;
  dial: DialMovePipe;
  signal: AbortSignal;
  clock?: RetryClock;
}>;
export type MoveSendItem = Readonly<{ name: string; chunks: AsyncIterable<Uint8Array> }>;
export type MoveReceivedItem = Readonly<{ name: string; path: string }>;
export type MoveItemProgress = Readonly<{ name: string; bytes: number; milliseconds: number }>;

class PipeReader {
  readonly #iterator: AsyncIterator<Buffer>;
  #incoming: Promise<Buffer | MovePipeCut>;
  #held: Buffer = Buffer.alloc(0);

  constructor(pipe: MovePipeEnd) {
    this.#iterator = pipe.received[Symbol.asyncIterator]();
    this.#incoming = this.#readAhead();
  }

  #readAhead(): Promise<Buffer | MovePipeCut> {
    return this.#iterator.next().then(result => result.done ? new MovePipeCut() : result.value,
      (error: unknown) => error instanceof MovePipeCut ? error : new MovePipeCut());
  }

  async read(size: number): Promise<Buffer> {
    const frame = Buffer.allocUnsafe(size);
    for (let written = 0; written < size;) {
      if (this.#held.length === 0) {
        const bytes = await this.#incoming;
        if (bytes instanceof MovePipeCut) throw bytes;
        this.#held = bytes;
        // Keep reading while the receiver checks or syncs the current frame.
        this.#incoming = this.#readAhead();
      }
      const copied = this.#held.copy(frame, written, 0, size - written);
      this.#held = this.#held.subarray(copied);
      written += copied;
    }
    return frame;
  }
}

async function acrossPipe(
  { dial, signal, clock }: MoveTransferOptions,
  fingerprint: string,
  position: () => number,
  transfer: (pipe: MovePipeEnd, reader: PipeReader) => Promise<void>,
): Promise<void> {
  for (;;) {
    const result = await retryConnect(async () => {
      signal.throwIfAborted();
      const before = position();
      let pipe: MovePipeEnd | undefined;
      try {
        pipe = await dial(fingerprint, signal);
        await transfer(pipe, new PipeReader(pipe));
        return "done";
      } catch (error) {
        if (!(error instanceof MovePipeCut)) throw error;
        return position() > before ? "progress" : "cut";
      } finally {
        pipe?.close();
      }
    }, result => result === "cut" ? "The pipe was cut." : undefined, { signal, clock });
    if (result === "done") return;
    if (result === "cut") throw new MovePipeCut("The move pipe was cut. Try the move again.");
  }
}

async function* readItems(items: readonly MoveSendItem[]): AsyncGenerator<ClearChunk & { name: string }> {
  try {
    for (const { name, chunks } of items) {
      let buffer = Buffer.allocUnsafe(MOVE_SEAL_CHUNK_BYTES);
      let used = 0;
      for await (const bytes of chunks) {
        for (let offset = 0; offset < bytes.length;) {
          const size = Math.min(buffer.length - used, bytes.length - offset);
          buffer.set(bytes.subarray(offset, offset + size), used);
          used += size;
          offset += size;
          if (used === buffer.length) {
            yield { name, bytes: buffer, end: false };
            buffer = Buffer.allocUnsafe(MOVE_SEAL_CHUNK_BYTES);
            used = 0;
          }
        }
      }
      if (used > 0) yield { name, bytes: buffer.subarray(0, used), end: false };
      yield { name, bytes: Buffer.alloc(0), end: true };
    }
  } catch (error) {
    throw new Error("Could not read a move item.", { cause: error instanceof Error ? error.name : undefined });
  }
}

/** Holds only the current sealed frame. A reconnect either reuses it or gets proof it was saved. */
export async function sendMoveItems(options: MoveTransferOptions, items: readonly MoveSendItem[]): Promise<void> {
  const { fingerprint, info } = moveSealInfo(options.record, items.map(item => item.name));
  const chunks = readItems(items);
  let sender: Awaited<ReturnType<typeof openMoveSender>> | undefined;
  let next = 0;
  let pending: Buffer | undefined;
  try {
    await acrossPipe(options, fingerprint, () => next, async (pipe, reader) => {
      const publicKey = await reader.read(MOVE_SEAL_KEY_BYTES);
      if (moveFingerprint(publicKey) !== fingerprint) throw new Error("The receiver fingerprint does not match the open move.");
      sender ??= await openMoveSender(publicKey, info);
      const { checkpoint } = sender;
      await pipe.send(sender.enc);
      const saved = await reader.read(MOVE_SEAL_CHECKPOINT_BYTES);
      if (pending !== undefined && checkpoint.matches(saved, "saved", next + 1)) {
        pending = undefined;
        next += 1;
      } else if (!checkpoint.matches(saved, "saved", next)) {
        throw damagedMove();
      }
      for (;;) {
        if (pending === undefined) {
          const chunk = await chunks.next();
          if (chunk.done) break;
          pending = await sender.seal(chunk.value, chunk.value.name, next).catch((error: unknown) => {
            throw new Error("Could not seal a move chunk.", { cause: error instanceof Error ? error.name : undefined });
          });
        }
        await pipe.send(pending);
        if (!checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "saved", next + 1)) throw damagedMove();
        pending = undefined;
        next += 1;
      }
      await pipe.send(checkpoint.make("received", next));
      // Closing here could discard the receipt while it crosses the relay.
      await reader.read(1).then(() => { throw damagedMove(); }, (error: unknown) => {
        options.signal.throwIfAborted();
        if (!(error instanceof MovePipeCut)) throw error;
      });
    });
  } finally {
    await chunks.return(undefined);
  }
}

export type MoveReceiver = Awaited<ReturnType<typeof createMoveReceiver>>;

/** Makes one receiver attempt. Report its fingerprint before either machine dials the move pipe. */
export async function createMoveReceiver() {
  const receiver = await makeMoveReceiver();
  let used = false;
  return {
    fingerprint: receiver.fingerprint,
    /** Gives the callback temporary access to verified files on the receiving machine. */
    async receive<Result>(
      options: MoveTransferOptions,
      names: readonly string[],
      privateRoot: string,
      use: (items: readonly MoveReceivedItem[]) => Promise<Result>,
      progress?: (item: MoveItemProgress) => void,
    ): Promise<Result> {
      const { fingerprint, info } = moveSealInfo(options.record, names);
      if (receiver.fingerprint !== fingerprint) throw new Error("The receiver fingerprint does not match the open move.");
      if (used) throw new Error("The move receiver was already used.");
      used = true;
      const scratch = await mkdtemp(join(privateRoot, ".move-"));
      let output: FileHandle | undefined;
      try {
        await securePrivateDirectory(scratch);
        const received: MoveReceivedItem[] = [];
        let session: Awaited<ReturnType<typeof receiver.open>> | undefined;
        let next = 0, bytes = 0, started = performance.now();
        const transfer = acrossPipe(options, fingerprint, () => next, async (pipe, reader) => {
          await pipe.send(receiver.publicKey);
          const enc = await reader.read(MOVE_SEAL_KEY_BYTES);
          session ??= await receiver.open(enc, info);
          if (!session.enc.equals(enc)) throw damagedMove();
          await pipe.send(session.checkpoint.make("saved", next));
          for (const name of names.slice(received.length)) {
            const path = join(scratch, String(received.length));
            const file = output ??= await open(path, "wx", 0o600);
            for (;;) {
              const frame = await reader.read(MOVE_SEAL_FRAME_BYTES);
              const chunk = await session.read(frame, name, next);
              if (chunk.end) {
                await file.sync();
                await file.close();
                output = undefined;
                received.push({ name, path });
                progress?.({ name, bytes, milliseconds: performance.now() - started });
                bytes = 0;
                started = performance.now();
              } else {
                await file.writeFile(chunk.bytes);
                await file.sync();
                bytes += chunk.bytes.length;
              }
              next += 1;
              await pipe.send(session.checkpoint.make("saved", next));
              if (chunk.end) break;
            }
          }
          if (!session.checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "received", next)) throw damagedMove();
        });
        await transfer.catch((error: unknown) => {
          // The sender may already have its last acknowledgement if the final receipt is lost.
          if (!(error instanceof MovePipeCut) || received.length !== names.length || options.signal.aborted) throw error;
        });
        return await use(received);
      } finally {
        try { await output?.close(); } finally { await rm(scratch, { recursive: true, force: true }); }
      }
    },
  };
}
