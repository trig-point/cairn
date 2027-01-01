import type { Readable } from "node:stream";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CONNECT_RETRY_BUDGET_MILLISECONDS, retryConnect, systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { GATEWAY_PACK_ITEM, preOpenImageItem, MOVE_SEAL_CHECKPOINT_BYTES, MOVE_SEAL_CHUNK_BYTES, MOVE_SEAL_FRAME_BYTES, MOVE_SEAL_KEY_BYTES } from "@cairn/contract/host-move";
import { MovePipeCut, type DialMovePipe, type MovePipeEnd } from "./move-pipe-client.ts";
import { damagedMove, makeMoveReceiver, moveFingerprint, moveSealInfo, moveTransferError, openMoveSender, type ClearChunk, type MoveSealRecord } from "./move-seal.ts";
import { openMoveStaging, stageMoveItem, type MoveReceivedItem } from "./move-stage.ts";

export type MoveTransferOptions = Readonly<{
  record: MoveSealRecord;
  dial: DialMovePipe;
  signal: AbortSignal;
  clock?: RetryClock;
  /** Optional lower limit for encrypted staging, in bytes across the whole move. */
  maxStagingBytes?: number;
}>;
export type MoveSendItem = Readonly<{ name: string; chunks: AsyncIterable<Uint8Array> }>;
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
      (error: unknown) => error instanceof MovePipeCut ? error : new MovePipeCut(undefined, { cause: error }));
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
  pipeKey: string,
  position: () => number,
  transfer: (pipe: MovePipeEnd, reader: PipeReader) => Promise<void>,
  onCut?: () => void,
): Promise<void> {
  const attempt = async () => {
    signal.throwIfAborted();
    const before = position();
    let pipe: MovePipeEnd | undefined;
    try {
      pipe = await dial(pipeKey, signal);
      await transfer(pipe, new PipeReader(pipe));
      return "done" as const;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof MovePipeCut)) throw error;
      onCut?.();
      return position() > before ? "progress" as const : error;
    } finally {
      pipe?.close();
    }
  };
  // A connected pipe can spend longer pairing than the reconnect budget.
  let result = await attempt();
  while (result !== "done") {
    result = await retryConnect(attempt, value => value instanceof MovePipeCut ? "The pipe was cut." : undefined, { signal, clock });
    signal.throwIfAborted();
    if (result instanceof MovePipeCut) throw new MovePipeCut("The move pipe was cut. Try the move again.", { cause: result });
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
    throw moveTransferError("Could not read a move item.", error);
  }
}

/** Holds only the current sealed frame. A reconnect either reuses it or gets proof it was saved. */
export async function sendMoveItems(options: MoveTransferOptions, items: readonly MoveSendItem[]): Promise<void> {
  const { fingerprint, pipeKey, info } = moveSealInfo(options.record, items.map(item => item.name));
  const chunks = readItems(items);
  let sender: Awaited<ReturnType<typeof openMoveSender>> | undefined;
  let next = 0;
  let pending: Buffer | undefined;
  const receiptDeadline = new AbortController();
  const stopWaiting = new AbortController();
  const signal = AbortSignal.any([options.signal, receiptDeadline.signal]);
  let waitingForAcceptance = false;
  try {
    await acrossPipe({ ...options, signal }, pipeKey, () => next, async (pipe, reader) => {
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
            throw moveTransferError("Could not seal a move chunk.", error);
          });
        }
        await pipe.send(pending);
        if (!checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "saved", next + 1)) throw damagedMove();
        pending = undefined;
        next += 1;
      }
      if (!waitingForAcceptance) {
        waitingForAcceptance = true;
        waitForReceipt(options.clock, receiptDeadline, stopWaiting.signal);
      }
      await pipe.send(checkpoint.make("received", next));
      if (!checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "accepted", next)) throw damagedMove();
      stopWaiting.abort();
      try {
        await pipe.send(checkpoint.make("confirmed", next));
        // Keep the connection open while the confirmation crosses the relay.
        await reader.read(1);
        throw damagedMove();
      } catch (error) {
        options.signal.throwIfAborted();
        if (!(error instanceof MovePipeCut)) throw error;
      }
    });
  } finally {
    stopWaiting.abort();
    await chunks.return(undefined);
  }
}

