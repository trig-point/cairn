import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config-values";

type WebImportEnvironment = ImportMeta & {
  env?: {
    readonly VITE_CAIRN_TUNNEL_ORIGIN?: string;
  };
};

export const webConfig = {
  authTokenStorageKey: "cairn.auth.token",
  tunnelOrigin: (import.meta as WebImportEnvironment).env?.VITE_CAIRN_TUNNEL_ORIGIN,
  railWidthStorageKey: "cairn.rail.width",
  composerHeightStorageKey: "cairn.composer.height",
  agentHeaderCollapsedStorageKey: "cairn.agent.headerCollapsed",
  agentViewStorageKey: "cairn.agent.view",
  agentToolCallsStorageKey: "cairn.agent.toolCalls",
  spawnDraftStorageKey: "cairn.spawn.draft",
  corpusRoutePath: "/corpus",
  spawnRoutePath: "/agents/new",
  buildRevisionUrlPath: SOURCE_REVISION_URL_PATH,
  buildRevisionCheckIntervalMilliseconds: 30_000,
} as const;
