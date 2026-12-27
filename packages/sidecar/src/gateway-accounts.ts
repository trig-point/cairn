import { PAID_KEY_PREFIX, type ProviderAccountsResult } from "@cairn/contract";
import type { GatewayPause } from "./gateway-pause.ts";
import { GATEWAY_ROUTE_LABEL, GATEWAYS_MOVING, type LaunchRoutes, type UsageProvider } from "@cairn/contract/fleet";

const names: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex" };

function noAccountMessage(provider: UsageProvider): string {
  return `No ${names[provider]} account on the gateway. Add one in Settings.`;
}

export function isNoAccountRefusal(message: string): boolean {
  return message === noAccountMessage("claude") || message === noAccountMessage("codex");
}

/** Why a start of this kind on this machine is refused; only a start that takes the gateway route can be. */
export function createGatewayAccountRefusal({ launchRoutesFor, hasNoAccount }: Readonly<{
  launchRoutesFor: (nodeId: string) => LaunchRoutes | undefined;
  hasNoAccount: (provider: UsageProvider) => boolean;
}>): (nodeId: string, kind: string) => string | undefined {
  return (nodeId, kind) => {
    if (kind !== "claude" && kind !== "codex") return undefined;
    const route = launchRoutesFor(nodeId)?.[kind];
    if (route?.route !== "configured" || route.label !== GATEWAY_ROUTE_LABEL) return undefined;
    return hasNoAccount(kind) ? noAccountMessage(kind) : undefined;
  };
}

/**
 * Asked before a start makes or stops anything: refuses one through the gateways while they move, and holds each one
 * it lets through for the whole time a start may take. A paid key runs through a gateway whatever the route says.
 */
export function createGatewayStartRefusal({ launchRoutesFor, moving, pause, startMilliseconds }: Readonly<{
  launchRoutesFor: (nodeId: string) => LaunchRoutes | undefined;
  moving: () => boolean;
  pause: Pick<GatewayPause, "holdStart">;
  startMilliseconds: number;
}>): (nodeId: string, kind: string, paid: boolean) => string | undefined {
  return (nodeId, kind, paid) => {
    const route = kind === "claude" || kind === "codex" || kind === "gemini" ? launchRoutesFor(nodeId)?.[kind] : undefined;
    // Only "none" proves a start goes past the gateways; no report and another label are held too. Muse has none.
    if (!paid && (kind === "muse" || route?.route === "none")) return undefined;
    if (moving()) return GATEWAYS_MOVING;
    pause.holdStart(startMilliseconds);
    return undefined;
  };
}

/** The one paid refusal that is about the machine asked, not about the key. */
export const NO_PAID_GATEWAY = "This machine has no gateway for a paid key.";

/** Why a Claude start or restart on this paid key is refused: it needs that exact row, whatever subscriptions there are. */
export function createPaidKeyRefusal({ launchRoutesFor, listAccounts }: Readonly<{
  launchRoutesFor: (nodeId: string) => LaunchRoutes | undefined;
  /** The gateway's Claude accounts; undefined when they could not be asked. */
  listAccounts: () => Promise<ProviderAccountsResult | undefined>;
}>): (nodeId: string, name: string) => Promise<string | undefined> {
  return async (nodeId, name) => {
    const route = launchRoutesFor(nodeId)?.claude;
    if (route?.route === "unusable") return `The claude launch route on machine ${nodeId} is unusable: ${route.reason}`;
    if (route?.route !== "configured" || route.label !== GATEWAY_ROUTE_LABEL) return NO_PAID_GATEWAY;
    const listed = await listAccounts();
    if (listed?.status !== "available") return "Paid keys could not be read. Try again.";
    return listed.accounts.some((account) => account.paidKey !== undefined && account.displayLabel === `${PAID_KEY_PREFIX}${name}`)
      ? undefined : `Paid key ${name} is not in Settings.`;
  };
}
