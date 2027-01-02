import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { LocalSignInsSection } from "../LocalSignIns.js";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useRouteContext } from "@tanstack/react-router";
import { confirmPerson } from "../../features/person-check/index.ts";

import {
  CHAT_REFRESH_INTERVALS_MS,
  DEFAULT_THEME_CHOICE,
  DEFAULT_UI_ZOOM_PERCENT,
  fleetSettingsView,
  pinnedMachineNames,
  THEME_CHOICES,
  UI_ZOOM_PERCENTS,
  useChatRefreshInterval,
  useThemeChoice,
  useUiZoom,
  type ChatRefreshInterval,
  type FleetSettingsView,
  type ThemeChoice,
  type UiZoomPercent,
} from "../../features/settings/index.ts";
import { AskNotificationSettings } from "../../features/settings/AskNotificationSettings.tsx";
import { GitHubAccessSection } from "../../features/settings/github-access/GitHubAccessSection.tsx";
import { GitHubAppsSection } from "../../features/settings/github-apps/GitHubAppsSection.tsx";
import { LinearAccessSection } from "../../features/settings/linear-access/LinearAccessSection.tsx";
import { ExternalAppsSection } from "../../features/settings/app-surface/ExternalAppsSection.tsx";
import { FleetSettingsSection } from "../../features/settings/fleet/FleetSettingsSection.tsx";
import { LaneModelSettingsSection } from "../../features/settings/models/LaneModelSettingsSection.tsx";
import { ReviewModelSettingsSection } from "../../features/settings/models/ReviewModelSettingsSection.tsx";
import { ProviderSettingsSection } from "../../features/settings/providers/ProviderSettingsSection.tsx";
import {
  applyFeeds,
  dropUnreachable,
  FleetCount,
  FleetRail,
  TerminalGroup,
  newGroupMenuItem,
  useNewGroupClosesWithPage,
  StuckStarts,
  preSessionNavigator,
  RailResizeHandle,
  useFleetSnapshot,
  useFleetUiStore,
  useRailGroups,
  useRailWidthControls,
} from "../../features/fleet/index.ts";
import { fleetForDisplay, needsYouForDisplay } from "../../shared/fleet/derive.ts";
import { STUCK_STARTS_SECTION_ID } from "@cairn/contract";
import { MachineFeedsStrip, NeedsYouStrip } from "../../shared/index.ts";
import type { MachineFeed } from "../../shared/fleet/model.ts";
import { NeedsWebAddress } from "../../shared/components/NeedsWebAddress.tsx";
import { visibleTransportNotice } from "../../shared/fleet/transport.js";
import { isPersonContext, loginRedirectTarget, personNeeded, useOptionalAuth } from "../auth.js";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { Shell } from "../layout/Shell.tsx";
import { RestartNotices } from "../../features/restart/components/RestartNotices.tsx";
import { stuckRailActions } from "./StuckRailActions.tsx";
import { railRowShell } from "./RailRowShell.tsx";
import { agentRouteSearch, type AgentSelection } from "../../shared/fleet/selection.js";
import { TextSizeSettings } from "./TextSizeSettings.tsx";
import { VersionFooter } from "./VersionFooter.tsx";

import { unavailablePublishApproval, type PublishApprovalControl } from "../../features/transport/index.ts";
import { Button } from "../../shared/ui/button.tsx";
import { WaitingDocuments } from "../../features/corpus/waiting-documents.tsx";
import { StartStopsSection } from "../../features/lifted-stops/StartStopsSection.tsx";
import { formatHostUpdateNotice } from "../../shared/fleet/transport.js";

const readUnavailableApproval = () => unavailablePublishApproval;
const subscribeUnavailableApproval = () => () => undefined;

function ReasonDetails({ reason }: { reason?: string | undefined }): React.JSX.Element | null {
  return reason === undefined ? null : (
    <details className="text-step--1 text-ink-2">
      <summary>Details</summary>
      <p className="m-0 wrap-anywhere">{reason}</p>
    </details>
  );
}

