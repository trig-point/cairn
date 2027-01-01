/** The framing of a packed gateway: one byte of kind, four of length, then the bytes. */
import type { Readable } from "node:stream";
import { GATEWAY_PACK_ITEM } from "@cairn/contract/host-move";
import { sendMoveItems, type createMoveReceiver, type MoveTransferOptions } from "@cairn/host-service/move-transfer";

export const sendGatewayMove = (options: MoveTransferOptions, input: Readable): Promise<void> =>
  sendMoveItems(options, [{ name: GATEWAY_PACK_ITEM, chunks: input }]);

/** Opens the packed gateway only after the receiver has verified it. */
export async function receiveGatewayMove<Result>(
  options: MoveTransferOptions,
  receiver: Awaited<ReturnType<typeof createMoveReceiver>>,
  privateRoot: string,
  use: (input: Readable) => Promise<Result>,
): Promise<Result> {
  return receiver.receive(options, [GATEWAY_PACK_ITEM], privateRoot, async ([item]) => {
    const input = item!.open();
    try { return await use(input); } finally {
      input.destroy();
      if (!input.closed) await new Promise<void>(resolve => { input.once("close", resolve); });
    }
  });
}

export const FRAME = { manifest: 1, item: 2, data: 3, itemEnd: 4, end: 5 } as const;
type FrameKind = (typeof FRAME)[keyof typeof FRAME];
export type Frame = Readonly<{ kind: number; bytes: Buffer }>;

const CHUNK_BYTES = 1024 ** 2;
/** A volume's file list is the largest single frame. */
const LARGEST_FRAME_BYTES = 64 * CHUNK_BYTES;

export function frame(kind: FrameKind, bytes: Buffer): Buffer[] {
  const header = Buffer.alloc(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(bytes.length, 1);
  return [header, bytes];
}

export const jsonFrame = (kind: FrameKind, value: unknown) => frame(kind, Buffer.from(JSON.stringify(value)));

export function* dataFrames(bytes: Buffer): Generator<Buffer> {
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES) yield* frame(FRAME.data, bytes.subarray(at, at + CHUNK_BYTES));
}

export class PackProblem extends Error {}
const cut = (cause?: string) => Object.assign(new PackProblem("The packed data is cut off or damaged.", { cause }), { code: "MOVE_DAMAGED" });

/** Reads one frame at a time, so no more than a frame is held. */
export function frameReader(input: Readable) {
  const chunks = input[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let held: Buffer = Buffer.alloc(0);
  const nextChunk = () => chunks.next().catch((error: Error) => { throw cut(error.name); });
  const take = async (length: number): Promise<Buffer> => {
    const parts = [held];
    let size = held.length;
    while (size < length) {
      const next = await nextChunk();
      if (next.done) throw cut();
      parts.push(next.value);
      size += next.value.length;
    }
    const all = Buffer.concat(parts);
    held = all.subarray(length);
    return all.subarray(0, length);
  };
  const read = async (expected?: FrameKind) => {
    const header = await take(5);
    const kind = header.readUInt8(0), length = header.readUInt32BE(1);
    if (length > LARGEST_FRAME_BYTES || expected !== undefined && kind !== expected) throw cut();
    return { kind, bytes: await take(length) };
  };
  return Object.assign(read, { async finish() {
    if (held.length !== 0 || !(await nextChunk()).done) throw cut();
  } });
}

export function parseFrame<Value>({ bytes }: Frame): Value {
  try { return JSON.parse(bytes.toString("utf8")) as Value; }
  // The parser's words quote the frame, which can hold a sign-in, so only the kind of error goes along.
  catch (error) { throw cut((error as Error).name); }
}
