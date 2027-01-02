import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { GROK_ACCOUNT_NAME, PAID_KEY_PREFIX, PROVIDER_KEYS_REASON_TEXT, requestProviderKeys, type ProviderKeysResult, deleteLaneTemplate, LaneTemplateError, renameLaneTemplate, requestLaneTemplates, requestProviderAccounts, requestRecentLaneHistory, saveLaneTemplate, type ProviderAccountsResult, type SavedLaneTemplate } from "@cairn/contract";

import {
  useSpawnRecord,
  useSpawnTransport,
  clearStoredSpawnDraft,
  handoverDeparted,
  recentLanesRefreshKey,
  spawnDestination,
  spawnDraftFromDeepLink,
  type SpawnDraft,
} from "../../features/spawn/index.ts";
import {
  applyFeeds,
  dropUnreachable,
  FleetCount,
  FleetRail,
  TerminalGroup,
  newGroupMenuItem,
  useNewGroupClosesWithPage,
  preSessionNavigator,
  RailResizeHandle,
  useFleetSnapshot,
  useFleetUiStore,
  useRailGroups,
  useRailWidthControls,
} from "../../features/fleet/index.ts";
import { pinnedMachineNames, providerKeysQueryKey, reasonText } from "../../features/settings/index.ts";
import { MachineFeedsStrip } from "../../shared/index.ts";
import { recentLanesView, type PaidKeyKind } from "../../features/spawn/state.ts";
import { SpawnForm } from "../../features/spawn/components/SpawnForm.js";
import { TerminalForm } from "../../features/spawn/components/TerminalForm.js";
import { SpawnChoice } from "../../features/spawn/components/SpawnChoice.js";
import { Shell } from "../layout/Shell.tsx";
import { isPersonContext, personNeeded, useOptionalAuth, type AuthContext } from "../auth.js";
import { RestartNotices } from "../../features/restart/components/RestartNotices.tsx";
import { stuckRailActions } from "./StuckRailActions.tsx";
import { railRowShell } from "./RailRowShell.tsx";
import { agentRouteSearch, type AgentSelection } from "../../shared/fleet/selection.js";

function QueryState({ message, error }: { message: string; error?: boolean }): React.JSX.Element {
  return (
    <section className="flex min-h-full items-center justify-center p-5" aria-label={error ? "Fleet error" : "Fleet loading"}>
      <p className={error ? "text-caution" : "text-ink-2"} role={error ? "alert" : "status"}>{message}</p>
    </section>
  );
}

/**
 * The paid keys that a start can name, and why they could not be read.
 * Exported for its test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function paidKeyChoices(read: ProviderAccountsResult | ProviderKeysResult | undefined, failed: boolean,
  kind: PaidKeyKind = "claude") {
  // Claude's keys are rows among its accounts. Codex's are names that no subscription request can reach.
  const rows = read?.status === "paid" ? read.names.map((name) => ({ name, switchedOn: false }))
    : read?.status !== "available" || !("accounts" in read) ? undefined : read.accounts.flatMap(({ paidKey, displayLabel }) =>
      paidKey === undefined || displayLabel === null ? [] : [{ name: displayLabel.slice(PAID_KEY_PREFIX.length), switchedOn: paidKey.switchedOn }]);
  const paidKeysUnread = failed ? "request refused" : read?.status === "unavailable" ? PAID_LISTS[kind].reasons[read.reason]! : null;
  // A switched-on key is in the rotation, so a start on the subscriptions can be billed to it.
  return { paidKeys: rows?.map(({ name }) => name), switchedOn: rows?.filter((row) => row.switchedOn).map(({ name }) => name), paidKeysUnread };
}

/** Which of Settings' lists holds the paid keys of which kind. Codex's is the query Settings makes itself. */
const PAID_LISTS: Record<PaidKeyKind, Readonly<{ queryKey: readonly string[]; reasons: Readonly<Record<string, string | null>>;
  read: (signal: AbortSignal) => Promise<ProviderAccountsResult | ProviderKeysResult> }>> = {
  claude: { queryKey: ["spawn", "claude-accounts"], reasons: reasonText,
    read: (signal) => requestProviderAccounts({ balancer: "claude", op: "list" }, signal) },
  codex: { queryKey: providerKeysQueryKey("codex"),
    // With no Gemini balancer there can be no paid OpenAI key, which is most machines: nothing to say.
    reasons: { ...PROVIDER_KEYS_REASON_TEXT, "not-configured": null, unsupported: "Gateway machine can't take a key" },
    read: (signal) => requestProviderKeys({ balancer: "codex", op: "list" }, signal) },
};

