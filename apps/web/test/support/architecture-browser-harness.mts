import { createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  createBrowserHistory, createRootRoute, createRoute, createRouter, RouterProvider,
} from "@tanstack/react-router";

import "../../src/styles.css";
import { ArchitecturePage } from "../../src/app/pages/ArchitecturePage.tsx";
import { validateArchitectureSearch } from "../../src/features/architecture/levels.ts";
import { applyStoredUiZoom, followUiZoomAcrossTabs } from "../../src/features/settings/index.ts";

const rootRoute = createRootRoute();
const authenticatedRoute = createRoute({ getParentRoute: () => rootRoute, id: "_authenticated" });
const pageRoute = createRoute({ getParentRoute: () => authenticatedRoute, path: "/architecture", validateSearch: validateArchitectureSearch, component: ArchitecturePage });

export function mountArchitecture(container: HTMLElement): void {
  applyStoredUiZoom();
  followUiZoomAcrossTabs();
  const router = createRouter({ routeTree: rootRoute.addChildren([authenticatedRoute.addChildren([pageRoute])]), history: createBrowserHistory() });
  createRoot(container).render(createElement(RouterProvider, { router } as never));
}
