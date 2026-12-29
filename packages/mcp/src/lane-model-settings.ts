import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LANE_MODEL_SETTINGS_CACHE_PREFIX, laneModelSettingsAnswerSchema, type LaneModelSettingsAnswer, type ServerMessage } from "@cairn/contract";
import { resolveFleetStatePath } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { ASK_COMMAND_DEADLINE_MILLISECONDS, connectCauseRetryable, type RetryClock } from "@cairn/contract/connect-retry";
import { loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PlaneConnectionError, sendAndWait, type PlaneEndpoint, type PlaneRetryOptions } from "@cairn/host-service/plane-client";

const MAX_ANSWER_BYTES = 64 * 1024;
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

async function readHost(endpoint: PlaneEndpoint, signal: AbortSignal, options: PlaneRetryOptions) {
  const connection = await openPlaneConnectionWithRetry(endpoint, signal, options);
  try {
    return modelSettingsAnswer(await sendAndWait(connection, {
      type: "lane-model-settings.request", requestId: randomUUID(), operation: { op: "read" },
    }, signal));
  } finally {
    connection.close("terminate");
  }
}

function hostDidNotAnswer(error: unknown, signal: AbortSignal): boolean {
  if (error instanceof PlaneConnectionError) {
    const cause = error.connectCause;
    return cause === undefined || connectCauseRetryable(cause)
      || ("close" in cause && cause.close === 1000)
      || ("errno" in cause && ["ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN", "ETIMEDOUT"].includes(cause.errno))
      || ("status" in cause && [521, 522, 523, 524, 530].includes(cause.status));
  }
  return signal.aborted && error instanceof Error && signal.reason instanceof Error && error.message === signal.reason.message;
}

async function cacheAnswer(file: () => string, answer: LaneModelSettingsAnswer, reportCacheFailure: (line: string) => void) {
  if (answer.status !== "fresh" && answer.status !== "not-set") return;
  const copy = answer.status === "fresh" ? {
    status: answer.status, document: answer.document, revision: answer.revision,
    savedAt: answer.savedAt, savedBy: answer.savedBy, readAt: answer.readAt,
  } : answer;
  try {
    await writeConfigFileAtomically(file(), JSON.stringify({ status: "saved-copy", copy }), { replaceExisting: true });
  } catch (error) {
    reportCacheFailure(`Could not cache model settings (${error instanceof Error ? error.name : typeof error})`);
  }
}

export async function readLaneModelSettings(
  environment: NodeJS.ProcessEnv, report?: (line: string) => void, clock?: RetryClock,
): Promise<LaneModelSettingsAnswer> {
  const signal = AbortSignal.timeout(ASK_COMMAND_DEADLINE_MILLISECONDS);
  const reportCacheFailure = report ?? console.error;
  try {
    const endpoint = await loadLanePlaneEndpoint(environment, signal, MAX_ANSWER_BYTES);
    const fleet = createHash("sha256").update(JSON.stringify([endpoint.url, endpoint.nodeId])).digest("hex");
    const file = () => join(dirname(resolveFleetStatePath(undefined, { ...environment, HOME: environment.HOME || homedir() })),
      `${LANE_MODEL_SETTINGS_CACHE_PREFIX}${fleet}.json`);
    try {
      const answer = await readHost(endpoint, signal, {
        ...(report === undefined ? {} : { report }), ...(clock === undefined ? {} : { clock }),
      });
      await cacheAnswer(file, answer, reportCacheFailure);
      return answer;
    } catch (error) {
      reportCacheFailure(`Model settings host read ended (${error instanceof Error ? error.name : typeof error})`);
      if (!hostDidNotAnswer(error, signal)) return unreadable("Could not get model settings from host");
      const cached = laneModelSettingsAnswerSchema.safeParse(JSON.parse(await readFile(file(), "utf8")));
      if (cached.success && cached.data.status === "saved-copy") return cached.data;
      return unreadable("Host did not answer and the saved copy is invalid");
    }
  } catch (error) {
    reportCacheFailure(`Model settings could not be read (${error instanceof Error ? error.name : typeof error})`);
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return unreadable("Model settings are unavailable");
    return unreadable("Could not read model settings");
  }
}
