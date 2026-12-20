import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import { encodeControlFrame, isRefusal, MODEL_RELAY_REFUSAL_HEADER, type ControlFrame, type ModelRelayRefusal, type OpenFrame } from "./protocol.ts";

/** A refused upgrade as read from its response: the relay's reason word, or `unreadable` when none came back. */
export type RefusalReading = Readonly<{ status: number; reason: ModelRelayRefusal | "unreadable" }>;

export function refusalOf(response: IncomingMessage): RefusalReading {
  const header = response.headers[MODEL_RELAY_REFUSAL_HEADER];
  return { status: response.statusCode ?? 0, reason: isRefusal(header) ? header : "unreadable" };
}

export function sendControl(socket: WebSocket, frame: ControlFrame | OpenFrame): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(encodeControlFrame(frame));
}

export function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
