export interface CriticProviderUrls {
  readonly openRouter?: URL;
  readonly meta?: URL;
  readonly google?: URL;
  readonly deepSeek?: URL;
  readonly gateway?: URL;
}

export interface CriticProviderRoute {
  readonly includeOpenRouterUsage: boolean;
  readonly withholdFinalRoundTools: boolean;
  readonly verifiedStop: boolean;
  readonly separateThinkingTokens: boolean;
  readonly effectiveEffort: string;
}

const deepSeekEffortAliases = new Map([
  ["low", "high"],
  ["medium", "high"],
  ["xhigh", "max"],
]);

export function resolveProviderRoute(
  baseUrl: string,
  requestedEffort: string,
  configured: CriticProviderUrls,
): CriticProviderRoute {
  const endpoint = URL.parse(baseUrl);
  return {
    includeOpenRouterUsage: endpoint !== null && endpoint.hostname === configured.openRouter?.hostname,
    withholdFinalRoundTools: endpoint !== null && endpoint.hostname === configured.meta?.hostname,
    verifiedStop: endpoint !== null &&
      [configured.openRouter, configured.meta, configured.google, configured.gateway].some(
        (providerUrl) => providerUrl?.origin === endpoint.origin,
      ),
    separateThinkingTokens: endpoint !== null && endpoint.hostname === configured.google?.hostname &&
      endpoint.pathname.replace(/\/$/u, "") === "/v1beta/openai",
    effectiveEffort: endpoint !== null && endpoint.host === configured.deepSeek?.host
      ? deepSeekEffortAliases.get(requestedEffort) ?? requestedEffort
      : requestedEffort,
  };
}
