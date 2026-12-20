#!/usr/bin/env node
import { DaemonObservation } from "../src/daemon/observation.ts";

const DEFAULT_PROTOCOL_VERSION = 20;
const DEFAULT_DURATION_MS = 10_000;
const MAX_FRAME_BYTES = 4_194_304;

function requiredArgument(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(
      "usage: observe-pane.mts <socket-path> <pane-id> [protocol] [duration-ms]; "
        + `missing ${name}`,
    );
  }
  return value;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${value}`);
  }
  return parsed;
}

const socketPath = requiredArgument(process.argv[2], "socket-path");
const paneId = requiredArgument(process.argv[3], "pane-id");
const protocolVersion = positiveInteger(process.argv[4], DEFAULT_PROTOCOL_VERSION, "protocol");
const durationMs = positiveInteger(process.argv[5], DEFAULT_DURATION_MS, "duration-ms");

let frameCount = 0;
let stoppedByTimer = false;
let settle: (() => void) | undefined;
const stopped = new Promise<void>((resolve) => {
  settle = resolve;
});

process.stdout.write(
  `${JSON.stringify({ event: "opening", socketPath, paneId, protocolVersion, durationMs })}\n`,
);

const observation = new DaemonObservation(
  {
    socketPath,
    target: paneId,
    geometry: { width: 120, height: 40 },
    pinnedProtocolVersion: protocolVersion,
    helloTimeoutMs: 5_000,
    maxFrameBytes: MAX_FRAME_BYTES,
  },
  (frame) => {
    frameCount += 1;
    process.stdout.write(
      `${JSON.stringify({
        event: "frame",
        sequence: frame.sequence,
        full: frame.full,
        width: frame.geometry.width,
        height: frame.geometry.height,
        bytesHex: frame.bytes.toString("hex"),
        text: frame.bytes.toString("utf8"),
      })}\n`,
    );
  },
  (reason) => {
    process.stdout.write(`${JSON.stringify({ event: "closed", reason, frameCount })}\n`);
    if (!stoppedByTimer || frameCount === 0) {
      process.exitCode = 1;
    }
    settle?.();
  },
);

try {
  await observation.whenObserving();
  process.stdout.write(`${JSON.stringify({ event: "observing" })}\n`);
} catch (error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  process.stdout.write(`${JSON.stringify({ event: "handshake-failed", reason })}\n`);
}

const stopTimer = setTimeout(() => {
  stoppedByTimer = true;
  observation.close();
}, durationMs);

await stopped;
clearTimeout(stopTimer);
