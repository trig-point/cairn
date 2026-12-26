import type { ServerMessage } from "@cairn/contract";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { realInputTimer } from "./input/index.ts";
import type { RouterHandlerContext } from "./router/router.ts";

/** One list that is pushed at every change to each page that asked for it, while its operator is live. */
export function createOperatorList(options: Readonly<{
  live: (context: RouterHandlerContext) => boolean;
  message: (requestId: string) => ServerMessage;
  onChange: (push: () => void) => () => void;
  signedOut: (requestId: string) => ServerMessage;
  timer?: FenceReadinessTimer | undefined;
}>) {
  const { live } = options;
  const lists = new Map<RouterHandlerContext, () => void>();

  /** The list is only pushed on a change, so a sign-in that ends needs its own word to the page. */
  const atSignInEnd = (context: RouterHandlerContext, tell: () => void): (() => void) => {
    const expiresAt = context.operatorAccess?.expiresAt;
    if (expiresAt === undefined) return () => undefined;
    // A wait longer than the longest timer fires early, while the sign-in is still good.
    const arm = (): (() => void) => (options.timer ?? realInputTimer)(() => {
      if (live(context)) disarm = arm();
      else tell();
    }, Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1));
    let disarm = arm();
    return () => disarm();
  };

  return {
    subscribe(requestId: string, context: RouterHandlerContext): void {
      lists.get(context)?.();
      let stop: () => void = () => undefined;
      const push = (): void => {
        // The sign-in timer still owes this page its answer, so it is left armed.
        if (live(context)) context.send(options.message(requestId));
      };
      const unwatch = options.onChange(push);
      const disarm = atSignInEnd(context, () => {
        stop();
        context.send(options.signedOut(requestId));
      });
      stop = () => {
        unwatch();
        disarm();
      };
      lists.set(context, stop);
      push();
    },
    disconnect: (context: RouterHandlerContext): void => {
      lists.get(context)?.();
      lists.delete(context);
    },
  };
}
