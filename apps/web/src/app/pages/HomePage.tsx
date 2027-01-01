import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { CenterEmpty } from "../components/CenterEmpty.tsx";
import { OfflineMachinesNotice } from "../components/OfflineMachinesNotice.tsx";
import { UnauthenticatedState } from "../components/RouteStates.tsx";
import { OperatorAskIndicator } from "../components/OperatorAskIndicator.tsx";
import { Shell } from "../layout/Shell.tsx";
import { useHasAgentsViewTarget } from "../layout/agentsView.tsx";
import {
  AgentsNotBack,
  applyFeeds,
  dropUnreachable,
  FleetCount,
  FleetDashboard,
  TerminalGroup,
  FleetOverview,
  FleetPageHeading,
  machineAgentCounts,
  newGroupMenuItem,
  useNewGroupClosesWithPage,
  preSessionNavigator,
  StatusCounts,
  useFleetSnapshot,
  useFleetUiStore,
  useRailGroups,
} from "../../features/fleet/index.ts";
import { useLayoutRange } from "../../shared/layoutRange.ts";
import { fleetForDisplay, needsYouForDisplay } from "../../shared/fleet/derive.ts";
import { MachineUpdateLines } from "../../shared/components/UpdateCairn.tsx";
import { MachineFeedsStrip, NeedsYouStrip } from "../../shared/index.ts";
import { formatHostUpdateNotice, visibleTransportNotice } from "../../shared/fleet/transport.js";
import { loginRedirectTarget, useOptionalAuth } from "../auth.js";
import { RestartNotices } from "../../features/restart/components/RestartNotices.tsx";
import { agentRouteSearch, type AgentSelection } from "../../shared/fleet/selection.js";

function QueryState({
  message,
  error,
}: {
  message: string;
  error?: boolean;
}): React.JSX.Element {
  return (
    <section
      aria-label={error ? "Fleet error" : "Fleet loading"}
      className="flex min-h-full items-center justify-center p-5"
    >
      <p className={error ? "text-caution" : "text-ink-2"} role={error ? "alert" : "status"}>
        {message}
      </p>
    </section>
  );
}

export function HomePage(): React.JSX.Element {
  const auth = useOptionalAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const fleetQuery = useFleetSnapshot();
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const layoutRange = useLayoutRange();
  const hasAgentsViewTarget = useHasAgentsViewTarget();
  const creatingGroup = useFleetUiStore((state) => state.creatingGroup);
  const setCreatingGroup = useFleetUiStore((state) => state.setCreatingGroup);

  const navigateToAgent = (target: string | AgentSelection): void => {
    const selection = typeof target === "string" ? { sessionId: target } : target;
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: selection.sessionId },
      search: agentRouteSearch(selection),
    });
  };

  if (fleetQuery.isPending) {
    return <Shell center={<QueryState message="Loading fleet state." />} />;
  }

  if (fleetQuery.isError) {
    return <Shell center={<QueryState error message="Fleet state is unavailable." />} />;
  }

  const liveSnapshot = dropUnreachable(applyFeeds(fleetQuery.data));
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
  const floatingNotice = transportNotice === null ? null : <span className="cairn-transport-notice text-step--1 text-caution" role="status">{transportNotice}</span>;
  const headerContent = (
    <>
      <FleetCount rows={snapshot.agents} machineFeeds={snapshot.feeds} />
      <StatusCounts rows={snapshot.agents} />
    </>
  );
  // One fragment in every range, so crossing 640 px keeps the strip mounted and its focus in place.
  const topStrip = (
    <>
      {layoutRange === "phone" ? <OfflineMachinesNotice feeds={snapshot.feeds} /> : null}
      {layoutRange === "desktop" ? null : <FleetPageHeading rows={snapshot.agents} machineFeeds={snapshot.feeds} railGroups={railGroups} />}
      <NeedsYouStrip
        feeds={snapshot.feeds}
        heldMachines={fleetQuery.data.display?.heldMachines}
        items={attentionItems}
        onSelect={navigateToAgent}
      />
      <AgentsNotBack machines={snapshot.feeds} agents={snapshot.agents} />
    </>
  );
  const onPreSessionSelect = preSessionNavigator((target) => void navigate(target));
  const notices = (
    <>
      <OperatorAskIndicator connecting={snapshot.transport.state === "connecting"} />
      <RestartNotices rows={liveSnapshot.agents} />
    </>
  );
  const machineStrip = <MachineFeedsStrip collapsible feeds={snapshot.feeds} agentCounts={machineAgentCounts(snapshot.agents, snapshot.feeds)}
    renderMemberLink={(machine, name) => (
      <Link aria-label={`Fleet Health for ${name}`} className="inline-flex items-center text-step--1 text-accent underline underline-offset-4"
        to="/fleet/health" search={{ member: undefined }} hash={machine} hashScrollIntoView={false}>Health</Link>
    )} />;

  if (layoutRange !== "desktop") {
    const phone = layoutRange === "phone";
    return (
      <Shell
        floatingNotice={floatingNotice}
        headerContent={headerContent}
        menuItems={[newGroupMenuItem(railGroups.snapshot, "board")]}
        topStrip={topStrip}
        center={
          <FleetDashboard
            rows={snapshot.agents}
            machineFeeds={snapshot.feeds}
            railGroups={railGroups}
            creatingGroup={creatingGroup}
            onCreatingGroupChange={setCreatingGroup}
            onAgentSelect={navigateToAgent}
            onPreSessionSelect={onPreSessionSelect}
            notices={notices}
            empty={<CenterEmpty feeds={snapshot.feeds} />}
            variant={phone ? "list" : "board"}
            footer={<><MachineUpdateLines feeds={liveSnapshot.feeds} /><TerminalGroup feeds={liveSnapshot.feeds} /></>}
          />
        }
        bottomStrip={machineStrip}
      />
    );
  }

  return (
    <Shell
      floatingNotice={floatingNotice}
      railless
      backToAgents={hasAgentsViewTarget}
      headerContent={headerContent}
      topStrip={topStrip}
      center={
        <FleetOverview
          rows={snapshot.agents}
          machineFeeds={snapshot.feeds}
          railGroups={railGroups.snapshot}
          fragment={location.hash}
          onAgentSelect={navigateToAgent}
          onPreSessionSelect={onPreSessionSelect}
          notices={<>{notices}<MachineUpdateLines feeds={liveSnapshot.feeds} /></>}
          empty={<CenterEmpty feeds={snapshot.feeds} />}
          renderNewLane={(orchestrator) => (
            <Link
              className="fleet-overview__new-lane"
              search={{ machine: orchestrator.machine, parent: orchestrator.id, parentMachine: orchestrator.machine }}
              to="/agents/new"
            >
              New lane
            </Link>
          )}
        />
      }
      bottomStrip={machineStrip}
    />
  );
}
