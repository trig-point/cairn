import type { SupportedAgentKind } from "@cairn/contract";
import type { HerdrDaemonClient } from "@cairn/herdr-client";
import type { DaemonAgentStatus } from "./types.ts";

/**
 * The answer module's identity tracker, narrowed to the three calls the feed makes. The feed never
 * parses: it hands over pane text and takes back an id, so one tracker owns every generation.
 */
export interface QuestionObserver {
  observePane(
    nodeId: string,
    paneId: string,
    paneText: string,
    status: DaemonAgentStatus,
    agentKind?: SupportedAgentKind,
  ): string | undefined;

  loseContinuity(nodeId: string, paneId: string): void;

  observation(
    nodeId: string,
    paneId: string,
  ): Readonly<{ questionId: string | undefined; acceptsFreeText?: boolean; needsOpen?: boolean }> | undefined;
}

/**
 * Reads the pane's visible viewport. A blocked agent paints its question on the alternate screen,
 * which a scrollback read cannot see, so the source is the viewport and never recent history.
 * The signature matches the answer module's DaemonAnswerPort.readPane so one reader serves both.
 */
export interface QuestionPaneReader {
  readPane(nodeId: string, paneId: string, lines: number): Promise<string>;
}

export type QuestionStateOptions = Readonly<{
  observer: QuestionObserver;
  reader: QuestionPaneReader;
  paneReadLines: number;
}>;

const DISCOVERY_PROMPT_OFFSETS_MS: readonly number[] = [0, 250, 500, 1_000, 2_000];
const DISCOVERY_CADENCE_MS = 5_000;
const DISCOVERY_CAP_MS = 60_000;

function discoverySchedule(): readonly number[] {
  const offsets = [...DISCOVERY_PROMPT_OFFSETS_MS];
  for (
    let offsetMs = DISCOVERY_CADENCE_MS;
    offsetMs < DISCOVERY_CAP_MS;
    offsetMs += DISCOVERY_CADENCE_MS
  ) {
    offsets.push(offsetMs);
  }
  return offsets;
}

/**
 * Read offsets from the start of a screen-reading run. The tail stops one cadence short of the
 * 60 s cap, which bounds discovery to sixteen reads.
 */
export const QUESTION_DISCOVERY_SCHEDULE_MS: readonly number[] = discoverySchedule();

/** The cadence for question and sessionless prompt changes without a status update. */
export const QUESTION_TRACKING_INTERVAL_MS = DISCOVERY_CADENCE_MS;

export class HerdrQuestionPaneReader implements QuestionPaneReader {
  private readonly client: HerdrDaemonClient;

  public constructor(client: HerdrDaemonClient) {
    this.client = client;
  }

  public async readPane(
    nodeId: string,
    paneId: string,
    lines: number,
  ): Promise<string> {
    const result = await this.client.request(
      nodeId,
      "pane.read",
      // ansi, not text: Codex's syntax highlighting is what separates a rendered code line from a
      // question, and the parser reads either form to the same interaction (CAI-1881).
      { pane_id: paneId, source: "visible", lines, format: "ansi" },
      "pane_read",
    );
    const read: unknown = result.read;
    if (typeof read !== "object" || read === null || Array.isArray(read)) {
      throw new Error("Herdr pane.read returned no read object");
    }
    const text: unknown = (read as Record<string, unknown>).text;
    if (typeof text !== "string") {
      throw new Error("Herdr pane.read returned no read.text string");
    }
    return text;
  }
}
