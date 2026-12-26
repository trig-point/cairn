import { PAID_KEY_PREFIX, type ProviderAccountsResult } from "@cairn/contract";
import { GATEWAY_ROUTE_LABEL, type LaunchRoutes, type UsageProvider } from "@cairn/contract/fleet";

const names: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex" };

function noAccountMessage(provider: UsageProvider): string {
  return `No ${names[provider]} account on the gateway. Add one in Settings.`;
}

export function isNoAccountRefusal(message: string): boolean {
  return message === noAccountMessage("claude") || message === noAccountMessage("codex");
}

/** The refusals about the key itself, which the gateway machine gives alike for every candidate. */
export function isPaidKeyRefusal(message: string): boolean {
  return message.startsWith("Paid key");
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

/** Why a Claude start or restart on this paid key is refused: it needs that exact row, whatever subscriptions there are. */
export function createPaidKeyRefusal({ launchRoutesFor, listAccounts }: Readonly<{
  launchRoutesFor: (nodeId: string) => LaunchRoutes | undefined;
  /** The gateway's Claude accounts; undefined when they could not be asked. */
  listAccounts: () => Promise<ProviderAccountsResult | undefined>;
}>): (nodeId: string, name: string) => Promise<string | undefined> {
  return async (nodeId, name) => {
    const route = launchRoutesFor(nodeId)?.claude;
    if (route?.route === "unusable") return `The claude launch route on machine ${nodeId} is unusable: ${route.reason}`;
    if (route?.route !== "configured" || route.label !== GATEWAY_ROUTE_LABEL) return "This machine has no gateway for a paid key.";
    const listed = await listAccounts();
    if (listed?.status !== "available") return "Paid keys could not be read. Try again.";
    return listed.accounts.some((account) => account.paidKey !== undefined && account.displayLabel === `${PAID_KEY_PREFIX}${name}`)
      ? undefined : `Paid key ${name} is not in Settings.`;
  };
}
