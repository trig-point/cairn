import assert from "node:assert/strict";

export const PE_MACHINE_X64 = 0x8664;
export const PE_SUBSYSTEM_WINDOWS_GUI = 2;

/** Machine and subsystem fields of a PE image, read from its headers (the compiler flags are not trusted). */
export function peHeader(bytes: Buffer): { machine: number; subsystem: number } {
  assert.equal(bytes.toString("latin1", 0, 2), "MZ", "Not a PE image");
  const header = bytes.readInt32LE(0x3c);
  assert.equal(bytes.toString("latin1", header, header + 4), "PE\0\0", "Not a PE image");
  // The optional header starts 24 bytes into the PE header; its subsystem field sits 68 bytes in for both PE32 and PE32+.
  return { machine: bytes.readUInt16LE(header + 4), subsystem: bytes.readUInt16LE(header + 24 + 68) };
}
