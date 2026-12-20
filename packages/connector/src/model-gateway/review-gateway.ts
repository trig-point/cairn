import type { CairnConfig } from "@cairn/contract/config";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { GatewayClientPorts } from "./client-ports.ts";
import { GatewayStreamPool } from "./gateway-pool.ts";

type ReviewConfig = NonNullable<NonNullable<CairnConfig["connector"]>["yoAdapter"]>;

export function createReviewGateway(
  config: ReviewConfig,
  secret: string,
  onDiagnostic: (message: string) => void,
  clock: RelayClock = systemClock,
) {
  const options = { relayUrl: config.relayUrl, secret, clock, ports: {}, onDiagnostic };
  if (config.role === "provider") {
    const pool = new GatewayStreamPool({
      ...options, reviewAdapterPort: config.adapterPort,
      onRefusal: () => onDiagnostic("Yo adapter pool refused"),
    });
    return { start: (signal: AbortSignal) => new Promise<void>((resolve) => { signal.throwIfAborted(); pool.start(); resolve(); }), stop: () => pool.stop() };
  }
  const client = new GatewayClientPorts({ ...options, reviewListenPort: config.listenPort });
  let starting: Promise<void> | undefined;
  return {
    start: (signal: AbortSignal) => (starting = client.start(signal).then(() => undefined).catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") {
        throw new Error("Yo adapter port is in use");
      }
      throw new Error("Yo adapter could not listen");
    })),
    stop: async () => {
      await starting?.catch(() => undefined);
      await client.stop();
    },
  };
}
