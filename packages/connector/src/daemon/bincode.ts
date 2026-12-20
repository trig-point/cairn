/**
 * bincode `config::standard` for the herdr client protocol: little-endian, variable-length
 * integers, enum variants as a variable-length u32 index. Hand-rolled because the daemon
 * frames every message this way and no published reader for this dialect exists in Node.
 */

const SINGLE_BYTE_CEILING = 251;

const WIDTH_MARKERS: ReadonlyMap<number, number> = new Map([
  [251, 2],
  [252, 4],
  [253, 8],
  [254, 16],
]);

export class BincodeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BincodeError";
  }
}

export class BincodeWriter {
  private readonly bytes: number[] = [];

  public varUint(value: number): this {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BincodeError(`bincode variable-length integer must be a non-negative safe integer, got ${value}`);
    }
    if (value < SINGLE_BYTE_CEILING) {
      this.bytes.push(value);
      return this;
    }
    if (value <= 0xffff) {
      return this.pushWidth(251, BigInt(value), 2);
    }
    if (value <= 0xffff_ffff) {
      return this.pushWidth(252, BigInt(value), 4);
    }
    return this.pushWidth(253, BigInt(value), 8);
  }

  public variant(index: number): this {
    return this.varUint(index);
  }

  public bool(value: boolean): this {
    this.bytes.push(value ? 1 : 0);
    return this;
  }

  public string(value: string): this {
    const encoded = Buffer.from(value, "utf8");
    this.varUint(encoded.byteLength);
    for (const byte of encoded) {
      this.bytes.push(byte);
    }
    return this;
  }

  public payload(): Buffer {
    return Buffer.from(this.bytes);
  }

  private pushWidth(marker: number, value: bigint, width: number): this {
    this.bytes.push(marker);
    for (let shift = 0n; shift < BigInt(width) * 8n; shift += 8n) {
      this.bytes.push(Number((value >> shift) & 0xffn));
    }
    return this;
  }
}

export class BincodeReader {
  private readonly buffer: Buffer;
  private offset = 0;

  public constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  public varUint(): bigint {
    const leadByte = this.readByte();
    if (leadByte < SINGLE_BYTE_CEILING) {
      return BigInt(leadByte);
    }
    const width = WIDTH_MARKERS.get(leadByte);
    if (width === undefined) {
      throw new BincodeError(`bincode lead byte ${leadByte} is not a width marker`);
    }
    this.require(width);
    let value = 0n;
    for (let index = width - 1; index >= 0; index -= 1) {
      value = (value << 8n) | BigInt(this.buffer.readUInt8(this.offset + index));
    }
    this.offset += width;
    return value;
  }

  public varNumber(): number {
    const value = this.varUint();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new BincodeError(`bincode integer ${value} exceeds the safe integer range`);
    }
    return Number(value);
  }

  public bool(): boolean {
    const byte = this.readByte();
    if (byte > 1) {
      throw new BincodeError(`bincode boolean must be 0 or 1, got ${byte}`);
    }
    return byte === 1;
  }

  public bytes(): Buffer {
    const length = this.varNumber();
    this.require(length);
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  public string(): string {
    return this.bytes().toString("utf8");
  }

  public option<Value>(readValue: () => Value): Value | undefined {
    return this.bool() ? readValue() : undefined;
  }

  private readByte(): number {
    this.require(1);
    const byte = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return byte;
  }

  private require(byteCount: number): void {
    if (this.offset + byteCount > this.buffer.byteLength) {
      throw new BincodeError(
        `bincode read of ${byteCount} bytes at offset ${this.offset} runs past the ${this.buffer.byteLength} byte payload`,
      );
    }
  }
}
