import { Link, useLocation, useNavigate, useRouteContext, useRouter, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FreeLanes, ProjectDetail, RailEntry, SummaryDetail, TrackedWorkPage, TrackedWorkPageRequest, TrackedWorkSection, TrackedWorkSummary } from "@cairn/contract/tracked-work-page";

import { useFleetSnapshot } from "../../features/fleet/index.ts";
import { listOrchestrators } from "../../features/parent/state.ts";
import { LINEAR_ACCESS_SECTION_ID } from "@cairn/contract";
import {
  IssuesView, NextSteps, orchestratorNames, ProjectRail, ProjectView, SourceIndicators, TaskDetailPanel, TrackProjectForm, type OrchestratorChoice, type TaskOpenRequest, type WorkflowSettingChoice,
} from "../../features/tracked-work/index.ts";
import { BlockedBy, CompletedIssues, OtherOpenIssues, PullRequests } from "../../features/tracked-work/IssuesBottom.tsx";
import type { FleetAgent } from "../../features/tracked-work/issues/issuesModel.ts";
import { BoardNumberLines, LinearPausedLines, NotReportingLines, NumberLines } from "../../features/tracked-work/NotReportingLines.tsx";
import { mapInputOf, mapUnavailable } from "../../features/tracked-work/map/mapInput.ts";
import { MapView } from "../../features/tracked-work/map/MapView.tsx";
import { answersSelection, TRACKED_WORK_LIST_KEY, useProjectLists, type Paging } from "../../features/tracked-work/pagedLists.ts";
import type { OpenProjectTicket } from "../../features/tracked-work/OtherProjectTicket.tsx";
import { projectNoteLines, recordText, sectionsNotSetUp } from "../../features/tracked-work/railText.ts";
import { InitiativeSummary } from "../../features/tracked-work/InitiativeSummary.tsx";
import { requestFromSearch, ticketLookup, validateTrackedWorkSearch, withoutKeys } from "../../features/tracked-work/search.ts";
import { pageFromSummary, withCompleted } from "../../features/tracked-work/summaryPage.ts";
import { listenForPageWake, trackedWorkAccess, type BoardReader, type SliceReader, type TrackedWorkAccess, type TrackedWorkFailure, type TrackedWorkReading, type TrackedWorkRegisterOutcome } from "../../features/transport/index.ts";
import { easternTime } from "../../shared/easternTime.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { loginRedirectTarget, useOptionalAuth } from "../auth.ts";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { Shell } from "../layout/Shell.tsx";

/** A ticket the URL asks to open in the selected project; `onUsed` runs once, when the lookup ends. */
interface TicketArrival {
  readonly ticket: string;
  readonly onUsed: () => void;
}

export interface TrackedWorkPageViewProps {
  /** Null until a read answers; until then, the footer shows each source as not read yet. A summary pages its Completed issues and PRs through `readSlice`. */
  readonly page: TrackedWorkPage | TrackedWorkSummary | null;
  /** Why no current page is shown, above the last page when there is one. */
  readonly status?: string | null;
  readonly onSelectProject: (itemId: string) => void;
  /** Registers a Linear project; without it the page has no form. */
  readonly onRegister?: ((project: string) => Promise<TrackedWorkRegisterOutcome>) | undefined;
  /** Removes a tracked project; without it the rail has no Remove action. */
  readonly onRemove?: ((itemId: string) => Promise<boolean>) | undefined;
  /** Reads one slice of a summary's lists, and `onRefresh` reads the summary again after a stale slice. */
  readonly readSlice?: SliceReader | undefined;
  readonly onRefresh?: (() => void) | undefined;
  /** Reads the board's list; without it the page has no stops line and no Next steps tab. */
  readonly readBoard?: BoardReader | undefined;
  /** What the operator selected. While `page` answers another selection, only its rail shows, with this project marked. */
  readonly selection?: TrackedWorkPageRequest | undefined;
  /** The selection's own read is in flight, so `page` is older content: its lists do not read and no ticket opens yet. */
  readonly selecting?: boolean;
  /** The Fleet agents a lane chip can open; null leaves lane chips unlinked. */
  readonly fleetAgents?: readonly FleetAgent[] | null;
  /** Lets the operator name a project's orchestrator; without it the project header only shows it. */
  readonly orchestrators?: OrchestratorChoice | undefined;
  /** Lets the operator set or clear a project's post-merge statuses. */
  readonly workflowSetting?: WorkflowSettingChoice | undefined;
  /** Opens a ticket in the project that holds it; without it such a key is plain text. */
  readonly onOpenProjectTicket?: OpenProjectTicket | undefined;
  readonly arrival?: TicketArrival | undefined;
  /** The initiative whose summary shows in place of a project. */
  readonly initiativeId?: string | undefined;
  readonly onSelectInitiative?: ((initiativeId: string) => void) | undefined;
}
const TOO_LARGE = "Too large to show";
const LOADING = "Loading tracked work";

