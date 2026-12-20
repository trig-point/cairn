import { DaemonProtocolError, getDaemonProtocolLayout } from "@cairn/contract";
import { BincodeReader, BincodeWriter } from "./bincode.ts";

export {
  DAEMON_PROTOCOL_LAYOUTS,
  DaemonProtocolError,
  getDaemonProtocolLayout,
} from "@cairn/contract";
export type { DaemonProtocolLayout } from "@cairn/contract";

/**
 * The herdr client protocol: `[u32LE length][bincode payload]` with two supported wire layouts.
 * The configured protocol version selects the layout; `connector.daemon.forkCommit` records
 * the source revision whose framing the connector uses.
 */
export const LENGTH_PREFIX_BYTES = 4;

const CLIENT_HELLO_VARIANT = 0;
const SERVER_WELCOME_VARIANT = 0;
const DEFAULT_DAEMON_PROTOCOL_VERSION = 20;

/** `RenderEncoding::TerminalAnsi`, the encoding that yields server-rendered ANSI frames. */
const RENDER_ENCODING_TERMINAL_ANSI = 1;
/** `ClientKeybindings::Server`; an observer sends no input, so it asks for no local profile. */
const CLIENT_KEYBINDINGS_SERVER = 0;
/** `ClientLaunchMode::TerminalAttach`, which the daemon requires before it honours an observe. */
const CLIENT_LAUNCH_MODE_TERMINAL_ATTACH = 2;

export type ObserverGeometry = Readonly<{
  width: number;
  height: number;
}>;

type DaemonWelcome = Readonly<{
  kind: "welcome";
  protocolVersion: number;
  encoding: number;
  error: string | undefined;
}>;

export type DaemonTerminalFrame = Readonly<{
  kind: "terminal-frame";
  sequence: number;
  geometry: ObserverGeometry;
  full: boolean;
  bytes: Buffer;
}>;

type DaemonShutdown = Readonly<{
  kind: "shutdown";
  reason: string | undefined;
}>;

type DaemonOther = Readonly<{
  kind: "other";
  variant: number;
}>;

export type DaemonServerMessage =
  | DaemonWelcome
  | DaemonTerminalFrame
  | DaemonShutdown
  | DaemonOther;

function frame(payload: Buffer): Buffer {
  const lengthPrefix = Buffer.alloc(LENGTH_PREFIX_BYTES);
  lengthPrefix.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([lengthPrefix, payload]);
}

export function assertGeometry(geometry: ObserverGeometry): void {
  const { width, height } = geometry;
  if (!Number.isSafeInteger(width) || width < 1 || width > 0xffff) {
    throw new DaemonProtocolError(`Observer width must be a u16 of at least 1, got ${width}`);
  }
  if (!Number.isSafeInteger(height) || height < 1 || height > 0xffff) {
    throw new DaemonProtocolError(`Observer height must be a u16 of at least 1, got ${height}`);
  }
}

export function encodeHello(protocolVersion: number, geometry: ObserverGeometry): Buffer {
  const layout = getDaemonProtocolLayout(protocolVersion);
  assertGeometry(geometry);
  const writer = new BincodeWriter()
    .variant(CLIENT_HELLO_VARIANT)
    .varUint(protocolVersion)
    .varUint(geometry.width)
    .varUint(geometry.height)
    .varUint(0)
    .varUint(0);
  if (layout.helloShape === "fork") {
    writer
      .variant(RENDER_ENCODING_TERMINAL_ANSI)
      .variant(CLIENT_KEYBINDINGS_SERVER)
      .variant(CLIENT_LAUNCH_MODE_TERMINAL_ATTACH);
  } else {
    writer.bool(false);
  }
  return frame(writer.payload());
}

export function encodeObserveTerminal(
  target: string,
  protocolVersion = DEFAULT_DAEMON_PROTOCOL_VERSION,
): Buffer {
  if (target.length === 0) {
    throw new DaemonProtocolError("Observe target must be a non-empty pane identifier");
  }
  const layout = getDaemonProtocolLayout(protocolVersion);
  return frame(
    new BincodeWriter().variant(layout.observeTerminalVariant).string(target).payload(),
  );
}

/**
 * Asks the daemon to treat this connection as the terminal's writable controller, which is what
 * carries the hello geometry into the pty. `takeover` is always false from here: kicking whoever
 * already holds the attach would take a pane away from its owner to change its width.
 */
export function encodeControlTerminal(
  target: string,
  protocolVersion = DEFAULT_DAEMON_PROTOCOL_VERSION,
): Buffer {
  if (target.length === 0) {
    throw new DaemonProtocolError("Control target must be a non-empty pane identifier");
  }
  const layout = getDaemonProtocolLayout(protocolVersion);
  const variant = layout.controlTerminalVariant;
  if (variant === undefined) {
    throw new DaemonProtocolError(
      `Daemon protocol version ${protocolVersion} has no known control terminal variant`,
    );
  }
  return frame(
    new BincodeWriter().variant(variant).string(target).bool(false).payload(),
  );
}

export function decodeServerMessage(
  payload: Buffer,
  protocolVersion = DEFAULT_DAEMON_PROTOCOL_VERSION,
): DaemonServerMessage {
  const layout = getDaemonProtocolLayout(protocolVersion);
  const reader = new BincodeReader(payload);
  const variant = reader.varNumber();
  if (variant === SERVER_WELCOME_VARIANT) {
    return {
      kind: "welcome",
      protocolVersion: reader.varNumber(),
      encoding: reader.varNumber(),
      error: reader.option(() => reader.string()),
    };
  }
  if (variant === layout.serverTerminalVariant) {
    const sequence = reader.varNumber();
    const width = reader.varNumber();
    const height = reader.varNumber();
    const full = reader.bool();
    return {
      kind: "terminal-frame",
      sequence,
      geometry: { width, height },
      full,
      bytes: Buffer.from(reader.bytes()),
    };
  }
  if (variant === layout.serverShutdownVariant) {
    return { kind: "shutdown", reason: reader.option(() => reader.string()) };
  }
  return { kind: "other", variant };
}

export type FramedPayloads = Readonly<{
  payloads: readonly Buffer[];
  remainder: Buffer;
}>;

/**
 * Splits whatever has arrived into complete payloads plus the partial tail. A frame larger than
 * `maxFrameBytes` throws rather than allocating: a corrupt prefix would otherwise ask for gigabytes.
 */
export function splitFrames(buffered: Buffer, maxFrameBytes: number): FramedPayloads {
  const payloads: Buffer[] = [];
  let remainder = buffered;
  while (remainder.byteLength >= LENGTH_PREFIX_BYTES) {
    const declaredLength = remainder.readUInt32LE(0);
    if (declaredLength > maxFrameBytes) {
      throw new DaemonProtocolError(
        `Daemon frame declares ${declaredLength} bytes, above the ${maxFrameBytes} byte bound`,
      );
    }
    if (remainder.byteLength < LENGTH_PREFIX_BYTES + declaredLength) {
      break;
    }
    payloads.push(
      Buffer.from(remainder.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + declaredLength)),
    );
    remainder = remainder.subarray(LENGTH_PREFIX_BYTES + declaredLength);
  }
  return { payloads, remainder: Buffer.from(remainder) };
}
