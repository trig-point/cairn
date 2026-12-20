import type { PaneObserver } from "../input/index.ts";
import {
  HerdrDaemonClient,
  HerdrDaemonClientError,
} from "@cairn/herdr-client";

export {
  Deadline,
  HerdrDaemonClient,
  HerdrDaemonClientError,
  HerdrDaemonGenerationError,
  HerdrDaemonResponseError,
  monotonicNowMs,
} from "@cairn/herdr-client";
export {
  HERDR_DAEMON_PROTOCOL_VERSION,
} from "@cairn/herdr-client";
export type {
  DaemonRequestOptions,
  DaemonSocket,
  DaemonSocketFactory,
  HerdrDaemonClientErrorKind,
  HerdrDaemonClientOptions,
  HerdrDaemonProtocolSelection,
  MonotonicClock,
} from "@cairn/herdr-client";

export class HerdrPaneObserver implements PaneObserver {
  private readonly client: HerdrDaemonClient;

  public constructor(client: HerdrDaemonClient) {
    this.client = client;
  }

  public async readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    const result = await this.client.request(
      nodeId,
      "pane.read",
      { pane_id: paneId, source: "recent", lines, format: "text" },
      "pane_read",
    );
    const read = result.read;
    if (!isRecord(read) || typeof read.text !== "string") {
      throw new HerdrDaemonClientError(
        "malformed-response",
        "Herdr pane.read returned no read.text string",
      );
    }
    return read.text;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
