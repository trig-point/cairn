import { LiveAgentsProvider, type LiveAgent } from "@cairn/chat-view/agentHover";
import { waitingOnRun } from "@cairn/contract";
import { useRouter } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";

import { feedAsOfText, groupAgents, groupRows, startingAgeText, workingLanesStatus } from "../features/fleet/index.ts";
import { formatQuietAge } from "../shared/chromeFormat.ts";
import { machineNamesFromFeeds } from "../shared/fleet/derive.ts";
import type { AgentRow, FleetSnapshot } from "../shared/fleet/model.ts";
import { selectionForRow } from "../shared/fleet/selection.ts";
import { statusWord } from "../shared/fleet/statusWord.ts";
import { agentsViewHref, type AgentsViewTarget } from "./layout/agentsViewTarget.ts";

function pageOf(row: AgentRow): string | undefined {
  const target: AgentsViewTarget | null = row.sessionId !== null
    ? { kind: "session", selection: selectionForRow({ ...row, sessionId: row.sessionId }) }
    : row.occurrenceId === undefined ? null : { kind: "starting", machine: row.machine, agentId: row.id, occurrenceId: row.occurrenceId };
  return target === null ? undefined : agentsViewHref(target);
}

// What an agent link's hover says the agent is doing: its state, then its run, its lanes or its age.
function doingOf(row: AgentRow, lanes: readonly AgentRow[]): string {
  const status = statusWord(row);
  const lanesStatus = workingLanesStatus(row, lanes);
  const run = waitingOnRun(lanesStatus === null && status.word === "idle", row.activeRun);
  if (run !== undefined) {
    const { label, elapsedSeconds } = run;
    return `waiting on run: ${label}${elapsedSeconds === null ? "" : `, ${formatQuietAge(elapsedSeconds)}`}`;
  }
  const age = row.liveness === "starting" ? startingAgeText(row)
    : row.feed !== "live" ? feedAsOfText(row.asOf)
    : row.quietSeconds === null ? "" : formatQuietAge(row.quietSeconds);
  return [status.title, lanesStatus?.word ?? age].filter((part) => part !== "").join(" · ");
}

/** Hands the fleet the page holds to the messages below, so an agent's name links to it. */
export function LiveAgents({ snapshot, children }: { snapshot: FleetSnapshot | undefined; children: ReactNode }): React.JSX.Element {
  const router = useRouter({ warn: false });
  const agents = useMemo((): readonly LiveAgent[] => {
    if (snapshot === undefined) return [];
    // Nested as the rail nests them: an orchestrator under a director keeps its own lanes.
    const groups = groupAgents(snapshot.agents, true).flatMap((group) => [group, ...(group.childGroups ?? [])]);
    const lanes = new Map(groups.flatMap((group) => (group.orchestrator === null ? [] : [[group.orchestrator, [...group.lanes, ...(group.childGroups ?? []).flatMap(groupRows)]] as const])));
    const machines = machineNamesFromFeeds(snapshot.feeds);
    // A stub stands in for a parent that is not there, so it is not an agent to link.
    return snapshot.agents.filter((row) => row.isParentStub !== true && row.isOrphanedParent !== true).map((row) => ({
      name: row.name,
      machine: machines.get(row.machine) ?? row.machine,
      href: pageOf(row),
      state: statusWord(row).word,
      doing: doingOf(row, lanes.get(row) ?? []),
      open: (href: string) => router.history.push(href),
    }));
  }, [router, snapshot]);
  return <LiveAgentsProvider agents={agents}>{children}</LiveAgentsProvider>;
}