function scopeText(directors: TrackedWorkPageRequest["directors"]): string {
  switch (directors.scope) {
    case "all": return "All directors";
    case "director": return `${directors.director.name} · ${directors.director.node}`;
    case "unassigned": return "Unassigned";
  }
}

/** Opens Settings at Linear access; a page rendered without a router gets a plain link. */
function LinearAccessLink({ children }: { readonly children: string }): React.JSX.Element {
  const router: unknown = useRouter({ warn: false });
  // A box (so the touch minimum applies) with the in-app text link underline.
  const className = "inline-flex items-center text-inherit underline underline-offset-4";
  return router == null
    ? <a className={className} href={`/settings#${LINEAR_ACCESS_SECTION_ID}`}>{children}</a>
    : <Link className={className} to="/settings" hash={LINEAR_ACCESS_SECTION_ID}>{children}</Link>;
}

/** A page with no project beside a filled rail lost its project to a removal, so it answers no selection. */
const hasAnswer = (page: TrackedWorkPage, selection: TrackedWorkPageRequest) =>
  (page.selection.kind !== "none" || page.rail.length === 0) && answersSelection(page.request, selection);

/** The line in place of a project: why the selected one has no content yet, or that there is none. */
function noProjectLine(answers: boolean, shown: TrackedWorkPage["selection"]["kind"], statusLine: React.JSX.Element | null): React.JSX.Element {
  if (!answers) return statusLine ?? <p role="status" className="tracked-work__empty">{LOADING}</p>;
  return <p className="tracked-work__empty">{shown === "missing" ? "Project not found" : "No projects"}</p>;
}

interface SelectedProjectInput extends Pick<TrackedWorkPageViewProps, "orchestrators" | "workflowSetting" | "readSlice" | "onRefresh"> {
  readonly page: TrackedWorkPage; readonly summary: SummaryDetail | null; readonly entry: RailEntry | undefined; readonly answers: boolean;
  readonly statusLine: React.JSX.Element | null; readonly detail: ProjectDetail | null; readonly tooLarge: string | null;
  readonly notSetUp: ReadonlySet<TrackedWorkSection>; readonly nextSteps: (itemId: string) => React.JSX.Element | undefined; readonly current: boolean; readonly fleetAgents: readonly FleetAgent[] | null;
  readonly projectProps: Pick<ProjectTabsProps, "onOpenProjectTicket" | "arrival" | "readBoard" | "boardEnabled">;
}

/** The center for the selected project, or the line in its place. */
function selectedProjectView({ page, summary, entry, answers, statusLine, detail, tooLarge, orchestrators, workflowSetting, notSetUp, nextSteps, readSlice, onRefresh, current, fleetAgents, projectProps }: SelectedProjectInput): React.JSX.Element {
  if (entry === undefined || !answers) return noProjectLine(answers, page.selection.kind, statusLine);
  if (detail === null) return <ProjectView entry={entry} orchestrators={orchestrators} issues={tooLarge !== null && <p className="tracked-work__empty">{TOO_LARGE}</p>} mapUnavailable={TOO_LARGE} nextSteps={nextSteps(entry.itemId)} notSetUp={notSetUp} />;
  return summary !== null && readSlice !== undefined
    ? <PagedProject key={detail.itemId} entry={entry} orchestrators={orchestrators} workflowSetting={workflowSetting} detail={detail} summary={summary} directors={page.request.directors} readSlice={readSlice} refresh={onRefresh ?? noop} selected={current} notSetUp={notSetUp} fleetAgents={fleetAgents} freeLanes={page.freeLanes} notes={projectNoteLines(detail, summary)} {...projectProps} />
    : <ProjectTabs key={detail.itemId} entry={entry} orchestrators={orchestrators} workflowSetting={workflowSetting} detail={detail} notSetUp={notSetUp} fleetAgents={fleetAgents} freeLanes={page.freeLanes} notes={projectNoteLines(detail, summary)} {...projectProps} />;
}

