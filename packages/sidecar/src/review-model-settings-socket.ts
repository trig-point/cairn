import { MAX_SETTINGS_BYTES } from "./lane-model-settings.ts";
import { DIRECTOR_REFUSALS, type checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { reviewRefusal, type createReviewModelSettings } from "./review-model-settings.ts";

export function reviewModelSettingsDisposition(
  store: ReturnType<typeof createReviewModelSettings> | undefined, director: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>,
): RouterDispositionTable["review-model-settings.request"] {
  return { kind: "handler", async handle({ requestId, operation }, context) {
    const reply = (answer: object) => context.send({ type: "review-model-settings.result", requestId, answer: JSON.stringify(answer) });
    const denied = () => reply(reviewRefusal("denied", "A current lane sign-in is required"));
    if (!isCurrentLane(context)) return denied();
    if (store === undefined) return reply(operation.op === "write" ? reviewRefusal("denied", "Review model settings unavailable")
      : { status: "unreadable", error: "Review model settings unavailable" });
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
