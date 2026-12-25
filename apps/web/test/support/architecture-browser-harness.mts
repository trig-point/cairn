import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createBrowserHistory, createRootRoute, createRoute, createRouter, RouterProvider,
} from "@tanstack/react-router";

import "../../src/styles.css";
import { AuthProvider } from "../../src/app/auth.ts";
import { ArchitecturePage } from "../../src/app/pages/ArchitecturePage.tsx";
import { validateArchitectureSearch } from "../../src/features/architecture/levels.ts";
import { applyStoredUiZoom, followUiZoomAcrossTabs } from "../../src/features/settings/index.ts";
import type { FleetSnapshot, MachineFeed } from "../../src/shared/fleet/model.ts";
import { FleetSourceProvider } from "../../src/shared/fleet/source.ts";
import { MapView } from "../../src/features/tracked-work/map/MapView.tsx";
import type { MapInput } from "../../src/shared/keel-map/keelMap.ts";

const rootRoute = createRootRoute();
const authenticatedRoute = createRoute({ getParentRoute: () => rootRoute, id: "_authenticated" });
const pageRoute = createRoute({ getParentRoute: () => authenticatedRoute, path: "/architecture", validateSearch: validateArchitectureSearch, component: ArchitecturePage });

let fleet: FleetSnapshot;

/** The page reads the fleet again every second. */
export function setFeeds(feeds: MachineFeed[]): void {
  fleet = { agents: [], feeds, departures: [], transport: { state: "live", since: null, reason: null } };
}

export function mountArchitecture(container: HTMLElement, feeds: MachineFeed[]): void {
  applyStoredUiZoom();
  followUiZoomAcrossTabs();
  const router = createRouter({ routeTree: rootRoute.addChildren([authenticatedRoute.addChildren([pageRoute])]), history: createBrowserHistory() });
  const page = createElement(RouterProvider, { router } as never);
  setFeeds(feeds);
  const withFleet = createElement(FleetSourceProvider, { source: { snapshot: () => fleet, subscribe: () => () => undefined }, children: page });
  const signedIn = createElement(AuthProvider, { value: { token: "operator-token" }, children: withFleet });
  createRoot(container).render(createElement(QueryClientProvider, { client: new QueryClient() }, signedIn));
}

/** The Tracked Work map filling the window, inside one section so the line checks read it like an architecture section. */
export function mountMap(container: HTMLElement, input: MapInput): void {
  applyStoredUiZoom();
  const frame = createElement("section", { "data-section": "", style: { display: "flex", flexDirection: "column", height: "100vh" } },
    createElement(MapView, { input, notInKeel: 0, onOpenTask: () => undefined }));
  const root = mapRoots.get(container) ?? createRoot(container);
  mapRoots.set(container, root);
  root.render(frame);
}

/** Lets a second mount render as a refresh of the first. */
const mapRoots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>();