/** The tracked work page: a director's projects on the rail, the selected project in the center, a status per source below. */
export function TrackedWorkPageView({ page: read, status = null, onSelectProject, onRegister, onRemove, readSlice, onRefresh, readBoard, selection, selecting = false, fleetAgents = null, orchestrators, workflowSetting, onOpenProjectTicket, arrival, initiativeId, onSelectInitiative }: TrackedWorkPageViewProps): React.JSX.Element {
  // The shell drops the rail on a phone, so the list sits above the selected project.
  const phone = useLayoutRange() === "phone";
  const statusLine = status === null ? null : <p role="status" className="tracked-work__empty">{status === FAILURE_TEXT["no-linear"] ? <LinearAccessLink>{status}</LinearAccessLink> : status}</p>;
  if (read === null) {
    return (
      <Shell
        backToAgents
        railless
        headerContent={<span className="tracked-work__scope"><span className="tracked-work__title">Tracked work</span></span>}
        center={statusLine}
        bottomStrip={<SourceIndicators sources={null} />}
      />
    );
  }
  const { page, summary } = pageFromSummary(read);
  const notSetUp = sectionsNotSetUp(page);
  const detail = page.selection.kind === "project" ? page.selection.detail : null;
  const tooLarge = page.selection.kind === "too-large" ? page.selection.itemId : null;
  const answers = selection === undefined || hasAnswer(page, selection);
  // Without a project in the address the host answers with the rail's first row.
  const answeredId = answers ? detail?.itemId ?? tooLarge : selection.project ?? page.rail[0]?.itemId ?? null;
  const selectedId = initiativeId === undefined ? answeredId : null;
  const entry = page.rail.find((railEntry) => railEntry.itemId === selectedId);
  // A kept page may lack a ticket and names old list revisions, so both wait for the read that answers.
  const current = !selecting && status === null;
  const ticketProps = { onOpenProjectTicket, arrival: current ? arrival : undefined };
  const boardTab = (itemId: string) => readBoard === undefined ? undefined : <NextSteps key={itemId} readBoard={readBoard} itemId={itemId} enabled={current} />;
  const projectProps = { ...ticketProps, readBoard, boardEnabled: current };
  const rail = (
    <>
      <ProjectRail page={page} selectedId={selectedId} onSelect={onSelectProject} onRemove={onRemove} selectedInitiativeId={initiativeId} onSelectInitiative={onSelectInitiative} />
      {onRegister === undefined ? null : <TrackProjectForm onRegister={onRegister} />}
    </>
  );
  // A summary has no line of its own for a read, so a running or failed one is said above it.
  const readLine = initiativeId === undefined ? (answers ? statusLine : null) : statusLine ?? (answers && !selecting ? null : <p role="status" className="tracked-work__empty">{LOADING}</p>);
  const view = initiativeId === undefined
    ? selectedProjectView({ page, summary, entry, answers, statusLine, detail, tooLarge, orchestrators, workflowSetting, notSetUp, nextSteps: boardTab, readSlice, onRefresh, current, fleetAgents, projectProps })
    : <InitiativeSummary page={page} initiativeId={initiativeId} onSelect={onSelectProject} onRemove={onRemove} />;
  return (
    <Shell
      backToAgents
      headerContent={(
        <span className="tracked-work__scope">
          <span className="tracked-work__title">Tracked work</span>
          <span>{scopeText(page.request.directors)}</span>
          <time dateTime={page.readAt}>Read {easternTime.format(new Date(page.readAt))} ET</time>
        </span>
      )}
      rail={rail}
      center={<>{readLine}{readBoard === undefined ? <NumberLines numbers={page.numbers} /> : <BoardNumberLines numbers={page.numbers} readBoard={readBoard} enabled={current} />}<NotReportingLines machines={page.notReporting} /><LinearPausedLines connections={page.linearUpdatesPaused} />{phone ? rail : null}{view}</>}
      bottomStrip={<SourceIndicators sources={page.sources} />}
    />
  );
}

