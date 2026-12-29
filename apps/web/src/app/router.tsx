import { LocalSignInNotice } from "./LocalSignIns.js";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  useNavigate,
  useRouterState,
  type RouterHistory,
} from "@tanstack/react-router";
import { useEffect } from "react";

import { AgentPage, PreSessionAgentPage } from "./pages/AgentPage.js";
import { HomePage } from "./pages/HomePage.js";
import { LoginPage } from "./pages/LoginPage.js";
import { MovePage } from "./pages/MovePage.tsx";
import { ProfileReviewPage } from "./pages/ProfileReviewPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { SpawnPage } from "./pages/SpawnPage.js";
import { TerminalPage } from "./pages/TerminalPage.tsx";
import { FleetHealthPage } from "./pages/FleetHealthPage.tsx";
import { UsagePage } from "./pages/UsagePage.tsx";
import { TrackedWorkRoute } from "./pages/TrackedWorkPage.tsx";
import { validateTrackedWorkSearch } from "../features/tracked-work/search.ts";
import { validateArchitectureSearch } from "../features/architecture/levels.ts";
import { OperatorAskDetailPage, OperatorAsksPage } from "./pages/OperatorAsksPage.tsx";
import { OperatorAnswerDetailPage, OperatorAnswersPage } from "./pages/OperatorAnswersPage.tsx";
import { CORPUS_PATH, OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH, PROFILE_PAGE_PATH } from "@cairn/contract";
import { MOVE_PATH } from "@cairn/contract/host-move-view";
import { WORKFLOW_CHANGES_PAGE_PATH } from "@cairn/contract/workflow-change-view";
import { WorkflowChangePage, WorkflowChangesPage } from "./pages/WorkflowChangesPage.tsx";
import type { FleetHealthReader, PublishApprovalControl, TrackedWorkReader, UsageReader } from "../features/transport/index.ts";
import { CorpusPage } from "../features/corpus/CorpusPage.tsx";
import { InboxPage } from "../features/corpus/InboxPage.tsx";
import { CorpusSessionProvider } from "../features/corpus/adapters/corpus-session.tsx";
import {
  awaitCorpusListing,
  CORPUS_ROUTE_PENDING_MS,
  type CorpusListingWaitTransport,
} from "../features/corpus/listing-wait.ts";
import { AuthenticationRequiredError, isAuthenticatedContext, type AuthContext, useOptionalAuth } from "./auth.js";
import {
  RouteError,
  RouteNotFound,
  RoutePending,
} from "./components/RouteStates.js";
import { validateAgentRouteSearch } from "../shared/fleet/selection.ts";

interface RouterContext {
  auth: AuthContext;
  usage?: UsageReader | undefined;
  trackedWork?: TrackedWorkReader | undefined;
  fleetHealth?: FleetHealthReader | undefined;
  publishApproval?: PublishApprovalControl | undefined;
  /** Lets the corpus route's loader wait for the first listing page before the page swaps in. */
  corpus?: CorpusListingWaitTransport;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  errorComponent: RouteError,
  notFoundComponent: RouteNotFound,
  pendingComponent: RoutePending,
});

const authenticatedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_authenticated",
  beforeLoad: ({ context }) => {
    if (!isAuthenticatedContext(context.auth)) {
      throw new AuthenticationRequiredError();
    }
  },
  component: AuthenticatedLayout,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>) => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
  component: LoginPage,
});

const indexRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/",
  component: HomePage,
});

const agentRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/agents/$sessionId",
  validateSearch: validateAgentRouteSearch,
  component: AgentPage,
});

const preSessionAgentRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/agents/on/$nodeId/$agentId",
  validateSearch: (search: Record<string, unknown>): { occurrence: string | undefined; cairnAgent?: string | undefined; view?: "ask-terminal" | undefined } => ({
    view: search.view === "ask-terminal" ? "ask-terminal" : undefined,
    occurrence: typeof search.occurrence === "string" ? search.occurrence : undefined,
    cairnAgent: typeof search.cairnAgent === "string" && search.cairnAgent.trim().length > 0 ? search.cairnAgent : undefined,
  }),
  component: PreSessionAgentPage,
});

const spawnRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/agents/new",
  validateSearch: (search: Record<string, unknown>) => ({
    machine: typeof search.machine === "string" ? search.machine : undefined,
    parent: typeof search.parent === "string" ? search.parent : undefined,
    parentMachine: typeof search.parentMachine === "string" ? search.parentMachine : undefined,
  }),
  component: SpawnPage,
});

const terminalRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/terminals/$terminalId",
  component: TerminalPage,
});

const corpusRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: CORPUS_PATH,
  validateSearch: (search: Record<string, unknown>) => ({
    nodeId: typeof search.nodeId === "string" && search.nodeId.length > 0 ? search.nodeId : undefined,
    relativePath: typeof search.relativePath === "string" && search.relativePath.length > 0
      ? search.relativePath
      : undefined,
  }),
  // An entry gate, not a data loader: the page reads the store itself, so moving
  // between documents inside the corpus never re-runs it.
  loader: ({ context, location }) => awaitCorpusListing(context.corpus, corpusNodeIdFrom(location.search)),
  shouldReload: false,
  pendingMs: CORPUS_ROUTE_PENDING_MS,
  component: CorpusPage,
});

