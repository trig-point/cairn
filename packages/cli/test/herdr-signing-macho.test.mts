import assert from "node:assert/strict";
import { test } from "node:test";
import { isMachOExecutable } from "../src/herdr-signing/macho.ts";

function thin(little: boolean): Buffer {
  const buffer = Buffer.alloc(32);
  const write = little ? buffer.writeUInt32LE.bind(buffer) : buffer.writeUInt32BE.bind(buffer);
  write(0xfeedfacf, 0);
  write(0x0100000c, 4);
  write(2, 12);
  return buffer;
}
function fat(wide: boolean): Buffer {
  const width = wide ? 32 : 20;
  const buffer = Buffer.alloc(8 + width + 32);
  buffer.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  buffer.writeUInt32BE(1, 4);
  buffer.writeUInt32BE(0x0100000c, 8);
  if (wide) { buffer.writeBigUInt64BE(BigInt(8 + width), 16); buffer.writeBigUInt64BE(32n, 24); }
  else { buffer.writeUInt32BE(8 + width, 16); buffer.writeUInt32BE(32, 20); }
  thin(true).copy(buffer, 8 + width);
  return buffer;
}

for (const [name, fixture] of [["FEEDFACF", thin(false)], ["CFFAEDFE", thin(true)], ["CAFEBABE", fat(false)], ["CAFEBABF", fat(true)]] as const) {
  void test(`unsigned target accepts executable Mach-O ${name}`, () => { assert.equal(isMachOExecutable(fixture), true); });
}
