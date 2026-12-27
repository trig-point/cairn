import type { Plugin } from "vite";

interface BrowserHarnessDefinition {
  readonly pluginName: string;
  readonly publicId: string;
  readonly virtualId: string;
  readonly source: string;
}

const browserHarnessDefinitions: BrowserHarnessDefinition[] = [
  {
    pluginName: "agent-page-lease-browser-harness",
    publicId: "/agent-page-lease-browser-harness.js",
    virtualId: "\0agent-page-lease-browser-harness",
    source: [
      'export { act } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { createPageStory, storySendTransport } from "/src/app/pages/storySupport.tsx";',
      'export { LeaseStateStore } from "/src/features/lease/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "session-replacement-browser-harness",
    publicId: "/session-replacement-browser-harness.js",
    virtualId: "\0session-replacement-browser-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { createMemoryHistory } from "@tanstack/react-router";',
      'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'export { SentImagesProvider } from "@cairn/chat-view/sentImages";',
      'export { createPageStory } from "/src/app/pages/storySupport.tsx";',
      'export { LeaseStateStore } from "/src/features/lease/index.ts";',
      'export { LeaseKeepaliveController } from "/src/features/lease/keepalive.ts";',
      'export { createLiveFleetSocketBridge } from "/src/features/transport/index.ts";',
      'export { LiveFleetSource } from "/src/shared/fleet/liveSource.ts";',
      'export { ChatTranscriptProvider, ChatTranscriptStore } from "/src/features/chat/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "remembered-scroll-browser-harness",
    publicId: "/remembered-scroll-browser-harness.js",
    virtualId: "\0remembered-scroll-browser-harness",
    source: [
      'export { act, createElement, useRef } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { useRememberedScroll } from "/src/app/layout/useRememberedScroll.ts";',
    ].join("\n"),
  },
  {
    pluginName: "terminal-redraw-browser-harness",
    publicId: "/terminal-redraw-browser-harness.js",
    virtualId: "\0terminal-redraw-browser-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { createMemoryHistory } from "@tanstack/react-router";',
      'export { createPageStory } from "/src/app/pages/storySupport.tsx";',
      'export { LeaseStateStore } from "/src/features/lease/index.ts";',
      'export { SendStateStore } from "/src/features/send/index.ts";',
      'export { KeyboardStateStore } from "/src/features/keyboard/index.ts";',
      'export { createLiveFleetSocketBridge } from "/src/features/transport/index.ts";',
      'export { LiveFleetSource } from "/src/shared/fleet/liveSource.ts";',
      'export { ChatTranscriptProvider, ChatTranscriptStore } from "/src/features/chat/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "ready-sessionless-browser-harness",
    publicId: "/ready-sessionless-browser-harness.js",
    virtualId: "\0ready-sessionless-browser-harness",
    source: [
      'export { act } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { createPageStory } from "/src/app/pages/storySupport.tsx";',
      'export { LeaseStateStore } from "/src/features/lease/index.ts";',
      'export { SendStateStore } from "/src/features/send/index.ts";',
      'export { KeyboardStateStore } from "/src/features/keyboard/state.ts";',
    ].join("\n"),
  },
  {
    pluginName: "agent-screen-shell-browser-harness",
    publicId: "/agent-screen-shell-browser-harness.js",
    virtualId: "\0agent-screen-shell-browser-harness",
    source: [
      'export { act } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export {',
      '  createPageStory,',
      '  spawnedAgentWithoutSession,',
      '  spawnedAgentWithoutSessionSnapshot,',
      '} from "/src/app/pages/storySupport.tsx";',
    ].join("\n"),
  },
  {
    pluginName: "sign-out-shell-browser-harness",
    publicId: "/sign-out-shell-browser-harness.js",
    virtualId: "\0sign-out-shell-browser-harness",
    source: [
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'import { createElement } from "react";',
      'import { AuthProvider, clearStoredAuthToken } from "/src/app/auth.ts";',
      'import { webConfig } from "/src/app/config.ts";',
      'import { Shell } from "/src/app/layout/Shell.tsx";',
      'export const authTokenStorageKey = webConfig.authTokenStorageKey;',
      'export function createShellStory(mode) {',
      '  const auth = mode === "access"',
      '    ? { accessSession: true, forgetToken: () => undefined }',
      '    : mode === "passphrase"',
      '      ? { token: "stored-passphrase", forgetToken: () => clearStoredAuthToken() }',
      '      : {};',
      '  return createElement(AuthProvider, { value: auth },',
      '    createElement(Shell, { center: createElement("div") }),',
      '  );',
      '}',
    ].join("\n"),
  },
  {
    pluginName: "kill-confirmation-hook-harness",
    publicId: "/kill-confirmation-hook-harness.js",
    virtualId: "\0kill-confirmation-hook-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'export { LeaseProvider, LeaseStateStore, occurrenceLeaseKey, useLeaseStates } from "/src/features/lease/index.ts";',
      'export { KillProvider, KillStateStore } from "/src/features/kill/index.ts";',
      'export { ForgetProvider, ForgetStateStore } from "/src/features/forget/index.ts";',
      'export { SendStateStore } from "/src/features/send/index.ts";',
      'export { KeyboardStateStore } from "/src/features/keyboard/index.ts";',
      'export { useStuckAgentActions } from "/src/app/pages/useStuckAgentActions.ts";',
      'export { createPageStory, spawnedAgentWithoutSession, spawnedAgentWithoutSessionSnapshot } from "/src/app/pages/storySupport.tsx";',
    ].join("\n"),
  },
  {
    pluginName: "lease-shell-browser-harness",
    publicId: "/lease-shell-browser-harness.js",
    virtualId: "\0lease-shell-browser-harness",
    source: [
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { App } from "/src/app/App.tsx";',
      'export { router } from "/src/app/router.tsx";',
      'export { LeaseKeepaliveRuntimeProvider, LeaseProvider, LeaseStateStore } from "/src/features/lease/index.ts";',
      'export { RestartProvider, RestartStateStore } from "/src/features/restart/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "needs-you-strip-harness",
    publicId: "/needs-you-strip-harness.js",
    virtualId: "\0needs-you-strip-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { NeedsYouStrip } from "/src/shared/components/NeedsYouStrip.tsx";',
      'export { Shell } from "/src/app/layout/Shell.tsx";',
    ].join("\n"),
  },
  {
    pluginName: "source-indicators-harness",
    publicId: "/source-indicators-harness.js",
    virtualId: "\0source-indicators-harness",
    source: [
      'import "/src/styles.css";',
      'export { createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { SourceIndicators } from "/src/features/tracked-work/SourceIndicators.tsx";',
      'export { TrackedWorkPageView } from "/src/app/pages/TrackedWorkPage.tsx";',
      'export { MapView } from "/src/features/tracked-work/map/MapView.tsx";',
      'export { CompletedIssues } from "/src/features/tracked-work/IssuesBottom.tsx";',
      'export { IssuesView } from "/src/features/tracked-work/issues/IssuesView.tsx";',
      'export { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";',
    ].join("\n"),
  },
  {
    pluginName: "watcher-fit-browser-harness",
    publicId: "/watcher-fit-browser-harness.js",
    virtualId: "\0watcher-fit-browser-harness",
    source: [
      'import "/src/styles.css";',
      'import "@xterm/xterm/css/xterm.css";',
      'export { Terminal } from "@xterm/xterm";',
      'export { FitAddon } from "@xterm/addon-fit";',
      'export { createBrowserFitProbe, measuredScreenCellWidth, paneContentColumns } from "/src/features/terminal/browserFitProbe.ts";',
      'export { watcherFontSize } from "/src/features/terminal/watcher-text-fit.ts";',
    ].join("\n"),
  },
  {
    pluginName: "terminal-scroll-gesture-browser-harness",
    publicId: "/terminal-scroll-gesture-browser-harness.js",
    virtualId: "\0terminal-scroll-gesture-browser-harness",
    source: [
      'import "/src/styles.css";',
      'export { createRoot } from "react-dom/client";',
      'export { createPageStory, answeringRecentTransport, fakePaneRecentAnswer } from "/src/app/pages/storySupport.tsx";',
      'export { PaneRecentStore, unconnectedRecentReader } from "/src/features/recent-history/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "terminal-scrollback-browser-harness",
    publicId: "/terminal-scrollback-browser-harness.js",
    virtualId: "\0terminal-scrollback-browser-harness",
    source: [
      'import "@xterm/xterm/css/xterm.css";',
      'export { Terminal } from "@xterm/xterm";',
      'export { SerializeAddon } from "@xterm/addon-serialize";',
      'export { createPaneScrollback } from "/src/features/terminal/scrollback.ts";',
    ].join("\n"),
  },
  {
    pluginName: "terminal-resize-hook-harness",
    publicId: "/terminal-resize-hook-harness.js",
    virtualId: "\0terminal-resize-hook-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement, useCallback, useLayoutEffect } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { useTerminalPane } from "/src/features/terminal/index.ts";',
      'export { SendProvider, SendStateStore } from "/src/features/send/index.ts";',
      'export { KeyboardStateStore } from "/src/features/keyboard/index.ts";',
    ].join("\n"),
  },
  {
    pluginName: "rename-field-browser-harness",
    publicId: "/rename-field-browser-harness.js",
    virtualId: "\0rename-field-browser-harness",
    source: [
      'import "/src/styles.css";',
      'export { act } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { RailRowAndHeading, RestartBypassNotAllowed, RestartRowDepartsBeforeTheAnswer, RestartSwitch, RestartSwitchBack, RestartSwitchBackLiveOnly } from "/src/app/pages/RailRowShell.stories.tsx";',
    ].join("\n"),
  },
  {
    pluginName: "linked-document-browser-harness",
    publicId: "/linked-document-browser-harness.js",
    virtualId: "\0linked-document-browser-harness",
    source: [
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { CorpusProvider, CorpusStateStore } from "/src/features/corpus/state.ts";',
      'export { CorpusInboxProvider, CorpusInboxStore } from "/src/features/corpus/inbox-state.ts";',
      'export { useLinkedDocument } from "/src/features/corpus/linked-document.ts";',
      'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'export { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";',
      'export { CorpusPage } from "/src/features/corpus/CorpusPage.tsx";',
      'export { CorpusSessionProvider } from "/src/features/corpus/adapters/corpus-session.tsx";',
      'export { LiveFleetSource } from "/src/shared/fleet/liveSource.ts";',
      'export { FleetSourceProvider } from "/src/shared/fleet/source.ts";',
    ].join("\n"),
  },
  {
    pluginName: "corpus-reader-browser-harness",
    publicId: "/corpus-reader-browser-harness.js",
    virtualId: "\0corpus-reader-browser-harness",
    source: [
      'import "/src/styles.css";',
      'import { createElement } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { CorpusProvider, CorpusStateStore } from "/src/features/corpus/state.ts";',
      'import { CorpusStoreProvider } from "/src/features/corpus/adapters/store.ts";',
      'import { createNavStore, NavStoreProvider } from "/src/features/corpus/adapters/nav-context.tsx";',
      'import { ShellProvider } from "/src/features/corpus/adapters/shell-context.tsx";',
      'import { CorpusDesktop } from "/src/features/corpus/ui/index.ts";',
      'import { AidbView } from "/src/features/corpus/aidb-view.tsx";',
      'export function mountCorpusReader(container, path, content) {',
      '  const store = new CorpusStateStore();',
      '  const source = { source: "host-folder", readAt: "2026-09-16T18:00:00.000Z" };',
      '  store.beginListing("listing", "node-a");',
      '  const listed = { relativePath: path, title: "Sample", kind: "guide", modifiedAt: source.readAt };',
      '  store.receiveListing({ type: "corpus.listing", requestId: "listing", documents: [listed], truncated: false, ...source });',
      '  const readDocument = (nodeId, relativePath) => {',
      '    store.beginDocument("read", nodeId, relativePath);',
      '    store.receive({ type: "corpus.document", requestId: "read", relativePath, content, ...source });',
      '    return "read";',
      '  };',
      '  const value = { store, hostNodeId: "node-a", ready: true, requestStatus: () => null, requestListing: () => null, readDocument };',
      '  const view = createElement(ShellProvider, { initialPath: path }, createElement(AidbView));',
      '  const nav = createElement(NavStoreProvider, { store: createNavStore() }, view);',
      '  const adapter = createElement(CorpusStoreProvider, null, nav);',
      '  const page = createElement(CorpusDesktop, { className: "flex h-screen flex-col" }, adapter);',
      '  createRoot(container).render(createElement(CorpusProvider, { value }, page));',
      '}',
    ].join("\n"),
  },
  {
    pluginName: "spawn-name-browser-harness",
    publicId: "/spawn-name-browser-harness.js",
    virtualId: "\0spawn-name-browser-harness",
    source: [
      'import "/src/styles.css";',
      'export { act, createElement } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { SpawnForm } from "/src/features/spawn/components/SpawnForm.tsx";',
      'export { Filled } from "/src/features/spawn/components/SpawnForm.stories.tsx";',
      'export { DirectoryProvider, DirectoryListingStore } from "/src/features/spawn/directory.ts";',
      'export { PastConversationsStore } from "/src/features/spawn/pastConversations.ts";',
      'export { usePaidKeys } from "/src/app/pages/SpawnPage.tsx";',
      'export { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'export { useEffect } from "react";',
    ].join("\n"),
  },
  {
    pluginName: "rail-groups-browser-harness",
    publicId: "/rail-groups-browser-harness.js",
    virtualId: "\0rail-groups-browser-harness",
    source: [
      'import "/src/styles.css";',
      'import { createElement } from "react";',
      'import { Shell } from "/src/app/layout/Shell.tsx";',
      'import { FleetRail } from "/src/features/fleet/components/FleetRail.tsx";',
      'import { newGroupMenuItem } from "/src/features/fleet/newGroupMenuItem.ts";',
      'import { RailGroupsContext, useRailGroups } from "/src/features/fleet/state/useRailGroups.ts";',
      'export { act } from "react";',
      'export { createRoot } from "react-dom/client";',
      'export { RailGroupsStore } from "/src/features/fleet/state/railGroupsStore.ts";',
      'export { RailGroupsContext };',
      'export function RailWithGroups(props) {',
      '  const railGroups = useRailGroups();',
      '  return createElement(Shell, {',
      '    menuItems: [newGroupMenuItem(railGroups.snapshot, "rail")],',
      '    rail: createElement(FleetRail, { ...props, railGroups }),',
      '    center: createElement("div"),',
      '  });',
      '}',
      // The shell sets the rail's width itself, so a case about one width draws the rail alone.
      'export { createElement, FleetRail };',
    ].join("\n"),
  },
  {
    pluginName: "linear-access-browser-harness",
    publicId: "/linear-access-browser-harness.js",
    virtualId: "\0linear-access-browser-harness",
    source: [
      'import "/src/styles.css";',
      'import { createElement } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'import { LinearAccessSection } from "/src/features/settings/linear-access/LinearAccessSection.tsx";',
      'export function mountLinearAccess(container) {',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(LinearAccessSection)));',
      '}',
    ].join("\n"),
  },
  {
    pluginName: "codex-accounts-browser-harness",
    publicId: "/codex-accounts-browser-harness.js",
    virtualId: "\0codex-accounts-browser-harness",
    source: [
      'import "/src/styles.css";',
      'import { createElement } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import { QueryClient, QueryClientProvider } from "@tanstack/react-query";',
      'import { ClaudeAccounts } from "/src/features/settings/providers/ClaudeAccounts.tsx";',
      'import { CodexAccounts } from "/src/features/settings/providers/CodexAccounts.tsx";',
      'import { GatewayEndpoints } from "/src/features/settings/providers/GatewayEndpoints.tsx";',
      'import { GeminiKeys } from "/src/features/settings/providers/GeminiKeys.tsx";',
      'import { GeminiRow } from "/src/features/settings/providers/GoogleAccounts.tsx";',
      'export function mountCodexAccounts(container, snapshot) {',
      '  const list = createElement(CodexAccounts, { operator: true, snapshot, listLabel: "Codex accounts" });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, list));',
      '}',
      'export function mountClaudeAccounts(container, snapshot) {',
      '  const list = createElement(ClaudeAccounts, { operator: true, snapshot, listLabel: "Claude accounts" });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, list));',
      '}',
      'export function mountGeminiKeys(container) {',
      '  const row = createElement(GeminiKeys, { operator: true });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, row));',
      '}',
      'export function mountGeminiRow(container) {',
      '  const row = createElement(GeminiRow, { operator: true });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, row));',
      '}',
      'export function mountCodexPaidKeys(container) {',
      '  const row = createElement(GeminiKeys, { operator: true, balancer: "codex" });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, row));',
      '}',
      'export function mountGatewayEndpoints(container) {',
      '  const list = createElement(GatewayEndpoints, { operator: true });',
      '  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, list));',
      '}',
    ].join("\n"),
  },
];

export function createBrowserHarnessPlugins(): Plugin[] {
  const publicIds = new Set<string>();
  const virtualIds = new Set<string>();
  for (const definition of browserHarnessDefinitions) {
    if (publicIds.has(definition.publicId) || virtualIds.has(definition.virtualId)) {
      throw new Error(`Duplicate web test harness module id: ${definition.publicId}`);
    }
    publicIds.add(definition.publicId);
    virtualIds.add(definition.virtualId);
  }

  return browserHarnessDefinitions.map((definition) => ({
    name: definition.pluginName,
    resolveId(moduleId) {
      return moduleId === definition.publicId ? definition.virtualId : null;
    },
    load(moduleId) {
      return moduleId === definition.virtualId ? definition.source : null;
    },
  }));
}

export function describeBrowserHarnessPlugins(): readonly {
  pluginName: string;
  publicId: string;
  virtualId: string;
}[] {
  return browserHarnessDefinitions.map(({ pluginName, publicId, virtualId }) => ({
    pluginName,
    publicId,
    virtualId,
  }));
}