function PublishApprovalSettings({ control, waiting }: {
  control?: PublishApprovalControl | undefined; waiting?: React.JSX.Element | undefined;
}): React.JSX.Element {
  const reading = useSyncExternalStore(control?.subscribe ?? subscribeUnavailableApproval, control?.read ?? readUnavailableApproval);
  useEffect(() => control?.activate(), [control]);
  const approvalSwitch = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (reading.kind === "saving" || reading.kind === "loading" || !restoreFocus.current) return;
    if (reading.kind === "ready") {
      approvalSwitch.current?.focus();
    }
    restoreFocus.current = false;
  }, [reading]);
  const notice = {
    unavailable: "Corpus approval unavailable",
    loading: "Loading approval setting",
    saving: "Saving approval setting",
    failed: "Could not confirm approval setting",
    "sign-in": "Sign in again to change approval",
    ready: undefined,
  }[reading.kind];
  return (
    <section className="grid gap-3 border border-border-strong p-5 sm:p-7">
      <h2 className="m-0 text-step-1 font-semibold">Agent documents</h2>
      <label className="flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] items-center gap-3 text-ink has-[:disabled]:text-ink-2">
        <input
          ref={approvalSwitch}
          type="checkbox"
          role="switch"
          checked={reading.approvalRequired}
          disabled={reading.kind !== "ready"}
          onChange={(event) => {
            control?.save(event.currentTarget.checked, async (...args) => {
              try { return await confirmPerson(...args); }
              finally { restoreFocus.current = control.read().kind === "saving"; }
            });
          }}
        />
        <span>Require my approval before agent docs are published</span>
      </label>
      {notice === undefined ? null : <p className="m-0 text-step--1 text-ink-2" role="status">{notice}</p>}
      {reading.notice === undefined ? null : <p className="m-0 text-step--1 text-ink-2" role="status">{reading.notice}</p>}
      {reading.kind === "ready" && reading.unproved !== undefined ? (
        <>
          <p className="m-0 text-step--1 text-ink-2" role="status">Documents still wait: {PRODUCT_NAME} couldn't confirm this setting.</p>
          <ReasonDetails reason={reading.unproved} />
        </>
      ) : null}
      {reading.kind === "failed" ? <ReasonDetails reason={reading.reason} /> : null}
      {reading.kind === "ready" && !reading.approvalRequired ? waiting : null}
      {reading.kind === "failed" ? (
        <Button type="button" variant="outline" className="w-fit" onClick={control?.refresh}>Reload setting</Button>
      ) : null}
      {reading.kind === "sign-in" ? (
        <Button type="button" variant="outline" className="w-fit" onClick={() => window.location.reload()}>Reload page</Button>
      ) : null}
    </section>
  );
}

const themeLabels: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };

const intervalOptions = CHAT_REFRESH_INTERVALS_MS.map((interval) => ({
  value: interval,
  label: interval < 1_000 ? interval + " ms" : interval / 1_000 + " s",
}));

export interface SettingsPageContentProps {
  readonly interval: ChatRefreshInterval;
  readonly publishApproval?: PublishApprovalControl | undefined;
  readonly waitingDocuments?: React.JSX.Element | undefined;
  readonly storageAvailable: boolean;
  readonly onIntervalChange: (interval: ChatRefreshInterval) => void;
  readonly zoomPercent?: UiZoomPercent | undefined;
  readonly zoomStorageAvailable?: boolean | undefined;
  readonly onZoomChange?: ((percent: UiZoomPercent) => void) | undefined;
  readonly themeChoice?: ThemeChoice | undefined;
  readonly themeStorageAvailable?: boolean | undefined;
  readonly onThemeChange?: ((choice: ThemeChoice) => void) | undefined;
  /** Absent until the fleet snapshot has loaded. */
  readonly fleetSettings?: FleetSettingsView | undefined;
  readonly githubAccess?: React.JSX.Element | undefined;
  readonly githubApps?: React.JSX.Element | undefined;
  readonly linearAccess?: React.JSX.Element | undefined;
  readonly externalApps?: React.JSX.Element | undefined;
  readonly startStops?: React.JSX.Element | undefined;
  readonly stuckStarts?: React.JSX.Element | undefined;
  readonly providers?: React.JSX.Element | undefined;
  readonly models?: React.JSX.Element | undefined;
  readonly versionFooter?: React.JSX.Element | undefined;
}

