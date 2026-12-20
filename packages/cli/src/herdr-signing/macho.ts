import { readFile } from "node:fs/promises";

const MACHO_CPU_TYPES = new Set([7, 12, 18, 0x01000007, 0x0100000c, 0x01000012]);

function thinExecutable(buffer: Buffer, offset: number, size: number): boolean {
  if (size < 32 || offset < 0 || offset + size > buffer.length) return false;
  const magic = buffer.readUInt32BE(offset);
  if (magic !== 0xfeedfacf && magic !== 0xcffaedfe) return false;
  const cpu = magic === 0xfeedfacf ? buffer.readUInt32BE(offset + 4) : buffer.readUInt32LE(offset + 4);
  const kind = magic === 0xfeedfacf ? buffer.readUInt32BE(offset + 12) : buffer.readUInt32LE(offset + 12);
  return MACHO_CPU_TYPES.has(cpu) && kind === 2;
}

function fatSliceExecutable(buffer: Buffer, entry: number, wide: boolean, headerSize: number): boolean {
  const cpu = buffer.readUInt32BE(entry);
  if (!MACHO_CPU_TYPES.has(cpu)) return false;
  const offset = wide ? buffer.readBigUInt64BE(entry + 8) : BigInt(buffer.readUInt32BE(entry + 8));
  const size = wide ? buffer.readBigUInt64BE(entry + 16) : BigInt(buffer.readUInt32BE(entry + 12));
  if (offset < BigInt(headerSize) || offset > BigInt(buffer.length) || size > BigInt(buffer.length) || offset + size > BigInt(buffer.length)) return false;
  const sliceOffset = Number(offset);
  const sliceSize = Number(size);
  if (!thinExecutable(buffer, sliceOffset, sliceSize)) return false;
  const sliceMagic = buffer.readUInt32BE(sliceOffset);
  const sliceCpu = sliceMagic === 0xfeedfacf ? buffer.readUInt32BE(sliceOffset + 4) : buffer.readUInt32LE(sliceOffset + 4);
  return sliceCpu === cpu;
}

export function isMachOExecutable(buffer: Buffer): boolean {
  if (buffer.length < 8) return false;
  const magic = buffer.readUInt32BE(0);
  if (magic === 0xfeedfacf || magic === 0xcffaedfe) return thinExecutable(buffer, 0, buffer.length);
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return false;
  // CAFEBABE also identifies Java classes, so fat headers need validated slices.
  const count = buffer.readUInt32BE(4);
  const wide = magic === 0xcafebabf;
  const width = wide ? 32 : 20;
  const headerSize = 8 + count * width;
  if (count < 1 || count > 20 || buffer.length < headerSize) return false;
  for (let index = 0; index < count; index++) {
    const entry = 8 + index * width;
    if (!fatSliceExecutable(buffer, entry, wide, headerSize)) return false;
  }
  return true;
}

export async function isMachOTarget(path: string): Promise<boolean> {
  try { return isMachOExecutable(await readFile(path)); } catch { return false; }
}