/** The Issues view with its lower sections. Every task and ticket opens through `onOpenTask`. */
function projectIssues(
  detail: ProjectDetail, onOpenTask: (request: TaskOpenRequest | null) => void, notSetUp: ReadonlySet<TrackedWorkSection> = new Set(), paging?: Paging,
  fleetAgents: readonly FleetAgent[] | null = null, namedOrchestrator?: string, onOpenProjectTicket?: OpenProjectTicket,
): React.JSX.Element {
  return (
    <IssuesView
      detail={detail}
      namedOrchestrator={namedOrchestrator}
      fleetAgents={fleetAgents}
      onOpenTask={onOpenTask}
      lanesSetUp={!notSetUp.has("assignments")}
      {...(paging === undefined ? {} : { notInKeel: paging.summary.keelNotes.notInKeel })}
      otherOpen={<OtherOpenIssues detail={detail} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} notSetUp={notSetUp} />}
      completed={<CompletedIssues detail={detail} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} paging={paging} />}
      blockedBy={<BlockedBy detail={detail} onOpenTask={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} notSetUp={notSetUp} />}
      pullRequests={<PullRequests detail={detail} notSetUp={notSetUp} paging={paging} />}
    />
  );
}

/** A side panel showing `request`; it sits above both views, so a task opens the same way from either. */
function projectTaskPanel(
  detail: ProjectDetail, request: TaskOpenRequest | null, onOpenTask: (request: TaskOpenRequest | null) => void, notSetUp: ReadonlySet<TrackedWorkSection> = new Set(),
  onOpenProjectTicket?: OpenProjectTicket,
): React.JSX.Element {
  return <TaskDetailPanel detail={detail} request={request} onClose={() => onOpenTask(null)} onOpen={onOpenTask} onOpenProjectTicket={onOpenProjectTicket} lanesSetUp={!notSetUp.has("assignments")} />;
}

interface ProjectTabsProps {
  readonly entry: RailEntry; readonly detail: ProjectDetail; readonly notSetUp: ReadonlySet<TrackedWorkSection>; readonly fleetAgents: readonly FleetAgent[] | null; readonly freeLanes: FreeLanes | undefined;
  readonly notes: ReturnType<typeof projectNoteLines>; readonly orchestrators: OrchestratorChoice | undefined;
  readonly workflowSetting?: WorkflowSettingChoice | undefined;
  readonly onOpenProjectTicket: OpenProjectTicket | undefined; readonly arrival: TicketArrival | undefined;
  readonly readBoard: BoardReader | undefined; readonly boardEnabled: boolean;
}

/** The project's tabs and task panel over one open-task state. Keyed by project, so an open task never carries over to another project. */
function ProjectTabs({ entry, orchestrators, workflowSetting, detail, notSetUp, paging, fleetAgents, freeLanes, notes, onOpenProjectTicket, arrival, readBoard, boardEnabled }: ProjectTabsProps & { readonly paging?: Paging }): React.JSX.Element {
  const [request, setRequest] = useState<TaskOpenRequest | null>(null);
  const completed = paging?.completed;
  // The URL drops a used ticket a moment later, so a render in between must not open it again.
  const usedTicket = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (arrival === undefined) usedTicket.current = undefined;
    if (arrival === undefined || usedTicket.current === arrival.ticket) return;
    const next = ticketLookup(detail, arrival.ticket, completed);
    if (next.kind === "wait") return;
    if (next.kind === "show") return completed?.show();
    if (next.kind === "more") return completed?.load();
    usedTicket.current = arrival.ticket;
    if (next.kind === "open") setRequest(next.request);
    arrival.onUsed();
  }, [arrival, detail, completed]);
  const input = mapInputOf(detail, freeLanes);
  return (
    <ProjectView
      entry={entry}
      orchestrators={orchestrators}
      workflow={detail.workflow}
      hasWorkflow
      workflowSetting={workflowSetting}
      notSetUp={notSetUp}
      notes={notes}
      record={recordText(detail)}
      mapUnavailable={mapUnavailable(detail, notSetUp)}
      issues={projectIssues(detail, setRequest, notSetUp, paging, fleetAgents, entry.namedOrchestrator?.name, onOpenProjectTicket)}
      map={input === null ? null : <MapView input={input} notInKeel={paging?.summary.keelNotes.notInKeel ?? detail.keelNotes.notInKeel.length} freeLanes={freeLanes} onOpenTask={(task) => { setRequest({ kind: "task", task }); }} />}
      nextSteps={readBoard === undefined ? undefined : <NextSteps readBoard={readBoard} itemId={detail.itemId} enabled={boardEnabled}
        onOpenTicket={onOpenProjectTicket === undefined ? undefined : (ticket) => onOpenProjectTicket(detail.itemId, ticket)} />}
      taskPanel={projectTaskPanel(detail, request, setRequest, notSetUp, onOpenProjectTicket)}
    />
  );
}

