import { laneModelSettingsAnswerSchema, type LaneModelSettingsAnswer, type ServerMessage } from "@cairn/contract";
import { type RetryClock } from "@cairn/contract/connect-retry";
import { readModelSettings } from "@cairn/connector";

const unreadable = (error: string): LaneModelSettingsAnswer => ({ status: "unreadable", error });

export function modelSettingsAnswer(reply: ServerMessage, writing = false): LaneModelSettingsAnswer {
  if (reply.type === "error" && reply.code === "internal" && writing) return unreadable("Model settings save unconfirmed");
  if (reply.type !== "lane-model-settings.result") return unreadable("Host refused model settings request");
  try {
    return laneModelSettingsAnswerSchema.parse(JSON.parse(reply.answer));
  } catch (error) {
    console.error("[cairn-mcp] model settings reply:", error instanceof Error ? error.name : typeof error);
    return unreadable(error instanceof SyntaxError ? "Invalid model settings JSON" : "Invalid model settings answer");
  }
}

export function readLaneModelSettings(environment: NodeJS.ProcessEnv, report?: (line: string) => void, clock?: RetryClock): Promise<LaneModelSettingsAnswer> {
  return readModelSettings("lane", environment, report, clock);
}
