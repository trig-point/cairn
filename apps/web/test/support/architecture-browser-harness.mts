import { createElement, useCallback } from "react";
import { createRoot } from "react-dom/client";
import {
  createBrowserHistory, createRootRoute, createRoute, createRouter, RouterProvider, useNavigate,
} from "@tanstack/react-router";

import "../../src/styles.css";
import { ArchitectureMap } from "../../src/features/architecture/ArchitectureMap.tsx";
import { cairnArchitecture } from "../../src/features/architecture/cairnArchitecture.ts";
import { validateArchitectureSearch, type ArchitectureSearch } from "../../src/features/architecture/levels.ts";

// Served by the shared Vite server and imported in the page: the real map and search rules under a browser-history router.
const rootRoute = createRootRoute();
const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/architecture", validateSearch: validateArchitectureSearch, component: Page });

function Page(): React.JSX.Element {
  const search = pageRoute.useSearch();
  const navigate = useNavigate();
  const onNavigate = useCallback((next: ArchitectureSearch) => { void navigate({ to: "/architecture", search: next }); }, [navigate]);
  return createElement(ArchitectureMap, { model: cairnArchitecture, search, onNavigate });
}

export function mountArchitecture(container: HTMLElement): void {
  const router = createRouter({ routeTree: rootRoute.addChildren([pageRoute]), history: createBrowserHistory() });
  createRoot(container).render(createElement(RouterProvider, { router } as never));
}
