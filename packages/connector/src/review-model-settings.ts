import { randomUUID } from "node:crypto";
import { reviewModelSettingsAnswerSchema, type ClientMessage, type ReviewModelSettingsAnswer } from "@cairn/contract";
import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";
import { loadLanePlaneEndpoint, openPlaneConnectionWithRetry, sendAndWait, type PlaneRetryOptions } from "@cairn/host-service/plane-client";

export async function requestReviewModelSettings(
  environment: NodeJS.ProcessEnv, operation: Extract<ClientMessage, { type: "review-model-settings.request" }>["operation"],
  options: PlaneRetryOptions = {},
): Promise<ReviewModelSettingsAnswer> {
  const signal = AbortSignal.timeout(ASK_COMMAND_DEADLINE_MILLISECONDS);
  let sent = false;
  try {
    const endpoint = await loadLanePlaneEndpoint(environment, signal, 256 * 1024);
    const connection = await openPlaneConnectionWithRetry(endpoint, signal, options);
    try {
      sent = true;
      const reply = await sendAndWait(connection, { type: "review-model-settings.request", requestId: randomUUID(), operation }, signal);
      if (reply.type === "review-model-settings.result") {
        return reviewModelSettingsAnswerSchema.parse(JSON.parse(reply.answer));
      }
    } finally {
      connection.close("terminate");
    }
  } catch (error) {
    options.report?.(`Review model settings request ended (${error instanceof Error ? error.name : typeof error})`);
  }
  return sent && operation.op === "write"
    ? { status: "refused", code: "unconfirmed", error: "Could not confirm the review model settings change" }
    : { status: "unreadable", error: "Could not read review model settings from the host" };
}
