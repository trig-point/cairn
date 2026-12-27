// Apart from the pause itself: the router's types lead back to the dispatches that import it.
import type { GatewayPause } from "./gateway-pause.ts";
import type { RouterDispositionTable } from "./router/router.ts";

export function gatewayPauseDisposition({ pause, onError }: Readonly<{ pause: GatewayPause; onError: (error: Error) => void }>): RouterDispositionTable["gateway.pause.request"] {
  return { kind: "handler", async handle({ requestId }, context) {
    try { context.send({ type: "gateway.pause.result", requestId, ...await pause.state() }); }
    catch (error: unknown) {
      onError(new Error("Gateway pause could not be read", { cause: error }));
      context.send({ type: "gateway.pause.result", requestId, state: "waiting", waitingOn: ["unread"] });
    }
  } };
}