const GROK_MODELS_PATH = "/settings/grok-models";

type GrokModelsRead =
  | Readonly<{ status: "available"; models: readonly string[] }>
  | Readonly<{ status: "unavailable"; reason: string }>;

async function requestGrokModels(signal: AbortSignal): Promise<GrokModelsRead> {
  const response = await fetch(GROK_MODELS_PATH, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    cache: "no-store", mode: "same-origin", redirect: "error", signal,
  });
  if (!response.ok) throw new Error(`Grok models request failed (${response.status})`);
  const parsed: unknown = await response.json();
  if (parsed !== null && typeof parsed === "object" && "status" in parsed && parsed.status === "available"
    && "models" in parsed && Array.isArray(parsed.models) && parsed.models.every((item) => typeof item === "string")) {
    return { status: "available", models: parsed.models };
  }
  return { status: "unavailable", reason: "read-failed" };
}

/**
 * The list that Settings reads for the chosen kind, which only a signed-in operator is given.
 * Exported for its test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function usePaidKeys(auth: AuthContext | null) {
  const operator = isPersonContext(auth);
  const [kind, setKind] = useState<PaidKeyKind>();
  const list = PAID_LISTS[kind ?? "claude"];
  const read = useQuery({
    queryKey: list.queryKey,
    queryFn: ({ signal }) => list.read(signal),
    enabled: kind !== undefined && operator,
    retry: false,
    gcTime: 0,
  });
  const grokAccount = useQuery({
    queryKey: ["spawn", "grok-account"],
    queryFn: ({ signal }) => requestProviderAccounts({ balancer: "gemini", op: "list", account: GROK_ACCOUNT_NAME }, signal),
    enabled: kind === "codex" && operator,
    retry: false,
    gcTime: 0,
  });
  const grokReady = operator && kind === "codex" && grokAccount.data?.status === "grok" && grokAccount.data.accountState === "active";
  const grokModelsRead = useQuery({
    queryKey: ["spawn", "grok-models"],
    queryFn: ({ signal }) => requestGrokModels(signal),
    enabled: grokReady,
    retry: false,
    gcTime: 0,
  });
  const grokModels = grokReady && grokModelsRead.data?.status === "available" ? grokModelsRead.data.models : undefined;
  const grokModelsUnread = grokReady && (grokModelsRead.isError || grokModelsRead.data?.status === "unavailable");
  const choices = paidKeyChoices(operator ? read.data : undefined, operator && read.isError, kind);
  return { ...choices, grokReady, grokModels, grokModelsUnread, paidKeysUnread: operator ? choices.paidKeysUnread : personNeeded(auth), paidKeysKind: kind, readPaidKeys: setKind };
}

/** A start with something to say stays on the form until the person opens the agent. */
function useStayForCopyLine(spawned: Readonly<{ ownCopyLine?: string | undefined; orchestratorRole?: "not-set" | undefined; occurrenceId: string }> | undefined, canOpen: boolean) {
  const [openedAgent, setOpenedAgent] = useState<string>();
  const staysForLine = (spawned?.ownCopyLine !== undefined || spawned?.orchestratorRole !== undefined) && openedAgent !== spawned.occurrenceId;
  const onOpenAgent = staysForLine && canOpen ? () => setOpenedAgent(spawned.occurrenceId) : undefined;
  return { staysForLine, onOpenAgent };
}

