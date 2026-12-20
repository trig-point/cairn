export type DaemonProtocolLayout = Readonly<{
  helloShape: "fork" | "upstream-v0.9.0";
  observeTerminalVariant: number;
  /**
   * `ClientMessage::ControlTerminal`, the only mode whose reported geometry reaches the pty
   * (herdr v0.9.0 headless.rs:1396 and :2184). Absent where this layout's ordering for it has not
   * been read from that layout's source; a resize refuses there rather than guessing a byte.
   */
  controlTerminalVariant?: number;
  serverTerminalVariant: number;
  serverShutdownVariant: number;
}>;

export const DAEMON_PROTOCOL_LAYOUTS: Readonly<Record<number, DaemonProtocolLayout>> =
  Object.freeze({
    20: {
      helloShape: "fork",
      observeTerminalVariant: 8,
      serverTerminalVariant: 2,
      serverShutdownVariant: 4,
    },
    22: {
      helloShape: "upstream-v0.9.0",
      observeTerminalVariant: 7,
      controlTerminalVariant: 8,
      serverTerminalVariant: 1,
      serverShutdownVariant: 3,
    },
  });

export class DaemonProtocolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DaemonProtocolError";
  }
}

export function getDaemonProtocolLayout(protocolVersion: number): DaemonProtocolLayout {
  const layout = DAEMON_PROTOCOL_LAYOUTS[protocolVersion];
  if (layout === undefined) {
    throw new DaemonProtocolError(
      `Unsupported daemon protocol version ${protocolVersion}; supported versions are 20 and 22`,
    );
  }
  return layout;
}