const noop = () => undefined;

/** The same view for a summary: its Completed issues and PRs load as the reader asks, and the loaded rows join the detail. */
function PagedProject({ detail, summary, directors, readSlice, refresh, selected, ...rest }: ProjectTabsProps & {
  readonly summary: SummaryDetail; readonly directors: TrackedWorkPageRequest["directors"];
  readonly readSlice: SliceReader; readonly refresh: () => void; readonly selected: boolean;
}): React.JSX.Element {
  const paging = useProjectLists(summary, directors, readSlice, refresh, selected);
  return <ProjectTabs {...rest} detail={withCompleted(detail, paging.completed.rows)} paging={paging} />;
}

const FAILURE_TEXT: Readonly<Record<TrackedWorkFailure, string>> = {
  unsupported: "Tracked work not available",
  unconfigured: "Tracked work not set up",
  "no-linear": "Add a Linear key to see your projects",
  denied: "Access denied",
  oversized: "Tracked work reply too large",
  invalid: "Tracked work reply not valid",
  transient: "Could not read tracked work",
};

const UNKNOWN_LANES: FreeLanes = { kind: "unknown" };
/** A kept page after a failed or lost read: its free lanes are no longer current, so no wave shows parts until a fresh reply. */
const withLanesUnknown = (last: TrackedWorkPage | TrackedWorkSummary | null) => (last === null ? null : { ...last, freeLanes: UNKNOWN_LANES });

/** The page and the line above it for one reading. Expiry, denial and contract failures never keep a page. */
function readingView(reading: TrackedWorkReading, access: TrackedWorkAccess = "open"): { readonly page: TrackedWorkPage | TrackedWorkSummary | null; readonly status: string | null } {
  if (access === "expired") return { page: null, status: "Sign-in expired" };
  switch (reading.kind) {
    case "loading": return { page: null, status: LOADING };
    case "ready": return { page: reading.page, status: null };
    case "failed": return { page: withLanesUnknown(reading.last), status: FAILURE_TEXT[reading.failure] };
    case "disconnected": return { page: withLanesUnknown(reading.last), status: "Disconnected" };
  }
}

const refreshIntervalMs = 60_000;
const notAvailable: TrackedWorkReading = { kind: "failed", failure: "unsupported", last: null };
const readNotAvailable = () => notAvailable;
const subscribeNone = () => () => undefined;