function waitForReceipt(clock: RetryClock | undefined, deadline: AbortController, stopped: AbortSignal): void {
  void (clock ?? systemRetryClock).wait(CONNECT_RETRY_BUDGET_MILLISECONDS, stopped).then(
    () => { if (!stopped.aborted) deadline.abort(new MovePipeCut("The move did not confirm the final receipt.")); },
    (error: unknown) => deadline.abort(error),
  );
}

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
      /** Cairn's existing private state directory. On Windows its ACL must be inherited by child directories. */
      privateRoot: string,
      use: (items: readonly MoveReceivedItem[]) => Promise<Result>,
      progress?: (item: MoveItemProgress) => void,
    ): Promise<Result> {
      const { fingerprint, pipeKey, info } = moveSealInfo(options.record, names);
      if (receiver.fingerprint !== fingerprint) throw new Error("The receiver fingerprint does not match the open move.");
      if (options.record.outcome === "pre-open" && options.maxStagingBytes === undefined) {
        throw new Error("Pre-open image transfer needs a staging space limit.");
      }
      if (used) throw new Error("The move receiver was already used.");
      used = true;
      const scratch = await openMoveStaging(privateRoot, options.maxStagingBytes);
      let output: FileHandle | undefined;
      let staging: ReturnType<typeof stageMoveItem> | undefined;
      const receiptDeadline = new AbortController();
      const stopWaiting = new AbortController();
      const signal = AbortSignal.any([options.signal, receiptDeadline.signal]);
      let waitingForReceipt = false;
      let acceptedSent = false;
      try {
        const received: MoveReceivedItem[] = [];
        let session: Awaited<ReturnType<typeof receiver.open>> | undefined;
        let next = 0, bytes = 0, started = performance.now();
        const transfer = acrossPipe({ ...options, signal }, pipeKey, () => next, async (pipe, reader) => {
          await pipe.send(receiver.publicKey);
          const enc = await reader.read(MOVE_SEAL_KEY_BYTES);
          session ??= await receiver.open(enc, info);
          if (!session.enc.equals(enc)) throw damagedMove();
          await pipe.send(session.checkpoint.make("saved", next));
          for (const name of names.slice(received.length)) {
            const path = join(scratch.path, String(received.length));
            const file = output ??= await open(path, "wx", 0o600);
            const item = staging ??= stageMoveItem(name, path, file);
            for (;;) {
              const frame = await reader.read(MOVE_SEAL_FRAME_BYTES);
              const chunk = await session.read(frame, name, next);
              let completed: MoveItemProgress | undefined;
              if (chunk.end) {
                await file.sync();
                await file.close();
                output = undefined;
                received.push(item.complete());
                staging = undefined;
                completed = { name, bytes, milliseconds: performance.now() - started };
                bytes = 0;
                started = performance.now();
              } else {
                await scratch.reserve(chunk.bytes.length);
                await item.write(chunk.bytes);
                await file.sync();
                bytes += chunk.bytes.length;
              }
              next += 1;
              if (completed !== undefined) {
                try { progress?.(completed); }
                catch (error) { process.emitWarning(moveTransferError("Could not report move progress.", error).message); }
              }
              await pipe.send(session.checkpoint.make("saved", next));
              if (completed !== undefined) break;
            }
          }
          if (!session.checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "received", next)) throw damagedMove();
          await pipe.send(session.checkpoint.make("accepted", next));
          acceptedSent = true;
          if (!session.checkpoint.matches(await reader.read(MOVE_SEAL_CHECKPOINT_BYTES), "confirmed", next)) throw damagedMove();
        }, () => {
          if (received.length !== names.length || waitingForReceipt) return;
          waitingForReceipt = true;
          waitForReceipt(options.clock, receiptDeadline, stopWaiting.signal);
        });
        await transfer.catch((error: unknown) => {
          // A lost confirmation cannot undo the receipt we verified. Refusals still fail the move.
          if (!acceptedSent || !(error instanceof MovePipeCut)) throw error;
        });
        stopWaiting.abort();
        options.signal.throwIfAborted();
        return await use(received);
      } finally {
        stopWaiting.abort();
        try { await output?.close(); } finally { await scratch.close(); }
      }
    },
  };
}

/** Opens the packed gateway only after the receiver has verified it. */
export async function receiveGatewayMove<Result>(
  options: MoveTransferOptions,
  receiver: Awaited<ReturnType<typeof createMoveReceiver>>,
  privateRoot: string,
  use: (input: Readable) => Promise<Result>,
): Promise<Result> {
  return receiver.receive(options, [options.record.outcome === "pre-open" ? preOpenImageItem(options.record) : GATEWAY_PACK_ITEM], privateRoot, async ([item]) => {
    const input = item!.open();
    try { return await use(input); } finally {
      input.destroy();
      if (!input.closed) await new Promise<void>(resolve => { input.once("close", resolve); });
    }
  });
}
