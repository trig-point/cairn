import type { IncomingMessage, ServerResponse } from "node:http";
import { REVIEW_MODEL_SETTINGS_PATH } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { MAX_SETTINGS_BYTES } from "./lane-model-settings.ts";
import { reviewRefusal, type createReviewModelSettings } from "./review-model-settings.ts";
import { readSettingsJson, replySettings, savesFromPage, verifySettingsOperator } from "./settings-http.ts";

type Store = ReturnType<typeof createReviewModelSettings>;

export function reviewModelSettingsRoute(store: Store | undefined, config: CairnConfig["sidecar"]) {
  if (store === undefined) return undefined;
  return (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): boolean => {
    if (request.url !== REVIEW_MODEL_SETTINGS_PATH) return false;
    const denied = () => replySettings(response, 403, reviewRefusal("denied", "Operator sign-in and an allowed page are required"));
    void (async () => {
      const live = await verifySettingsOperator(request, verifier);
      if (!live()) return denied();
      if (request.method === "GET") {
        const answer = await store.read();
        return live() ? replySettings(response, answer.status === "unreadable" ? 503 : 200, answer) : denied();
      }
      if (request.method !== "PUT" && request.method !== "DELETE") return replySettings(response, 405, reviewRefusal("validation", "Method not allowed"));
      if (!await savesFromPage(request, config.allowedOrigins, verifier)) return denied();
      const body = await readSettingsJson(request, MAX_SETTINGS_BYTES);
      const reset = typeof body === "object" && body !== null && "document" in body && body.document === null;
      if (reset !== (request.method === "DELETE")) return replySettings(response, 400, reviewRefusal("validation", "Use DELETE to reset review model settings"));
      const result = await store.write(body, () => live() ? "Operator" : undefined);
      replySettings(response, result.status, result.body);
    })().catch((error: unknown) => {
      store.onError(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, reviewRefusal("unconfirmed", "Review model settings unavailable"));
      else if (!response.destroyed) response.destroy(error instanceof Error ? error : new Error("Review model settings unavailable", { cause: error }));
    });
    return true;
  };
}