export function SpawnPage(): React.JSX.Element {
  const navigate = useNavigate();
  const search = useSearch({ from: "/_authenticated/agents/new" });
  const auth = useOptionalAuth();
  const accessToken = auth?.accessSession ? undefined : auth?.token;
  const fleetQuery = useFleetSnapshot();
  const recentLanesKey = useMemo(
    () => recentLanesRefreshKey(fleetQuery.data?.agents ?? [], fleetQuery.data?.feeds ?? []),
    [fleetQuery.data?.agents, fleetQuery.data?.feeds],
  );
  const recentLanesQuery = useQuery({
    queryKey: ["spawn", "recent-lanes", recentLanesKey],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => requestRecentLaneHistory({ accessToken, signal }),
    enabled: auth !== null,
    retry: false,
    gcTime: 0,
  });
  const templatesQuery = useQuery({
    queryKey: ["spawn", "lane-templates"],
    queryFn: ({ signal }) => requestLaneTemplates({ accessToken, signal }),
    enabled: auth !== null,
    retry: false,
    gcTime: 0,
  });
  const { paidKeys, switchedOn, grokReady, grokModels, grokModelsUnread, paidKeysUnread, paidKeysKind, readPaidKeys } = usePaidKeys(auth);
  const queryClient = useQueryClient();
  const saveTemplate = useMutation({
    mutationFn: (template: SavedLaneTemplate) => saveLaneTemplate({ accessToken, template }),
    onSuccess: (templates) => queryClient.setQueryData(["spawn", "lane-templates"], templates),
  });
  const editTemplate = useMutation({
    mutationFn: (edit: Readonly<{ id: string; to?: string }>) => edit.to === undefined
      ? deleteLaneTemplate({ accessToken, id: edit.id })
      : renameLaneTemplate({ accessToken, id: edit.id, to: edit.to }),
    onSuccess: (templates) => queryClient.setQueryData(["spawn", "lane-templates"], templates),
    // Another tab may have changed the list, so a refusal reads it again.
    onError: () => queryClient.invalidateQueries({ queryKey: ["spawn", "lane-templates"] }),
  });
  const spawnTransport = useSpawnTransport();
  const [choice, setChoice] = useState<"agent" | "terminal">("agent");
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const [requestId, setRequestId] = useState<string | null>(() => spawnTransport.store.activeRequestId);
  const pendingRecord = useSpawnRecord(requestId);

  const spawnedAgent = pendingRecord?.status === "acknowledged"
    ? pendingRecord.spawnedAgent
    : undefined;
  const destination = useMemo(
    () => spawnedAgent === undefined
      ? undefined
      : spawnDestination(fleetQuery.data, spawnedAgent),
    [fleetQuery.data, spawnedAgent],
  );
  const handoverIsDeparted = spawnedAgent !== undefined
    && handoverDeparted(fleetQuery.data, spawnedAgent);

  useEffect(() => {
    // A start that says why it has no copy was read as started, so a later close is no failed start.
    if (!handoverIsDeparted || requestId === null || spawnedAgent?.ownCopyLine !== undefined || spawnedAgent?.orchestratorRole !== undefined) {
      return;
    }
    spawnTransport.store.markSpawnedAgentDeparted(
      requestId,
      "departed before a session arrived",
    );
  }, [handoverIsDeparted, requestId, spawnedAgent, spawnTransport.store]);

  const { staysForLine, onOpenAgent } = useStayForCopyLine(spawnedAgent, destination !== undefined);

  useEffect(() => {
    if (spawnedAgent === undefined) {
      return;
    }
    clearStoredSpawnDraft();
    if (staysForLine) return;
    if (destination?.kind === "pre-session") {
      void navigate({
        to: "/agents/on/$nodeId/$agentId",
        params: { nodeId: destination.nodeId, agentId: destination.agentId },
        search: {
          occurrence: destination.occurrenceId,
          ...(destination.cairnAgentId === undefined ? {} : { cairnAgent: destination.cairnAgentId }),
        },
        replace: true,
      });
      return;
    }
    if (destination === undefined) {
      return;
    }
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: destination.sessionId },
      replace: true,
    });
  }, [destination, navigate, spawnedAgent, staysForLine]);

  const initialDraft = useMemo<Partial<SpawnDraft>>(
    () => spawnDraftFromDeepLink({
      machine: search.machine,
      parent: search.parent,
      parentMachine: search.parentMachine,
    }),
    [search.machine, search.parent, search.parentMachine],
  );

  if (fleetQuery.isPending) {
    return <Shell center={<QueryState message="Loading fleet state." />} />;
  }
  if (fleetQuery.isError) {
    return <Shell center={<QueryState error message="Fleet state is unavailable." />} />;
  }

  const snapshot = fleetQuery.data;
  const visibleSnapshot = dropUnreachable(applyFeeds(snapshot));
  const navigateToAgent = (selection: AgentSelection): void => {
    void navigate({
      to: "/agents/$sessionId",
      params: { sessionId: selection.sessionId },
      search: agentRouteSearch(selection),
    });
  };

  return (
    <Shell
      railHandle={<RailResizeHandle {...railWidthControls} />}
      railWidth={railWidthControls.width}
      headerContent={(
        <>
          <FleetCount rows={visibleSnapshot.agents} machineFeeds={visibleSnapshot.feeds} />
          <span className="text-step--1 text-ink-3">{choice === "agent" ? "spawn agent" : "open terminal"}</span>
        </>
      )}
      menuItems={[newGroupMenuItem(railGroups.snapshot, "rail")]}
      rail={(
        <FleetRail
          expandedGroupIds={expandedGroupIds}
          machineFeeds={visibleSnapshot.feeds}
          railWidth={railWidthControls.width}
          onAgentSelect={navigateToAgent}
          onPreSessionSelect={preSessionNavigator((target) => void navigate(target))}
          onGroupToggle={(groupId) => toggleGroup(groupId)}
          rows={visibleSnapshot.agents}
          renderStuckActions={stuckRailActions(visibleSnapshot.feeds)}
          renderRowShell={railRowShell(visibleSnapshot.feeds, visibleSnapshot.agents)}
          terminals={<TerminalGroup feeds={visibleSnapshot.feeds} />}
          railNotices={<RestartNotices rows={visibleSnapshot.agents} />}
          railGroups={railGroups}
          pinnedMachines={pinnedMachineNames(visibleSnapshot.feeds)}
        />
      )}
      center={(
        <SpawnChoice
          value={choice}
          onChange={setChoice}
          terminal={<TerminalForm snapshot={visibleSnapshot} />}
          agent={(
            <SpawnForm
              snapshot={visibleSnapshot}
              initialDraft={initialDraft}
              pendingRecord={pendingRecord}
              recentLanes={auth === null ? undefined : recentLanesView(recentLanesQuery)}
              templates={auth === null ? undefined : {
                templates: templatesQuery.data,
                isLoading: templatesQuery.isPending,
                isError: templatesQuery.isError,
                isSaving: saveTemplate.isPending,
                saveError: saveTemplate.isError ? "Could not save" : null,
                editError: !editTemplate.isError ? null
                  : editTemplate.variables.to === undefined ? "Could not delete"
                    : editTemplate.error instanceof LaneTemplateError ? editTemplate.error.message : "Could not rename",
                onRename: (id, to) => editTemplate.mutate({ id, to }),
                onDelete: (id) => editTemplate.mutate({ id }),
              }}
              paidKeys={paidKeys}
              paidKeysKind={paidKeysKind}
              paidKeysSwitchedOn={switchedOn}
              grokReady={grokReady}
              grokModels={grokModels}
              grokModelsUnread={grokModelsUnread}
              paidKeysUnread={paidKeysUnread}
              onPaidKindChosen={readPaidKeys}
              onOpenAgent={onOpenAgent}
              onSaveTemplate={auth === null ? undefined : (template) => saveTemplate.mutate(template)}
              onSubmit={(draft, previousRequestId) => {
                const nextRequestId = spawnTransport.spawnAgent(draft, previousRequestId);
                if (nextRequestId !== null) setRequestId(nextRequestId);
              }}
              onDiscard={(discardedRequestId) => {
                if (spawnTransport.store.discardPreview(discardedRequestId)) setRequestId(null);
              }}
            />
          )}
        />
      )}
      bottomStrip={<MachineFeedsStrip feeds={visibleSnapshot.feeds} />}
    />
  );
}
