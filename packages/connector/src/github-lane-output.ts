import type { Readable, Writable } from "node:stream";

function suffixLength(bytes: Buffer, patterns: readonly Buffer[]): number {
  let keep = 0;
  for (const pattern of patterns) {
    for (let length = Math.min(bytes.length, pattern.length - 1); length > keep; length--) {
      if (bytes.subarray(bytes.length - length).equals(pattern.subarray(0, length))) { keep = length; break; }
    }
  }
  return keep;
}

export function forwardFiltered(source: Readable, target: Writable, secrets: readonly string[]): void {
  const patterns = secrets.filter(Boolean).map(value => Buffer.from(value)).sort((left, right) => right.length - left.length);
  const redacted = Buffer.from("[redacted]");
  target.once("error", () => source.destroy());
  let pending = Buffer.alloc(0);
  function flush(final: boolean): void {
    const boundary = pending.length - (final ? 0 : suffixLength(pending, patterns));
    const output: Buffer[] = [];
    let offset = 0;
    while (offset < boundary) {
      let next = boundary;
      let length = 0;
      for (const pattern of patterns) {
        const found = pending.indexOf(pattern, offset);
        if (found >= 0 && found < next) {
          next = found;
          length = pattern.length;
        }
      }
      output.push(pending.subarray(offset, next));
      if (length > 0) output.push(redacted);
      offset = next + length;
    }
    if (offset > 0 && !target.write(Buffer.concat(output)) && !final) {
      source.pause();
      target.once("drain", () => source.resume());
    }
    pending = pending.subarray(offset);
  }
  source.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    flush(false);
  });
  source.on("end", () => flush(true));
}
