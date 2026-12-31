import type { IncomingMessage, ServerResponse } from "node:http";
import { REVIEW_MODEL_SETTINGS_PATH } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { MAX_SETTINGS_BYTES } from "./lane-model-settings.ts";
import { DIRECTOR_REFUSALS, type checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { reviewRefusal, type createReviewModelSettings } from "./review-model-settings.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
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

export function reviewModelSettingsDisposition(
  store: Store | undefined, director: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>,
): RouterDispositionTable["review-model-settings.request"] {
  return { kind: "handler", async handle({ requestId, operation }, context) {
    const reply = (answer: object) => context.send({ type: "review-model-settings.result", requestId, answer: JSON.stringify(answer) });
    const denied = () => reply(reviewRefusal("denied", "A current lane sign-in is required"));
    if (!isCurrentLane(context)) return denied();
    if (store === undefined) return reply({ status: "unreadable", error: "Review model settings unavailable" });
    if (operation.op === "read") {
      const answer = await store.read();
      return isCurrentLane(context) ? reply(answer) : denied();
    }
    const identity = director(context, operation.paneId);
    if ("refused" in identity) return reply(reviewRefusal("denied", DIRECTOR_REFUSALS[identity.refused]));
    if (Buffer.byteLength(operation.change) > MAX_SETTINGS_BYTES) return reply(reviewRefusal("validation", "Review model settings request is too large"));
    let change: unknown;
    try { change = JSON.parse(operation.change); }
    catch (error) {
      store.onError(error instanceof Error ? error.name : "Invalid review settings request");
      return reply(reviewRefusal("validation", "Invalid review model settings JSON"));
    }
    const result = await store.write(change, () => {
      const live = director(context, operation.paneId);
      return "refused" in live ? undefined : live.name ?? "Director";
    });
    return reply(result.body);
  } };
}
