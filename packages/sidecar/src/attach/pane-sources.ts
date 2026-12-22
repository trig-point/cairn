import type { PaneFrameRing, PaneFrameSource } from "./index.ts";

export type PaneSourceTarget = Readonly<{
  nodeId: string;
  sessionId: string;
  paneId: string;
  /** Stream the pane only while it holds this terminal. */
  expectedTerminalId?: string;
}>;

export type PaneSourceOpenResult =
  | Readonly<{
      kind: "opened";
      source: PaneFrameSource;
      ring: PaneFrameRing;
    }>
  | Readonly<{
      kind: "unavailable";
      reason: string;
    }>
  | Readonly<{
      kind: "not-implemented";
    }>;

export interface PaneSourceProvider {
  /**
   * Returns one stable source and ring per target for that target's lifetime, including after
   * full release. The provider owns release on the daemon side (task 2.10), and every open
   * returns the same pair so a re-attach reuses the ring and its epoch never resets. It builds
   * the ring at maxFrameRingBytes, which the router reads from configuration.
   */
  open(target: PaneSourceTarget, maxFrameRingBytes: number): PaneSourceOpenResult;
}

export class UnavailablePaneSourceProvider implements PaneSourceProvider {
  public open(target: PaneSourceTarget, maxFrameRingBytes: number): PaneSourceOpenResult {
    void target;
    void maxFrameRingBytes;
    return { kind: "not-implemented" };
  }
}
