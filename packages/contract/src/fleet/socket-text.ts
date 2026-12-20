import { UplinkWireError } from "./uplink-wire.ts";

/**
 * A WebSocket message arrives as a string, an ArrayBuffer, a view over one, or a list of views,
 * and only the first stringifies to the frame's text; the rest give "[object Object]" or garbage.
 * The parameter is unknown rather than the ws library's RawData so the contract keeps no
 * dependency on a server library.
 */
export function decodeSocketText(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return data.map((chunk) => decodeSocketText(chunk)).join("");
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  throw new UplinkWireError("Uplink frame arrived as neither text nor binary data");
}