/** The /tracked-work route: the URL search picks the selection, and the reader answers it. */
export function TrackedWorkRoute(): React.JSX.Element {
  const { trackedWork } = useRouteContext({ from: "/_authenticated/tracked-work" });
  // The router keeps the keys the validator refused beside the ones it returned, so the page reads only the validated ones.
  const rawSearch = useSearch({ from: "/_authenticated/tracked-work" });
  const search = useMemo(() => validateTrackedWorkSearch({ ...rawSearch }), [rawSearch]);
  const navigate = useNavigate({ from: "/tracked-work" });
  const router = useRouter();
  const location = useLocation();
  const auth = useOptionalAuth();
  const fleet = useFleetSnapshot();
  const access = trackedWorkAccess(fleet.data?.transport.state, auth?.signInExpired === true);
  const request: TrackedWorkPageRequest = useMemo(() => requestFromSearch({ ...search }), [search]);
  const reading = useSyncExternalStore(trackedWork?.subscribe ?? subscribeNone, trackedWork?.read ?? readNotAvailable, readNotAvailable);
  const queryClient = useQueryClient();
  const wasDisconnected = useRef(false);
  // Lists that failed while the socket was down read again once it is back.
  useEffect(() => {
    const disconnected = reading.kind === "disconnected";
    if (wasDisconnected.current && !disconnected) void queryClient.invalidateQueries({ queryKey: TRACKED_WORK_LIST_KEY });
    wasDisconnected.current = disconnected;
  }, [reading.kind, queryClient]);

  // Selecting before activating makes the first read ask for the URL's selection. As a layout effect, a project read before shows with its mark, not one paint later.
  useLayoutEffect(() => trackedWork?.select(request), [trackedWork, request]);
  // While refused or expired the reader stays stopped, so it sends nothing and its last page is dropped.
  useEffect(() => {
    if (trackedWork === undefined || access !== "open") return;
    const deactivate = trackedWork.activate();
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") trackedWork.refresh();
    };
    const timer = window.setInterval(refreshIfVisible, refreshIntervalMs);
    const stopWake = listenForPageWake(refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      stopWake();
      deactivate();
    };
  }, [trackedWork, access]);

  const answered = reading.kind === "ready" && !reading.selecting && answersSelection(reading.page.request, request) ? reading.page.selection.kind : null;
  const { ticket } = search;
  const dropTicket = useCallback(() => { void navigate({ replace: true, search: (previous) => withoutKeys(previous, "ticket") }); }, [navigate]);
  // A refused key opens nothing, and a project that is missing or too large has no view that could use the ticket.
  const ticketLost = rawSearch.ticket !== undefined && (ticket === undefined || answered === "missing" || answered === "too-large");
  useEffect(() => { if (ticketLost) dropTicket(); }, [ticketLost, dropTicket]);

  if (access === "denied") {
    return (
      <UnauthenticatedState
        reason={fleet.data?.transport.reason ?? null}
        onSignInAgain={() => {
          void navigate({ to: "/login", search: { redirect: loginRedirectTarget(location.href) }, replace: true })
            .then(() => auth?.forgetToken?.());
        }}
      />
    );
  }

  const { page, status } = readingView(reading, access);
  const selectProject = (project: string) => {
    // The URL does not change for the project already selected, so a click after a failed read asks for it here.
    if (project === request.project) trackedWork?.select(request);
    void navigate({ search: (previous) => ({ ...withoutKeys(previous, "ticket", "initiative"), project }) });
  };
  const selectInitiative = (initiative: string) => { void navigate({ search: (previous) => ({ ...withoutKeys(previous, "project", "ticket"), initiative }) }); };
  const openProjectTicket: OpenProjectTicket = (project, key) => { void navigate({ search: (previous) => ({ ...previous, project, ticket: key }) }); };
  const arrival = ticket === undefined ? undefined : { ticket, onUsed: dropTicket };
  const register = trackedWork === undefined ? undefined : async (project: string) => {
    const outcome = await trackedWork.register(project);
    if (outcome.kind === "registered" && outcome.initiative !== true) selectProject(outcome.itemId);
    return outcome;
  };
  const remove = trackedWork === undefined ? undefined : async (itemId: string) => {
    const deleted = await trackedWork.remove(itemId);
    // Read the route as it is when the reply lands: if the page was left or another project selected since, it stays as it is.
    const { pathname, search: live } = router.state.location;
    if (deleted !== null && pathname === "/tracked-work" && live.project !== undefined && (live.project === itemId || deleted.includes(live.project))) {
      void navigate({ replace: true, search: (previous) => withoutKeys(previous, "project", "ticket") });
    }
    if (deleted !== null && pathname === "/tracked-work" && live.initiative === itemId) {
      void navigate({ replace: true, search: (previous) => withoutKeys(previous, "initiative") });
    }
    return deleted !== null;
  };
  const agents = fleet.data?.agents ?? [];
  const orchestrators = trackedWork === undefined ? undefined : { names: orchestratorNames(listOrchestrators(agents), agents), onSet: trackedWork.setOrchestrator };
  const workflowSetting = trackedWork === undefined ? undefined : { onSet: trackedWork.setWorkflow };
  return <TrackedWorkPageView orchestrators={orchestrators} workflowSetting={workflowSetting} page={page} status={status} onSelectProject={selectProject} onRegister={register} onRemove={remove} readSlice={trackedWork?.readSlice} onRefresh={trackedWork?.refresh} readBoard={trackedWork?.readBoard} selection={request} selecting={reading.kind === "ready" && reading.selecting} fleetAgents={fleet.data?.agents ?? null} onOpenProjectTicket={openProjectTicket} arrival={arrival} initiativeId={search.initiative} onSelectInitiative={selectInitiative} />;
}
