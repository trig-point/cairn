import { GATEWAY_ROUTE_LABEL, type LaunchRoutes, type UsageProvider } from "@cairn/contract/fleet";

const names: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex" };

function noAccountMessage(provider: UsageProvider): string {
  return `No ${names[provider]} account on the gateway yet. Add one in Settings, or try again in a minute.`;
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