function corpusNodeIdFrom(search: Record<string, unknown>): string | undefined {
  return typeof search.nodeId === "string" && search.nodeId.length > 0 ? search.nodeId : undefined;
}

const corpusInboxRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/corpus/inbox",
  component: InboxPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/settings",
  component: SettingsPage,
});

const usageRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/usage",
  component: UsagePage,
});

const trackedWorkRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/tracked-work",
  validateSearch: validateTrackedWorkSearch,
  component: TrackedWorkRoute,
});

const architectureRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/architecture",
  validateSearch: validateArchitectureSearch,
  // The model is about 30 KB, so it loads with the page rather than in the main bundle.
  component: lazyRouteComponent(() => import("./pages/ArchitecturePage.tsx"), "ArchitecturePage"),
});

const fleetHealthRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/fleet/health",
  validateSearch: (search: Record<string, unknown>) => ({
    member: typeof search.member === "string" && search.member !== "" ? search.member : undefined,
  }),
  component: FleetHealthPage,
});

const moveRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: MOVE_PATH,
  component: MovePage,
});

const profileReviewRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: `${PROFILE_PAGE_PATH}/$reviewId`,
  validateSearch: (search: Record<string, unknown>) => ({
    digest: typeof search.digest === "string" ? search.digest : undefined,
  }),
  component: ProfileReviewPage,
});

const operatorAsksRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: OPERATOR_ASKS_PATH,
  component: OperatorAsksPage,
});

const operatorAskDetailRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: `${OPERATOR_ASKS_PATH}/$askId`,
  component: OperatorAskDetailPage,
});

const operatorAnswersRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: OPERATOR_ANSWERS_PATH,
  component: OperatorAnswersPage,
});

const operatorAnswerDetailRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: `${OPERATOR_ANSWERS_PATH}/$answerId`,
  component: OperatorAnswerDetailPage,
});

const workflowChangesRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: WORKFLOW_CHANGES_PAGE_PATH,
  component: WorkflowChangesPage,
});

const workflowChangeRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: `${WORKFLOW_CHANGES_PAGE_PATH}/$changeId`,
  component: WorkflowChangePage,
});

export const routeTree = rootRoute.addChildren([
  loginRoute,
  authenticatedRoute.addChildren([indexRoute, agentRoute, preSessionAgentRoute, spawnRoute, terminalRoute, corpusRoute, corpusInboxRoute, usageRoute, trackedWorkRoute, architectureRoute, fleetHealthRoute, settingsRoute, moveRoute,
    operatorAsksRoute, operatorAskDetailRoute, operatorAnswersRoute, operatorAnswerDetailRoute,
    workflowChangesRoute, workflowChangeRoute, profileReviewRoute]),
]);

export function createAppRouter(history: RouterHistory) {
  return createRouter({
    routeTree,
    history,
    context: { auth: {} },
  });
}

export const router = createRouter({
  routeTree,
  context: { auth: {} },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

/*
 * The current page stays on screen while a route's loader runs. The bar's own CSS delay
 * keeps a fast switch from flashing it, and needs no timer on a busy main thread.
 */
function RouteProgressBar(): React.JSX.Element | null {
  const pending = useRouterState({ select: (state) => state.status === "pending" });
  if (!pending) return null;
  return (
    <div className="route-progress" role="progressbar" aria-label="Loading the next view" data-walk="route-progress">
      <div className="route-progress-fill" />
    </div>
  );
}

function RootLayout(): React.JSX.Element {
  useEffect(() => {
    const preventFileNavigation = (event: DragEvent): void => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    const rejectFileDragOutsideTargets = (event: DragEvent): void => {
      if (!event.defaultPrevented && event.dataTransfer?.types.includes("Files")) {
        event.dataTransfer.dropEffect = "none";
        event.preventDefault();
      }
    };
    window.addEventListener("dragover", rejectFileDragOutsideTargets);
    window.addEventListener("drop", preventFileNavigation);
    return () => {
      window.removeEventListener("dragover", rejectFileDragOutsideTargets);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, []);
  return (
    <>
      <RouteProgressBar />
      <Outlet />
    </>
  );
}

function AuthenticatedLayout(): React.JSX.Element {
  const navigate = useNavigate();
  const auth = useOptionalAuth();

  useEffect(() => {
    if (auth !== null && isAuthenticatedContext(auth)) {
      return;
    }
    void navigate({ to: "/login", search: { redirect: "/" }, replace: true });
  }, [auth, navigate]);

  return (
    <CorpusSessionProvider>
      <div className="grid h-dvh grid-rows-[auto_minmax(0,1fr)]">
        <LocalSignInNotice />
        <div className="row-start-2 min-h-0 overflow-auto [--cairn-page-height:100%]">
          <Outlet />
        </div>
      </div>
    </CorpusSessionProvider>
  );
}
