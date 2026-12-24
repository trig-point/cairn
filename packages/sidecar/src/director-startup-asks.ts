import type { checkNamedDirector } from "./named-director.ts";
import type { StartupAskWords } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type Options = Readonly<{
  checkDirector: (context: RouterHandlerContext, paneId: string) => ReturnType<typeof checkNamedDirector>;
  readAsks: () => StartupAskWords[] | undefined;
  onError: (error: Error) => void;
}>;

/** The named director's read of the open start-up asks. It writes nothing. */
export function directorStartupAsksDisposition({ checkDirector, readAsks, onError }: Options): RouterDispositionTable["director.startup-asks.request"] {
  return { kind: "handler", handle({ requestId, paneId }, context) {
    const answer = () => {
      try {
        const director = checkDirector(context, paneId);
        if ("refused" in director) return { kind: "error" as const, code: director.refused };
        const asks = readAsks();
        return asks === undefined ? { kind: "error" as const, code: "unavailable" as const } : { kind: "open" as const, asks };
      } catch (error: unknown) {
        onError(new Error("Open start-up asks not read", { cause: error }));
        return { kind: "error" as const, code: "unavailable" as const };
      }
    };
    context.send({ type: "director.startup-asks.result", requestId, result: answer() });
  } };
}