export function SettingsPageContent({
  interval,
  publishApproval,
  waitingDocuments,
  storageAvailable,
  onIntervalChange,
  zoomPercent = DEFAULT_UI_ZOOM_PERCENT,
  zoomStorageAvailable = true,
  onZoomChange = () => undefined,
  themeChoice = DEFAULT_THEME_CHOICE,
  themeStorageAvailable = true,
  onThemeChange = () => undefined,
  fleetSettings,
  githubAccess,
  githubApps,
  linearAccess,
  externalApps,
  startStops,
  stuckStarts,
  providers,
  models,
  versionFooter,
}: SettingsPageContentProps): React.JSX.Element {
  const auth = useOptionalAuth();
  return (
    <div className="min-h-full bg-bg px-5 py-8 text-ink sm:px-8 sm:py-12">
      <div className="mx-auto grid w-full max-w-4xl grid-cols-[minmax(0,1fr)] gap-8">
        <header className="border-b border-border pb-6">
          <p className="mb-2 text-step--1 text-ink-2">Preferences</p>
          <h1 className="m-0 text-step-3 font-semibold tracking-tight">Settings</h1>
        </header>
        <PublishApprovalSettings control={publishApproval} waiting={waitingDocuments} />
        {startStops}
        <section className="grid grid-cols-[minmax(0,1fr)] gap-6 border border-border-strong p-5 sm:p-7">
          <h2 className="m-0 text-step-1 font-semibold">Theme</h2>
          <fieldset className="m-0 grid gap-3 border-0 p-0">
            <legend className="sr-only">Theme</legend>
            <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] sm:grid-cols-3">
              {THEME_CHOICES.map((choice) => (
                <label
                  key={choice}
                  className={[
                    "flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] cursor-pointer items-center gap-3 border px-4 py-3",
                    themeChoice === choice ? "border-accent" : "border-border-strong",
                  ].join(" ")}
                >
                  <input
                    checked={themeChoice === choice}
                    name="theme"
                    type="radio"
                    value={choice}
                    onChange={() => onThemeChange(choice)}
                  />
                  <span className="text-step--1 text-ink">{themeLabels[choice]}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {themeStorageAvailable ? null : (
            <p className="m-0 text-step--1 text-ink-2">
              This theme applies in this tab only.
            </p>
          )}
        </section>
        <section className="grid grid-cols-[minmax(0,1fr)] gap-6 border border-border-strong p-5 sm:p-7">
          <div className="grid gap-2">
            <h2 className="m-0 text-step-1 font-semibold">Interface zoom</h2>
            <p className="m-0 text-step--1 text-ink-2">
              Scales text and spacing everywhere except the terminal.
            </p>
          </div>
          <fieldset className="m-0 grid gap-3 border-0 p-0">
            <legend className="sr-only">Interface zoom</legend>
            <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] sm:grid-cols-3">
              {UI_ZOOM_PERCENTS.map((percent) => (
                <label
                  key={percent}
                  className={[
                    "flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] cursor-pointer items-center gap-3 border px-4 py-3",
                    zoomPercent === percent ? "border-accent" : "border-border-strong",
                  ].join(" ")}
                >
                  <input
                    checked={zoomPercent === percent}
                    name="ui-zoom"
                    type="radio"
                    value={percent}
                    onChange={() => onZoomChange(percent)}
                  />
                  <span className="text-step--1 text-ink">{String(percent) + "%"}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {zoomStorageAvailable ? null : (
            <p className="m-0 text-step--1 text-ink-2">
              This zoom applies in this tab only.
            </p>
          )}
        </section>
        <section className="grid grid-cols-[minmax(0,1fr)] gap-6 border border-border-strong p-5 sm:p-7">
          <div className="grid gap-2">
            <h2 className="m-0 text-step-1 font-semibold">Chat refresh interval</h2>
            <p className="m-0 text-step--1 text-ink-2">
              Choose how often an open chat asks for new items.
            </p>
          </div>
          <fieldset
            className="m-0 grid gap-3 border-0 p-0"
          >
            <legend className="sr-only">Chat refresh interval</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {intervalOptions.map((option) => (
                <label
                  key={option.value}
                  className={[
                    "flex min-h-12 pointer-coarse:min-h-[max(44px,3rem)] cursor-pointer items-center gap-3 border px-4 py-3",
                    interval === option.value ? "border-accent" : "border-border-strong",
                  ].join(" ")}
                >
                  <input
                    checked={interval === option.value}
                    name="chat-refresh-interval"
                    type="radio"
                    value={option.value}
                    onChange={() => onIntervalChange(option.value)}
                  />
                  <span className="text-step--1 text-ink">{option.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {storageAvailable ? null : (
            <p className="m-0 text-step--1 text-ink-2">
              This choice applies in this tab only.
            </p>
          )}
        </section>
        <TextSizeSettings />
        <AskNotificationSettings />
        {providers}
        {models}
        <LocalSignInsSection />
        {githubAccess}
        {githubApps}
        {linearAccess}
        {externalApps}
        {auth?.hostMode === "local" ? (
          <section className="grid gap-3 border border-border-strong p-5 sm:p-7" aria-labelledby="phone-heading">
            <h2 id="phone-heading" className="m-0 text-step-1 font-semibold">Phone</h2>
            <NeedsWebAddress />
          </section>
        ) : null}
        {fleetSettings === undefined ? null : <FleetSettingsSection view={fleetSettings} />}
        {stuckStarts}
        {versionFooter}
      </div>
    </div>
  );
}

export function SettingsPage(): React.JSX.Element {
  const { publishApproval, usage } = useRouteContext({ from: "/_authenticated/settings" });
  const { interval, storageAvailable, setInterval } = useChatRefreshInterval();
  const { percent: zoomPercent, storageAvailable: zoomStorageAvailable, setPercent: setZoomPercent } = useUiZoom();
  const { choice: themeChoice, storageAvailable: themeStorageAvailable, setChoice: setThemeChoice } = useThemeChoice();
  const auth = useOptionalAuth();
  const accessToken = auth?.accessSession ? undefined : auth?.token;
  const operator = isPersonContext(auth);
  const location = useLocation();
  const navigate = useNavigate();
  const fleetQuery = useFleetSnapshot();
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const settingsContent = (fleetSettings?: FleetSettingsView, feeds: readonly MachineFeed[] = []): React.JSX.Element => (
    <SettingsPageContent
      publishApproval={publishApproval}
      waitingDocuments={<WaitingDocuments />}
      fleetSettings={fleetSettings ?? (auth?.hostMode === "local" ? fleetSettingsView(feeds) : undefined)}
      stuckStarts={<StuckStarts machines={feeds} atAddress={location.hash === STUCK_STARTS_SECTION_ID} />}
      githubAccess={<GitHubAccessSection />}
      githubApps={<GitHubAppsSection />}
      linearAccess={<LinearAccessSection />}
      externalApps={<ExternalAppsSection />}
      startStops={auth === null ? undefined : <StartStopsSection />}
      providers={<ProviderSettingsSection operator={operator} signInNeeded={operator ? undefined : personNeeded(auth)} usage={usage} fleetLive={fleetQuery.data?.transport.state === "live"} />}
      models={auth === null ? undefined : (<><LaneModelSettingsSection accessToken={accessToken} feeds={feeds} /><ReviewModelSettingsSection accessToken={accessToken} feeds={feeds} /></>)}
      versionFooter={<VersionFooter />}
      interval={interval}
      storageAvailable={storageAvailable}
      onIntervalChange={setInterval}
      zoomPercent={zoomPercent}
      zoomStorageAvailable={zoomStorageAvailable}
      onZoomChange={setZoomPercent}
      themeChoice={themeChoice}
      themeStorageAvailable={themeStorageAvailable}
      onThemeChange={setThemeChoice}
    />
  );

  const navigateToAgent = (target: string | AgentSelection): void => {
    const selection = typeof target === "string" ? { sessionId: target } : target;
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: selection.sessionId },
      search: agentRouteSearch(selection),
    });
  };

  if (fleetQuery.isPending) {
    return <Shell backToAgents rememberCenterScroll={location.hash === ""} center={settingsContent()} />;
  }

  if (fleetQuery.isError) {
    return (
      <Shell
        backToAgents
        rememberCenterScroll={location.hash === ""}
        center={
          <>
            <p className="m-0 p-5 text-caution" role="alert">Fleet state is unavailable.</p>
            {settingsContent()}
          </>
        }
      />
    );
  }

  const snapshot = dropUnreachable(applyFeeds(fleetForDisplay(fleetQuery.data)));
  if (snapshot.transport.state === "unauthenticated") {
    return (
      <UnauthenticatedState
        reason={snapshot.transport.reason}
        onSignInAgain={() => {
          auth?.forgetToken?.();
          void navigate({
            to: "/login",
            search: { redirect: loginRedirectTarget(location.href) },
            replace: true,
          });
        }}
      />
    );
  }

  const attentionItems = needsYouForDisplay(fleetQuery.data);
  const transportNotice = formatHostUpdateNotice(snapshot.transport) === null
    ? visibleTransportNotice(snapshot.transport)
    : null;

  return (
    <Shell
      backToAgents
      rememberCenterScroll={location.hash === ""}
      railHandle={<RailResizeHandle {...railWidthControls} />}
      railWidth={railWidthControls.width}
      menuItems={[newGroupMenuItem(railGroups.snapshot, "rail")]}
      floatingNotice={transportNotice === null ? null : <span className="cairn-transport-notice text-step--1 text-caution" role="status">{transportNotice}</span>}
      headerContent={
        <>
          <FleetCount rows={snapshot.agents} machineFeeds={snapshot.feeds} />
        </>
      }
      topStrip={
        <NeedsYouStrip
          feeds={snapshot.feeds}
          items={attentionItems}
          onSelect={navigateToAgent}
        />
      }
      rail={
        <FleetRail
          expandedGroupIds={expandedGroupIds}
          machineFeeds={snapshot.feeds}
          railWidth={railWidthControls.width}
          onAgentSelect={navigateToAgent}
          onPreSessionSelect={preSessionNavigator((target) => void navigate(target))}
          onGroupToggle={(groupId) => toggleGroup(groupId)}
          rows={snapshot.agents}
          renderStuckActions={stuckRailActions(snapshot.feeds)}
          renderRowShell={railRowShell(snapshot.feeds, snapshot.agents)}
          terminals={<TerminalGroup feeds={snapshot.feeds} />}
          railNotices={<RestartNotices rows={snapshot.agents} />}
          railGroups={railGroups}
          pinnedMachines={pinnedMachineNames(snapshot.feeds)}
        />
      }
      center={settingsContent(fleetSettingsView(snapshot.feeds), snapshot.feeds)}
      bottomStrip={<MachineFeedsStrip feeds={snapshot.feeds} />}
    />
  );
}
