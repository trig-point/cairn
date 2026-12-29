import { MAX_SETTINGS_BYTES, type createLaneModelSettings } from "./lane-model-settings.ts";
import type { checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

export function laneModelSettingsDisposition(
  store: ReturnType<typeof createLaneModelSettings> | undefined,
  director: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>,
): RouterDispositionTable["lane-model-settings.request"] {
  return { kind: "handler", async handle({ requestId, operation }, context) {
    const refused = { status: "unreadable", error: "Model settings request refused" };
    const reply = (answer: object) => context.send({ type: "lane-model-settings.result", requestId, answer: JSON.stringify(answer) });
    if (store === undefined || !isCurrentLane(context)) return reply(refused);
    if (operation.op === "read") {
      const answer = await store.read();
      return reply(isCurrentLane(context) ? answer : refused);
    }
    const author = () => {
      const identity = director(context, operation.paneId);
      return "refused" in identity ? undefined : identity.name ?? "Director";
    };
    if (author() === undefined) return reply(refused);
    if (Buffer.byteLength(operation.change) > MAX_SETTINGS_BYTES) {
      return reply({ status: "unreadable", error: "Invalid field: request" });
    }
    let change: unknown;
    try { change = JSON.parse(operation.change); }
    catch (error) {
      console.error("Model settings change could not be parsed:", error instanceof Error ? error.name : typeof error);
      return reply({ status: "unreadable", error: error instanceof SyntaxError ? "Invalid field: request" : "Could not read change" });
    }
    const result = await store.write(change, author);
    return reply("error" in result.body ? { status: "unreadable", error: result.body.error } : result.body);
  } };
}
