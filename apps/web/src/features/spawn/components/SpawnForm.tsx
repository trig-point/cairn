import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { GROK_MODELS, ORCHESTRATOR_NOT_SET, grokModelLimits, isGrokAccount, oneShotRefusal, type GrokModelId, type RecentClosedLane, type RecentLaneHistory, type SavedLaneTemplate } from "@cairn/contract";
import { isLaneTicketKey } from "@cairn/contract/fleet";

import { applyAgentNameInput, committedAgentName } from "../../../shared/agentNameInput.ts";
import type { FleetSnapshot, MachineFeed } from "../../../shared/fleet/model.js";
import {
  machineSupportsDirectoryListing,
  missingDirectoryCapability,
  missingSpawnCapability,
} from "../capabilities.ts";
import {
  clearStoredSpawnDraft,
  draftFromRecentLane,
  draftWithoutResume,
  resumesAtSessionSettings,
  draftFromTemplate,
  orchestratorRefusal,
  startsOrchestrator,
  withSavedPaidKey,
  isPaidKeyKind,
  type PaidKeyKind,
  templateFromDraft,
  emptySpawnDraft,
  listSpawnMachineOptions,
  listSpawnParentOptions,
  readStoredSpawnDraft,
  recentFolderChoices,
  resolveSpawnParentNode,
  spawnParentOptionValue,
  updateSpawnDraft,
  writeSpawnDraft,
  type SpawnDraft,
  type SpawnDraftField,
  type SpawnMachineOption,
  type SpawnParentOption,
  type SpawnRecord,
} from "../state.js";
import { bypassAvailability, spawnSubmitStep, type BypassAvailability } from "../bypass.ts";
import { availableAgentKinds, effortOptionsForKind, followsModelCatalog, grokModelChoices, knownModelsForKind, reachableFeeds, usesGeminiModelEffort, withModelEffort } from "../launchOptions.ts";
import { launchRouteView, offeredLaunchRoute, type LaunchRouteView, type RouteLine } from "../launchRoute.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { WorkingDirectoryPicker } from "./WorkingDirectoryPicker.tsx";
import { PaidKeyField } from "./PaidKeyField.tsx";
import { usePastConversations } from "../directory.ts";
import { isSessionListKind, machineListsSessions, savedChoiceReading } from "../pastConversations.ts";
import { PastConversationsSelect } from "./PastConversationsSelect.tsx";
import { RecentlyClosedLanes } from "./RecentlyClosedLanes.tsx";
import { SavedLaneTemplates, type SavedLaneTemplatesProps } from "./SavedLaneTemplates.tsx";
import {
  spawnAcknowledgedNotice,
  spawnDeliveredNotice,
  spawnErrorNotice,
  spawnPendingNotice,
  spawnStartUnconfirmedNotice,
  spawnStartedState,
  spawnStartingNotice,
  spawnTrustNotice,
} from "../statusCopy.js";

const orchestratorMark = "\u25c6";


/** The row's own text carries its refusal, because a native option has nowhere else to put it. */
function parentOptionText(parentOption: SpawnParentOption): string {
  const named = parentOption.isOrchestrator
    ? `${orchestratorMark} ${parentOption.label}`
    : parentOption.label;
  return parentOption.unlinkableReason === undefined
    ? named
    : `${named}: ${parentOption.unlinkableReason}`;
}

export interface SpawnFormProps {
  readonly snapshot: FleetSnapshot;
  readonly initialDraft?: Partial<SpawnDraft>;
  readonly pendingRecord?: SpawnRecord | undefined;
  readonly recentLanes?: Readonly<{ lanes: readonly RecentClosedLane[] | undefined; folders?: RecentLaneHistory["folders"]; isLoading: boolean; isError: boolean }> | undefined;
  readonly templates?: SavedLaneTemplatesProps | undefined;
  readonly onSubmit?: (draft: SpawnDraft, previousRequestId?: string) => void;
  readonly onDiscard?: (requestId: string) => void;
  readonly onSaveTemplate?: ((template: SavedLaneTemplate) => void) | undefined;
  /** The paid keys in Settings of the chosen kind; empty where the page cannot read them. */
  readonly paidKeys?: readonly string[] | undefined;
  readonly paidKeysUnread?: string | null | undefined;
  /** The kind the names, the unread line and the switched-on keys were read for. */
  readonly paidKeysKind?: PaidKeyKind | undefined;
  /** The paid keys in the rotation, which a start on the subscriptions can be billed to. */
  readonly paidKeysSwitchedOn?: readonly string[] | undefined;
  /** True only while the Grok account is active on the gateway. */
  readonly grokReady?: boolean | undefined;
  /** The Grok model IDs the balancer currently lists for the Grok account. */
  readonly grokModels?: readonly string[] | undefined;
  /** True when reading the Grok account's model list failed. */
  readonly grokModelsUnread?: boolean | undefined;
  /** Called with a chosen kind that has paid keys, so that its list is read. */
  readonly onPaidKindChosen?: ((kind: PaidKeyKind) => void) | undefined;
  /** Opens the started agent, where the page stayed to show why it has no copy. */
  readonly onOpenAgent?: (() => void) | undefined;
}

function fieldError(record: SpawnRecord | undefined, fieldName: SpawnDraftField): string | null {
  if (record?.status !== "failed" || (record.errorCode !== "validation-failed" && record.errorCode !== "ticket-waits")) {
    return null;
  }
  return record.errorFieldPath === fieldName
    ? record.errorMessage ?? "The sidecar rejected this field."
    : null;
}

/** The wire names the payload field; the form names the control, so the two are bridged here. */
function parentError(record: SpawnRecord | undefined): string | null {
  if (record?.status !== "failed" || record.errorCode !== "validation-failed") {
    return null;
  }
  return record.errorFieldPath === "parentAgentId"
    ? record.errorMessage ?? "The sidecar rejected this parent."
    : null;
}

function bypassError(record: SpawnRecord | undefined): string | null {
  if (record?.status !== "failed" || record.errorCode !== "validation-failed") {
    return null;
  }
  return record.errorFieldPath === "permissionMode" ? record.errorMessage ?? "Bypass was refused." : null;
}

/** Each running conversation on the machine, by session id, named as the rail names its agent. */
function openSessionsOn(snapshot: FleetSnapshot, machine: string): ReadonlyMap<string, string> {
  return new Map(snapshot.agents.flatMap((agent) => (
    agent.machine === machine && agent.sessionId !== null ? [[agent.sessionId, agent.name] as const] : []
  )));
}

function normalizedSpawnDraft(draft: SpawnDraft): SpawnDraft {
  return {
    machine: draft.machine.trim(),
    name: draft.name.trim(),
    kind: draft.kind.trim(),
    workingDirectory: draft.workingDirectory.trim(),
    parentAgentId: draft.parentAgentId,
    parentNodeId: draft.parentNodeId,
    model: draft.model.trim(),
    effort: draft.effort,
    ...(draft.bypass === true ? { bypass: true } : {}),
    ...(draft.oneShot === true ? { oneShot: true } : {}),
    ...(draft.orchestrator === true ? { orchestrator: true } : {}),
    ...(draft.numberTakenName === true ? { numberTakenName: true } : {}),
    ...(draft.resumeSessionId === undefined ? {} : { resumeSessionId: draft.resumeSessionId }),
    ...(draft.paidKey === undefined ? {} : { paidKey: draft.paidKey }),
    ...(ticketKey(draft.ticket) === "" ? {} : { ticket: ticketKey(draft.ticket) }),
  };
}

/** A box checked while the machine still allowed it is refused here, never sent unchecked. */
function bypassSubmitRefusal(draft: SpawnDraft, bypass: BypassAvailability): string | null {
  return draft.bypass === true && !bypass.available ? `Bypass: ${bypass.reason}` : null;
}

function oneShotSubmitRefusal(draft: SpawnDraft): string | null {
  if (draft.oneShot !== true) return null;
  return oneShotRefusal({ kind: draft.kind, name: draft.name.trim(), hasParent: draft.parentAgentId !== null }) ?? null;
}

function ParentField({ value, parentOptions, isPending, record, onChange }: Readonly<{
  value: string; parentOptions: ReturnType<typeof listSpawnParentOptions>; isPending: boolean;
  record: SpawnRecord | undefined; onChange: (value: string | null) => void;
}>): React.JSX.Element {
  return (
    <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-parent">
      parent (optional)
      <select
        data-walk="spawn-parent"
        id="spawn-parent"
        className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={value}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value || null)}
        disabled={isPending || parentOptions.length === 0}
      >
        <option value="">none</option>
        {parentOptions.map((parentOption) => (
          <option
            key={parentOption.value}
            value={parentOption.value}
            disabled={!parentOption.isLinkable}
            // The mark is for the eye; the accessible name stays the agent and its machine.
            aria-label={parentOption.label}
          >
            {parentOptionText(parentOption)}
          </option>
        ))}
      </select>
      {parentOptions.length === 0 ? (
        <span className="text-step--1 text-ink-3">No agents are available as a parent yet.</span>
      ) : (
        <span className="text-step--1 text-ink-3">{orchestratorMark} orchestrator</span>
      )}
      {parentError(record) === null ? null : (
        <span className="text-step--1 text-caution" role="alert">{parentError(record)}</span>
      )}
      {parentOptions.some((parentOption) => !parentOption.isLinkable) ? (
        <span data-walk="spawn-parent-unlinkable" className="text-step--1 text-ink-3">
          A parent must be an orchestrator or sit under one. The rest are listed with the
          reason they cannot be chosen.
        </span>
      ) : null}
    </label>
  );
}

function RoleField({ chosen, refusal, isPending, onChange }: Readonly<{
  chosen: boolean; refusal: string | undefined; isPending: boolean; onChange: (orchestrator: boolean) => void;
}>): React.JSX.Element {
  return (
    <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-role">
      role
      <select data-walk="spawn-role" id="spawn-role" className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={chosen ? "orchestrator" : "lane"} disabled={isPending || refusal !== undefined}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value === "orchestrator")}>
        <option value="lane">Lane</option>
        <option value="orchestrator">Orchestrator</option>
      </select>
      {refusal === undefined ? null : <span className="text-step--1 text-ink-3">{refusal}</span>}
    </label>
  );
}

const spawnSectionClass = (hasSideColumn: boolean): string => hasSideColumn
  ? "mx-auto grid w-full max-w-5xl grid-cols-[minmax(0,1fr)] items-start gap-6 p-5 sm:p-8 lg:grid-cols-[minmax(0,48rem)_minmax(16rem,20rem)]"
  : "mx-auto flex w-full max-w-3xl flex-col gap-5 p-5 sm:p-8";

function SpawnSideColumn({ templates, recentLanes, disabled, onSelect, onStartTemplate, onSaveTemplate }: Readonly<{
  templates: SpawnFormProps["templates"]; recentLanes: SpawnFormProps["recentLanes"]; disabled: boolean; onSelect: (lane: RecentClosedLane) => void;
  onStartTemplate: (template: SavedLaneTemplate) => void; onSaveTemplate: ((id: string) => void) | undefined;
}>): React.JSX.Element | null {
  if (templates === undefined && recentLanes === undefined) return null;
  return (
    <div className="grid min-w-0 content-start gap-4">
      {templates === undefined ? null : <SavedLaneTemplates {...templates} disabled={disabled} onStart={onStartTemplate} onSave={onSaveTemplate} />}
      {recentLanes === undefined ? null : <RecentlyClosedLanes {...recentLanes} disabled={disabled} onSelect={onSelect} />}
    </div>
  );
}

function ResumeReadout({ sessionId, disabled, onClear }: Readonly<{
  sessionId: string | undefined; disabled: boolean; onClear: () => void;
}>): React.JSX.Element | null {
  return sessionId === undefined ? null : (
    <div className="flex items-center justify-between gap-2 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-ink-2" data-walk="spawn-resume-readout">
      <span>Resuming session {sessionId.slice(0, 8)}</span>
      <button className="button-quiet" type="button" disabled={disabled} onClick={onClear}>Clear</button>
    </div>
  );
}

export function BypassField({ checked, availability, isPending, refusal, onChange }: Readonly<{
  checked: boolean;
  availability: BypassAvailability;
  isPending: boolean;
  refusal: string | null;
  onChange: (checked: boolean) => void;
}>): React.JSX.Element {
  return (
    <>
      <label className="flex items-center gap-2 text-step--1 text-ink-2 pointer-coarse:min-h-[44px]" htmlFor="spawn-bypass">
        <input
          data-walk="spawn-bypass"
          id="spawn-bypass"
          type="checkbox"
          checked={checked && availability.available}
          onChange={(changeEvent) => onChange(changeEvent.currentTarget.checked)}
          disabled={isPending || !availability.available}
        />
        Bypass permissions
        {availability.available ? null : <span className="text-ink-3">({availability.reason})</span>}
      </label>
      {refusal === null ? null : (
        <span className="text-step--1 text-caution" role="alert">{refusal}</span>
      )}
    </>
  );
}

/** A box that cannot work is shut with its reason; a checked one stays open so it can be cleared. */
function OneShotField({ checked, refusal, isPending, error, onChange }: Readonly<{
  checked: boolean;
  refusal: string | undefined;
  isPending: boolean;
  error: string | null;
  onChange: (checked: boolean) => void;
}>): React.JSX.Element {
  return (
    <>
      <label className="flex items-center gap-2 text-step--1 text-ink-2 pointer-coarse:min-h-[44px]" htmlFor="spawn-one-shot">
        <input
          data-walk="spawn-one-shot"
          id="spawn-one-shot"
          type="checkbox"
          checked={checked}
          onChange={(changeEvent) => onChange(changeEvent.currentTarget.checked)}
          disabled={isPending || (!checked && refusal !== undefined)}
        />
        Close after its report
        {refusal === undefined ? null : <span className="text-ink-3">({refusal})</span>}
      </label>
      {error === null ? null : <span className="text-step--1 text-caution" role="alert">{error}</span>}
    </>
  );
}

function GrokModelSelect({ model, models, unread, disabled, onChange }: Readonly<{
  model: string; models: readonly string[] | undefined; unread: boolean; disabled: boolean; onChange: (value: string) => void;
}>): React.JSX.Element {
  const choices = grokModelChoices(models);
  const selected = choices.includes(model as GrokModelId) ? model : "";
  const untried = selected !== "" && !GROK_MODELS[selected as GrokModelId].answeredOnRealAccount;
  const placeholder = unread ? "Model list unavailable"
    : models === undefined ? "Loading models..." : choices.length === 0 ? "No Grok models listed" : "Choose a model";
  return (
    <>
      <select
        data-walk="spawn-model"
        id="spawn-model"
        className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={selected}
        onChange={(changeEvent) => onChange(changeEvent.currentTarget.value)}
        disabled={disabled || choices.length === 0}
      >
        <option value="">{placeholder}</option>
        {choices.map((modelId) => (
          <option key={modelId} value={modelId}>
            {GROK_MODELS[modelId].answeredOnRealAccount ? modelId : `${modelId} (Not tried yet)`}
          </option>
        ))}
      </select>
      {unread ? (
        <span className="text-step--1 text-caution" role="status">The Grok account&apos;s model list could not be read.</span>
      ) : untried ? (
        <span className="text-step--1 text-ink-3" role="status">Not tried yet</span>
      ) : null}
    </>
  );
}

function effortPlaceholderText({ grok, grokDefault, usesModelEffort, effortLeftToAgent, emptyOptions, unsetLabel }: Readonly<{
  grok: boolean; grokDefault: string | undefined; usesModelEffort: boolean; effortLeftToAgent: boolean; emptyOptions: boolean; unsetLabel: string;
}>): string {
  if (grok) return grokDefault === undefined ? "choose a model first" : `Default (${grokDefault})`;
  if (usesModelEffort) return "set by model";
  if (effortLeftToAgent) return "Agent decides";
  return emptyOptions ? "choose a type first" : unsetLabel;
}

export function ModelAndEffortFields({ kind, draft, machineFeed, effortFeeds, paidKey, grokModels, grokModelsUnread = false, disabled, onChange }: Readonly<{
  kind: string;
  draft: Pick<SpawnDraft, "model" | "effort" | "resumeSessionId">;
  machineFeed: MachineFeed | undefined;
  /** Given on Automatic, where more than one machine may take the start. */
  effortFeeds?: readonly MachineFeed[];
  paidKey?: string | undefined;
  grokModels?: readonly string[] | undefined;
  grokModelsUnread?: boolean | undefined;
  disabled: boolean;
  onChange: (fieldName: "model" | "effort", value: string) => void;
}>): React.JSX.Element {
  const model = draft.model.trim();
  const grok = kind === "codex" && isGrokAccount(paidKey);
  const feeds = effortFeeds ?? machineFeed;
  const effortOptions = effortOptionsForKind(kind, model, feeds, draft.resumeSessionId !== undefined, paidKey);
  const resuming = draft.resumeSessionId !== undefined && resumesAtSessionSettings(kind);
  const unsetLabel = resuming ? "Use session setting" : "the harness default";
  const effortPlaceholder = effortPlaceholderText({
    grok, grokDefault: grok ? grokModelLimits(model)?.defaultLevel : undefined,
    usesModelEffort: usesGeminiModelEffort(kind, model),
    effortLeftToAgent: !grok && followsModelCatalog(kind, model, feeds, draft.resumeSessionId !== undefined),
    emptyOptions: effortOptions.length === 0, unsetLabel,
  });
  return (
    <>
      <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-model">
        {grok ? "model" : "model (optional)"}
        {grok ? (
          <GrokModelSelect model={model} models={grokModels} unread={grokModelsUnread} disabled={disabled}
            onChange={(value) => onChange("model", value)} />
        ) : (
          <>
            <input
              data-walk="spawn-model"
              id="spawn-model"
              list="spawn-model-options"
              placeholder={unsetLabel}
              className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
              value={draft.model}
              onChange={(changeEvent) => onChange("model", changeEvent.currentTarget.value)}
              disabled={disabled}
            />
            <datalist id="spawn-model-options">
              {knownModelsForKind(kind, kind === "gemini" ? feeds : machineFeed).map((modelName) => (
                <option key={modelName} value={modelName} />
              ))}
            </datalist>
          </>
        )}
      </label>

      <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-effort">
        effort (optional)
        <select
          data-walk="spawn-effort"
          id="spawn-effort"
          className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
          value={(effortOptions as readonly string[]).includes(draft.effort) ? draft.effort : ""}
          onChange={(changeEvent) => onChange("effort", changeEvent.currentTarget.value)}
          disabled={disabled || effortOptions.length === 0}
        >
          <option value="">{effortPlaceholder}</option>
          {effortOptions.map((effortLevel) => (
            <option key={effortLevel} value={effortLevel}>{effortLevel}</option>
          ))}
        </select>
      </label>
    </>
  );
}

export function BypassConfirmation({ draft, onConfirm, onCancel }: Readonly<{
  draft: Pick<SpawnDraft, "name" | "machine">;
  onConfirm: () => void;
  onCancel: () => void;
}>): React.JSX.Element {
  return (
    <div
      data-walk="spawn-bypass-confirm"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="spawn-bypass-confirm-title"
      className="grid gap-3 border border-caution bg-bg-sunk px-4 py-3"
    >
      <p id="spawn-bypass-confirm-title" className="m-0 text-step-0 text-ink">
        Start {draft.name} on {draft.machine} with no permission prompts?
      </p>
      <div className="flex gap-2">
        <ConfirmButton key={`${draft.name} ${draft.machine}`} data-walk="spawn-bypass-confirm-start" className="button-primary" onConfirm={onConfirm}>
          Start in bypass
        </ConfirmButton>
        <button className="button-quiet" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function machineSelectionError(selectedMachineOption: SpawnMachineOption | undefined): string | null {
  if (selectedMachineOption === undefined) {
    return "The selected machine is not in the current fleet snapshot. Nothing was created.";
  }
  if (selectedMachineOption.feed === undefined) {
    return "The selected machine has no feed status yet. Nothing was created.";
  }
  if (selectedMachineOption.feed.feed !== "live") {
    return `The selected machine feed is ${selectedMachineOption.feed.feed}. Nothing was created.`;
  }
  const unavailableReason = missingSpawnCapability(selectedMachineOption.feed)
    ?? missingDirectoryCapability(selectedMachineOption.feed);
  if (unavailableReason !== null) {
    return `${unavailableReason} Nothing was created.`;
  }
  return null;
}

function AgentKindPresenceNotice({
  selectedMachineOption,
}: {
  selectedMachineOption: SpawnMachineOption | undefined;
}): React.JSX.Element | null {
  if (selectedMachineOption?.feed?.feed !== "live" || availableAgentKinds(selectedMachineOption.feed).length > 0) return null;
  return <span role="status">{selectedMachineOption.feed.agentCliPresence === undefined
    ? "Agent CLI availability is not reported." : "No agent CLI is installed."}</span>;
}

function MachineFeedSelectionNotice({
  selectedMachineOption,
}: {
  selectedMachineOption: SpawnMachineOption | undefined;
}): React.JSX.Element | null {
  if (selectedMachineOption === undefined) {
    return null;
  }
  if (selectedMachineOption.feed === undefined) {
    return (
      <span className="text-step--1 text-caution" role="status">
        {selectedMachineOption.machine} has no feed status yet; it is listed for visibility but cannot be selected.
      </span>
    );
  }
  if (selectedMachineOption.feed.feed === "live") {
    const unavailableReason = missingSpawnCapability(selectedMachineOption.feed);
    if (unavailableReason !== null) {
      return (
        <span className="text-step--1 text-caution" role="status">
          {unavailableReason}
        </span>
      );
    }
    return null;
  }
  return (
    <span className="text-step--1 text-caution" role="status">
      {selectedMachineOption.feed.machineName ?? selectedMachineOption.feed.machine} is {selectedMachineOption.feed.feed}.
    </span>
  );
}

function MachineFeedSubmissionCaveat({
  selectedMachineOption,
}: {
  selectedMachineOption: SpawnMachineOption | undefined;
}): React.JSX.Element | null {
  if (selectedMachineOption === undefined) {
    return null;
  }
  if (selectedMachineOption.feed === undefined) {
    return (
      <p className="m-0 text-step--1 text-caution" role="status">
        The chosen machine has no feed status yet. Nothing will be created until its feed is live.
      </p>
    );
  }
  if (selectedMachineOption.feed.feed === "live") {
    return null;
  }
  return (
    <p className="m-0 text-step--1 text-caution" role="status">
      The chosen machine dropped between selection and submission. Nothing will be created until its feed is live.
    </p>
  );
}

function RouteLineTerm({ label, line }: { label: string; line: RouteLine }): React.JSX.Element {
  return <dt className="cursor-help text-ink-3 underline decoration-dotted" title={line.detail}>{label}</dt>;
}

function LaunchRouteNotice({ view }: { view: LaunchRouteView | null }): React.JSX.Element | null {
  if (view === null) {
    return null;
  }
  const routeTone = view.routeState === "unusable" || view.routeState === "unknown" ? "text-caution" : "text-ink";
  return (
    <section
      data-walk="spawn-launch-route"
      data-route-state={view.routeState}
      className="border border-border bg-bg-sunk px-3 py-2 text-step--1 text-ink-2"
      aria-label="route and billing"
    >
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <RouteLineTerm label="Route" line={view.route} />
        <dd data-walk="spawn-launch-route-name" className={`m-0 ${routeTone}`}>{view.route.value}</dd>
        <RouteLineTerm label="Billing" line={view.billing} />
        <dd data-walk="spawn-launch-billing" className="m-0">{view.billing.value}</dd>
        {view.apiKey === null ? null : (
          <>
            <RouteLineTerm label="ANTHROPIC_API_KEY" line={view.apiKey} />
            <dd
              data-walk="spawn-launch-api-key"
              data-api-key-state={view.apiKey.state}
              className={view.apiKey.state === "not-set" ? "m-0" : "m-0 font-semibold text-caution"}
            >
              {view.apiKey.value}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

/**
 * Exported for the confirmation test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function PlacementActions({ record, snapshot, onSubmit, onDiscard }: {
  readonly record: SpawnRecord;
  readonly snapshot: FleetSnapshot;
  readonly onSubmit: SpawnFormProps["onSubmit"];
  readonly onDiscard: SpawnFormProps["onDiscard"];
}): React.JSX.Element {
  const offer = record.status === "confirm" ? record.offer : undefined;
  const offered = offer === undefined ? undefined : snapshot.feeds.find((feed) => feed.machine === offer.nodeId);
  const reusable = record.status === "reusable";
  const effortFeeds = reusable && record.kind === "codex"
    ? reachableFeeds(record.machine, listSpawnMachineOptions(snapshot), record.kind)
    : offered;
  const sends = record.kind === "codex" && (offer !== undefined || reusable)
    ? withModelEffort(record, effortFeeds)
    : record;
  const machine = offer?.nodeId ?? record.machine;
  const machineName = machine === "" ? "An eligible machine" : snapshot.feeds.find((feed) => feed.machine === machine)?.machineName ?? machine;
  return (
    <div className="grid gap-2 justify-items-start">
      {offer === undefined ? null : (
        <p className="m-0 text-step--1" role="status">Confirm the route on {machineName}.</p>
      )}
      {sends.effort === record.effort ? null : (
        <p className="m-0 text-step--1" role="status">{`${machineName} does not offer effort ${record.effort}. The agent decides.`}</p>
      )}
      {offer === undefined ? null : <LaunchRouteNotice view={offeredLaunchRoute(offer, offered)} />}
      <button className="button-primary" type="button" onClick={() => onSubmit?.(sends, record.requestId)}>
        {offer === undefined ? "Retry start" : "Confirm and start"}
      </button>
      {offer !== undefined || record.status === "reusable" ? (
        <button className="button-quiet" type="button" onClick={() => onDiscard?.(record.requestId)}>Edit request</button>
      ) : null}
    </div>
  );
}

/** The one thing to press next; none while the page stays, where "Open agent" above is it. */
function FormAction({ record, snapshot, onSubmit, onDiscard, bypassToConfirm, onConfirm, onCancel, label, disabled }: Readonly<{
  record: SpawnRecord | undefined; snapshot: FleetSnapshot; onSubmit: SpawnFormProps["onSubmit"]; onDiscard: SpawnFormProps["onDiscard"];
  bypassToConfirm: SpawnDraft | null; onConfirm: () => void; onCancel: () => void; label: string; disabled: boolean;
}>): React.JSX.Element | null {
  if (record?.status === "acknowledged" && startNoticeLines(record).length > 0) return null;
  if (hasPlacementAction(record)) return <PlacementActions record={record} snapshot={snapshot} onSubmit={onSubmit} onDiscard={onDiscard} />;
  if (bypassToConfirm !== null) return <BypassConfirmation draft={bypassToConfirm} onConfirm={onConfirm} onCancel={onCancel} />;
  return (
    <button data-walk="spawn-submit" className="button-primary justify-self-start" type="submit" disabled={disabled}>
      {label}
    </button>
  );
}

function hasPlacementAction(record: SpawnRecord | undefined): record is SpawnRecord & { startId: string } {
  return record?.startId !== undefined && (
    record.status === "confirm" || record.status === "reusable" || record.status === "unknown" || record.status === "start-unconfirmed"
  );
}

function spawnSubmitDetails(record: SpawnRecord | undefined): { label: string; retryArgs: [] | [string] } {
  switch (record?.status) {
    case "pending": return { label: "spawning", retryArgs: [] };
    case "failed": return { label: "Retry start", retryArgs: [record.requestId] };
    default: return { label: "spawn agent", retryArgs: [] };
  }
}

/** A key may be typed in small letters; the host takes capitals only. */
const ticketKey = (typed: string | undefined): string => typed?.trim().toUpperCase() ?? "";

const TICKET_REFUSAL = "Not a ticket key, such as ABC-123.";

function TicketField({ value = "", localError, record, onChange }: Readonly<{
  value: string | undefined; localError: string | null; record: SpawnRecord | undefined; onChange: (value: string) => void;
}>): React.JSX.Element {
  const [left, setLeft] = useState(false);
  const typed = ticketKey(value);
  const refusal = localError === TICKET_REFUSAL ? TICKET_REFUSAL : fieldError(record, "ticket");
  // A half-typed key is not an error yet.
  const shown = refusal ?? (left && typed !== "" && !isLaneTicketKey(typed) ? TICKET_REFUSAL : null);
  return (
    <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-ticket">
      ticket (optional)
      <input data-walk="spawn-ticket" id="spawn-ticket" className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
        value={value} autoComplete="off" spellCheck={false} aria-invalid={shown !== null}
        onBlur={() => setLeft(true)} onChange={(changeEvent) => { setLeft(false); onChange(changeEvent.currentTarget.value); }} />
      {shown === null ? null : <span className="text-step--1 text-caution" role="alert">{shown}</span>}
    </label>
  );
}

function grokSubmitRefusal(draft: SpawnDraft, grokModels: readonly string[] | undefined): string | null {
  if (draft.kind !== "codex" || !isGrokAccount(draft.paidKey) || draft.resumeSessionId !== undefined) return null;
  if (draft.model === "") return "Choose a model for the Grok account.";
  const limits = grokModelLimits(draft.model);
  if (limits === undefined) return "The Grok account does not support that model.";
  if (grokModels !== undefined && !grokModelChoices(grokModels).includes(draft.model as GrokModelId)) {
    return "The Grok account does not serve that model.";
  }
  if (draft.effort !== "" && !(limits.levels as readonly string[]).includes(draft.effort)) {
    return "That Grok model does not accept that reasoning effort.";
  }
  return null;
}

function prepareSpawnDraft(
  draft: SpawnDraft,
  snapshot: FleetSnapshot,
  machine: SpawnMachineOption | undefined,
  kindAvailable: boolean,
  bypass: BypassAvailability,
  grokModels?: readonly string[],
): SpawnDraft | string {
  const normalized = normalizedSpawnDraft(draft);
  if (normalized.name === "" || normalized.kind === "" || normalized.workingDirectory === "") {
    return "Enter a name, type, and working directory.";
  }
  const machineRefusal = normalized.machine === "" ? null : machineSelectionError(machine);
  if (machineRefusal !== null) return machineRefusal;
  if (!kindAvailable) return "Choose an installed agent type.";
  if (normalized.ticket !== undefined && !isLaneTicketKey(normalized.ticket)) return TICKET_REFUSAL;
  const refusal = bypassSubmitRefusal(normalized, bypass) ?? oneShotSubmitRefusal(normalized)
    ?? grokSubmitRefusal(normalized, grokModels)
    ?? launchRouteView(normalized.kind, machine?.feed, normalized.resumeSessionId)?.refusal ?? null;
  if (refusal !== null) return refusal;
  // An orchestrator's start sends no parent, so the one kept for a lane is not looked up.
  if (startsOrchestrator(normalized)) return normalized;
  const resolvedParent = resolveSpawnParentNode(normalized, snapshot);
  if (resolvedParent.kind === "ambiguous") {
    return `Parent agent ${resolvedParent.parentAgentId} is live on multiple machines (${resolvedParent.machines.join(", ")}). Choose one from the list.`;
  }
  return resolvedParent.draft;
}

/** A saved setup or recent lane holds no ticket, so the typed one goes with it. */
const withTicket = (next: SpawnDraft, ticket: string | undefined): SpawnDraft => ticket === undefined ? next : { ...next, ticket };

/** The ticket's field can be out of sight of the saved setup that was pressed. */
function showTicketRefusal(refusal: string | null): void {
  if (refusal === TICKET_REFUSAL && typeof document !== "undefined") document.getElementById("spawn-ticket")?.focus();
}

/** Runs the same checks as the spawn button; a refusal leaves the template in the form with its reason. */
function prepareTemplateStart(
  templateDraft: SpawnDraft,
  snapshot: FleetSnapshot,
  machineOptions: readonly SpawnMachineOption[],
): SpawnDraft | string {
  const machineOption = machineOptions.find((option) => option.machine === templateDraft.machine);
  const kinds = templateDraft.machine === ""
    ? machineOptions.flatMap(({ feed }) => availableAgentKinds(feed))
    : availableAgentKinds(machineOption?.feed);
  const kindAvailable = kinds.some((kind) => kind === templateDraft.kind);
  const prepared = prepareSpawnDraft(templateDraft, snapshot, machineOption, kindAvailable, bypassAvailability(machineOption?.feed));
  if (typeof prepared === "string" || templateDraft.machine === "") return prepared;
  return missingSpawnCapability(machineOption?.feed) ?? missingDirectoryCapability(machineOption?.feed) ?? prepared;
}

/**
 * Template clicks and saves; kept out of SpawnForm so its own branching stays readable.
 * Exported for the bypass confirmation test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function templateHandlers({ formLocked, draft, snapshot, machineOptions, onSubmit, onSaveTemplate, setLocalError, showDraft, confirmBypass }: Readonly<{
  formLocked: boolean; draft: SpawnDraft; snapshot: FleetSnapshot; machineOptions: readonly SpawnMachineOption[];
  onSubmit: SpawnFormProps["onSubmit"]; onSaveTemplate: SpawnFormProps["onSaveTemplate"];
  setLocalError: (error: string | null, reconnecting?: { machine: string; reason: string }) => void; showDraft: (templateDraft: SpawnDraft) => void;
  confirmBypass: (prepared: SpawnDraft) => void;
}>): Readonly<{ start: (template: SavedLaneTemplate) => void; save: ((id: string) => void) | undefined }> {
  const start = (template: SavedLaneTemplate): void => {
    if (formLocked) return;
    const filled = withTicket(draftFromTemplate(template), draft.ticket);
    const templateDraft = withModelEffort(filled, reachableFeeds(filled.machine, machineOptions, filled.kind));
    const prepared = prepareTemplateStart(templateDraft, snapshot, machineOptions);
    showDraft(templateDraft);
    const machineOption = machineOptions.find((option) => option.machine === templateDraft.machine);
    const reason = machineOption?.feed?.reason;
    setLocalError(typeof prepared === "string" ? prepared : null,
      reason !== undefined && prepared === machineSelectionError(machineOption) ? { machine: templateDraft.machine, reason } : undefined);
    showTicketRefusal(typeof prepared === "string" ? prepared : null);
    if (typeof prepared === "string") return;
    if (spawnSubmitStep(prepared, false) === "confirm") confirmBypass(prepared);
    else onSubmit?.(prepared);
  };
  const save = onSaveTemplate === undefined ? undefined : (id: string): void => {
    // A template never resumes, so it is checked as a new start.
    const template = templateFromDraft(id, withModelEffort(draftWithoutResume(draft), reachableFeeds(draft.machine, machineOptions, draft.kind)));
    setLocalError(template === undefined ? "Choose a type and working directory before saving." : null);
    if (template !== undefined) onSaveTemplate(template);
  };
  return { start, save };
}

function SpawnStatusNotices({
  pendingNotice,
  displayedError,
  acknowledgedNotice,
  startingNotice,
  trustNotice,
}: {
  pendingNotice: string | null;
  displayedError: string | null;
  acknowledgedNotice: string | null;
  startingNotice: string | null;
  trustNotice: string | null;
}): React.JSX.Element | null {
  const hasStatusNotice = pendingNotice !== null
    || displayedError !== null
    || acknowledgedNotice !== null
    || startingNotice !== null
    || trustNotice !== null;
  if (!hasStatusNotice) {
    return null;
  }
  return (
    <div className="sticky top-0 z-10 flex flex-col gap-2 bg-bg py-2">
      {pendingNotice === null ? null : (
        <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-caution" role="status">
          {pendingNotice}
        </p>
      )}
      {displayedError === null ? null : (
        <p className="m-0 border border-caution bg-bg-sunk px-3 py-2 text-step--1 text-caution" role="alert">
          {displayedError}
        </p>
      )}
      {acknowledgedNotice === null ? null : (
        <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-ok" role="status">
          {acknowledgedNotice}
        </p>
      )}
      {startingNotice === null ? null : (
        <p className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-caution" role="status">
          {startingNotice}
        </p>
      )}
      {trustNotice === null ? null : (
        <p
          data-walk="spawn-trust-notice"
          className="m-0 border border-border bg-bg-sunk px-3 py-2 text-step--1 text-ink-2"
          role="status"
        >
          {trustNotice}
        </p>
      )}
    </div>
  );
}

const ownCopyLineOf = (record: SpawnRecord | undefined): string | undefined =>
  record?.status === "acknowledged" ? record.spawnedAgent?.ownCopyLine : undefined;

/** What a started agent's page has to say before it is left. */
const startNoticeLines = (record: SpawnRecord | undefined): string[] =>
  [...(record?.status === "acknowledged" && record.roleNotSet === true ? [ORCHESTRATOR_NOT_SET] : []), ...(ownCopyLineOf(record) === undefined ? [] : [ownCopyLineOf(record)!])];

/** A start under way, one waiting for an answer, and one whose page stays with "Open agent" take no edits. */
function isFormLocked(record: SpawnRecord | undefined): boolean {
  return record?.status === "pending" || hasPlacementAction(record) || (record?.status === "acknowledged" && startNoticeLines(record).length > 0);
}

function OwnCopyNotice({ record, onOpenAgent }: Readonly<{ record: SpawnRecord | undefined; onOpenAgent: (() => void) | undefined }>): React.JSX.Element | null {
  const lines = startNoticeLines(record);
  if (lines.length === 0) return null;
  return (
    <div className="grid justify-items-start gap-2 border border-border bg-bg-sunk px-3 py-2">
      {lines.map((line) => <p key={line} className="m-0 text-step--1 text-caution" role="status">{line}</p>)}
      {onOpenAgent === undefined ? null : <button className="button-quiet" type="button" onClick={onOpenAgent}>Open agent</button>}
    </div>
  );
}

function spawnNotices(record: SpawnRecord | undefined, snapshot: FleetSnapshot, localError: string | null) {
  const spawnedAgent = record?.spawnedAgent;
  const liveSpawnedAgent = spawnedAgent === undefined
    ? undefined
    : snapshot.agents.find((agent) => (
        agent.machine === spawnedAgent.nodeId
        && agent.id === spawnedAgent.agentId
        && agent.occurrenceId === spawnedAgent.occurrenceId
      ));
  const startedState = record === undefined
    ? undefined
    : spawnStartedState(record, liveSpawnedAgent);
  const startingNotice = record === undefined
    ? null
    : spawnStartUnconfirmedNotice(record) ?? spawnStartingNotice(record, startedState);
  const recordError = record?.status === "failed" || record?.status === "unknown" || record?.status === "reusable"
    ? spawnErrorNotice(record) : null;
  return {
    // The ticket's refusal is said at its field, not a second time above the form.
    displayedError: localError === TICKET_REFUSAL || (localError === null && record?.errorCode === "ticket-waits" && fieldError(record, "ticket") !== null)
      ? null : localError ?? recordError,
    pendingNotice: record?.status === "pending" ? spawnDeliveredNotice(record) ?? spawnPendingNotice(record.status) : null,
    acknowledgedNotice: record?.status === "acknowledged" && startingNotice === null
      ? spawnAcknowledgedNotice(record.status, startedState) : null,
    startingNotice,
    trustNotice: record === undefined ? null : spawnTrustNotice(record),
  };
}

/** Shown for the kinds that have paid keys. A held start and a listed resume have their key already; only a listed row can say its record is unreadable. */
function AccountField({ kind, held, saved, listKind, paidKeys, switchedOn, grokReady, unread, value, disabled, onChange }: Readonly<{
  kind: string;
  held: boolean;
  saved: Readonly<{ paidRecord?: unknown }> | undefined;
  listKind: PaidKeyKind | undefined;
}> & Pick<Parameters<typeof PaidKeyField>[0], "paidKeys" | "switchedOn" | "grokReady" | "unread" | "value" | "disabled" | "onChange">): React.JSX.Element | null {
  if (!isPaidKeyKind(kind)) return null;
  // Another kind's list is one not read yet: the page changes its query a drawing after the kind changes.
  return (
    <PaidKeyField {...listKind === kind ? { paidKeys, switchedOn, grokReady, unread } : { paidKeys: [], grokReady: false, unread: null }} value={value} disabled={disabled} onChange={onChange}
      locked={held || saved !== undefined} recordUnreadable={!held && saved?.paidRecord !== undefined} />
  );
}

/** A resume's record holds its row's key, which is not the person's choice and stays out of the draft. */
function draftOfRecord(record: SpawnRecord): SpawnDraft {
  if (record.resumeSessionId === undefined) return record;
  const { paidKey, ...draft } = record;
  void paidKey;
  return draft;
}

/** The resumed conversation's row in the list that the picker reads. */
function useResumedSession({ machine, kind, workingDirectory, resumeSessionId }: SpawnDraft) {
  const state = usePastConversations(machine, isSessionListKind(kind) ? kind : "claude", workingDirectory.trim());
  return { state, saved: state?.kind === "listed" ? state.listing.entries.find((entry) => entry.sessionId === resumeSessionId) : undefined };
}

export function SpawnForm({
  snapshot,
  initialDraft = {},
  pendingRecord,
  recentLanes,
  templates,
  onSubmit,
  onDiscard,
  onSaveTemplate,
  paidKeys = [],
  paidKeysUnread = null,
  paidKeysKind,
  paidKeysSwitchedOn,
  grokReady = false,
  grokModels,
  grokModelsUnread = false,
  onPaidKindChosen,
  onOpenAgent,
}: SpawnFormProps): React.JSX.Element {
  const [draft, setDraft] = useState<SpawnDraft>(() => ({
    ...emptySpawnDraft,
    ...readStoredSpawnDraft(),
    ...(pendingRecord === undefined ? initialDraft : draftOfRecord(pendingRecord)),
  }));
  const skipStoredDraftWriteRef = useRef(false);
  const [localErrorState, setLocalErrorState] = useState<
    { kind: "other"; message: string } | { kind: "reconnecting"; message: string; machine: string; reason: string } | null
  >(null);
  const setLocalError = (message: string | null, reconnecting?: { machine: string; reason: string }): void => {
    setLocalErrorState(message === null ? null : reconnecting === undefined
      ? { kind: "other", message } : { kind: "reconnecting", message, ...reconnecting });
  };
  const [bypassToConfirm, setBypassToConfirm] = useState<SpawnDraft | null>(null);
  const machineOptions = useMemo(
    () => listSpawnMachineOptions(snapshot),
    [snapshot],
  );
  const selectedMachineOption = useMemo(
    () => machineOptions.find((machineOption) => machineOption.machine === draft.machine),
    [draft.machine, machineOptions],
  );
  const reconnectingReason = localErrorState?.kind === "reconnecting"
    ? machineOptions.find((option) => option.machine === localErrorState.machine)?.feed?.reason : undefined;
  const localError = localErrorState?.kind === "reconnecting" && reconnectingReason !== localErrorState.reason
    ? null : localErrorState?.message ?? null;
  useEffect(() => {
    if (localErrorState?.kind === "reconnecting" && reconnectingReason !== localErrorState.reason) {
      setLocalErrorState(null);
    }
  }, [localErrorState, reconnectingReason]);
  const parentOptions = useMemo(() => listSpawnParentOptions(snapshot), [snapshot]);
  const parentResolution = useMemo(
    () => resolveSpawnParentNode(draft, snapshot),
    [draft, snapshot],
  );
  const selectedParentValue = parentResolution.kind !== "resolved"
    || parentResolution.draft.parentAgentId === null
    || parentResolution.draft.parentNodeId === null
    ? ""
    : spawnParentOptionValue({
      machine: parentResolution.draft.parentNodeId,
      agentId: parentResolution.draft.parentAgentId,
    });
  const isPending = pendingRecord?.status === "pending";
  const { label: submitLabel, retryArgs } = spawnSubmitDetails(pendingRecord);
  const formLocked = isFormLocked(pendingRecord);
  const recentFolders = recentFolderChoices(draft.machine, recentLanes?.folders, snapshot.agents);
  const automatic = draft.machine === "";
  const directoryUnavailableReason = automatic ? null : missingDirectoryCapability(selectedMachineOption?.feed);
  const spawnUnavailableReason = automatic ? null : missingSpawnCapability(selectedMachineOption?.feed) ?? directoryUnavailableReason;
  const canBrowseDirectories = selectedMachineOption?.feed?.feed === "live"
    && machineSupportsDirectoryListing(selectedMachineOption.feed);
  const bypass = bypassAvailability(selectedMachineOption?.feed);
  const openSessions = useMemo(() => openSessionsOn(snapshot, draft.machine), [snapshot, draft.machine]);
  const agentKinds = automatic
    ? [...new Set(machineOptions.flatMap(({ feed }) => availableAgentKinds(feed)))]
    : availableAgentKinds(selectedMachineOption?.feed);
  const selectedAgentKind = agentKinds.find((kind) => kind === draft.kind) ?? "";
  const kindAvailable = selectedAgentKind.length > 0;
  const routeView = launchRouteView(selectedAgentKind, selectedMachineOption?.feed, draft.resumeSessionId);
  const routeRefusal = routeView?.refusal ?? null;
  const resumed = useResumedSession(draft);
  useEffect(() => {
    if (isPaidKeyKind(selectedAgentKind)) onPaidKindChosen?.(selectedAgentKind);
  }, [selectedAgentKind, onPaidKindChosen]);
  const savedSession = resumed.saved;
  const readingSavedChoice = savedChoiceReading(resumed.state, machineListsSessions(selectedMachineOption?.feed),
    { kind: selectedAgentKind, resumeSessionId: draft.resumeSessionId, workingDirectory: draft.workingDirectory });
  // What the next press sends: the start already held, or else the form's. The account field shows this one value.
  const held = bypassToConfirm ?? (formLocked ? pendingRecord : undefined);
  const sends = held ?? withSavedPaidKey(draft, savedSession);

  useEffect(() => {
    if (parentResolution.kind !== "none") {
      return;
    }
    setDraft((currentDraft) => (
      currentDraft.parentAgentId === null && currentDraft.parentNodeId === null
        ? currentDraft
        : { ...currentDraft, parentAgentId: null, parentNodeId: null }
    ));
  }, [draft.parentAgentId, draft.parentNodeId, parentResolution.kind]);

  useEffect(() => {
    if (parentResolution.kind === "none") {
      return;
    }
    if (skipStoredDraftWriteRef.current) {
      skipStoredDraftWriteRef.current = false;
      return;
    }
    writeSpawnDraft(draft);
  }, [draft, parentResolution.kind]);

  const handleReset = (): void => {
    clearStoredSpawnDraft();
    skipStoredDraftWriteRef.current = true;
    setDraft(emptySpawnDraft);
    setLocalError(null);
    setBypassToConfirm(null);
  };

  const handleSelectRecentLane = (lane: RecentClosedLane): void => {
    if (formLocked) return;
    skipStoredDraftWriteRef.current = false;
    setDraft((currentDraft) => withTicket(draftFromRecentLane(lane), currentDraft.ticket));
    setLocalError(null);
    setBypassToConfirm(null);
  };

  const templateActions = templateHandlers({
    formLocked, draft, snapshot, machineOptions, onSubmit, onSaveTemplate, setLocalError,
    showDraft: (templateDraft) => {
      skipStoredDraftWriteRef.current = false;
      setDraft(templateDraft);
      setBypassToConfirm(null);
    },
    confirmBypass: setBypassToConfirm,
  });

  /** Every edit goes through here: a confirmation holds the draft as it was, so an edit takes it away. */
  const editDraft = (change: (currentDraft: SpawnDraft) => SpawnDraft): void => {
    skipStoredDraftWriteRef.current = false;
    setDraft(change);
    setLocalError(null);
    setBypassToConfirm(null);
  };

  const updateDraft = (fieldName: SpawnDraftField, fieldValue: string | null): void => {
    editDraft((currentDraft) => updateSpawnDraft(currentDraft, fieldName, fieldValue));
  };

  const handleSubmit = (submitEvent: FormEvent<HTMLFormElement>): void => {
    submitEvent.preventDefault();
    if (formLocked || readingSavedChoice) return;
    const checked = withModelEffort(sends, reachableFeeds(sends.machine, machineOptions, sends.kind));
    const prepared = prepareSpawnDraft(checked, snapshot, selectedMachineOption, kindAvailable, bypass,
      paidKeysKind === selectedAgentKind ? grokModels : undefined);
    if (typeof prepared === "string") {
      setLocalError(prepared);
      return;
    }
    if (spawnSubmitStep(prepared, false) === "confirm") {
      setBypassToConfirm(prepared);
      return;
    }
    onSubmit?.(prepared, ...retryArgs);
  };

  const confirmBypass = (): void => {
    const machineFeed = snapshot.feeds.find((feed) => feed.machine === bypassToConfirm?.machine);
    if (!availableAgentKinds(machineFeed).some((kind) => kind === bypassToConfirm?.kind)) {
      setLocalError("Choose an installed agent type.");
      setBypassToConfirm(null);
      return;
    }
    if (bypassToConfirm !== null && spawnSubmitStep(bypassToConfirm, true) === "send") {
      onSubmit?.(withModelEffort(bypassToConfirm, reachableFeeds(bypassToConfirm.machine, machineOptions, bypassToConfirm.kind)), ...retryArgs);
    }
    setBypassToConfirm(null);
  };

  return (
    <section className={spawnSectionClass(recentLanes !== undefined || templates !== undefined)} aria-label="Spawn agent">
      <div className="flex min-w-0 flex-col gap-5">
      <header className="grid gap-2">
        <h1 className="m-0 text-step-3 font-semibold tracking-tight text-ink">Spawn an agent</h1>
      </header>

      <SpawnStatusNotices {...spawnNotices(pendingRecord, snapshot, localError)} />
      <OwnCopyNotice record={pendingRecord} onOpenAgent={onOpenAgent} />

      <form className="grid grid-cols-[minmax(0,1fr)] gap-4" onSubmit={handleSubmit} aria-busy={isPending}>
        <fieldset className="contents" disabled={formLocked}>
        <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-machine">
          machine
          <select
            data-walk="spawn-machine"
            id="spawn-machine"
            className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
            value={draft.machine}
            onChange={(changeEvent) => updateDraft("machine", changeEvent.currentTarget.value)}
            disabled={isPending}
          >
            <option value="">Automatic</option>
            {machineOptions.map((machineOption) => (
              <option
                data-walk="spawn-machine-option"
                data-machine={machineOption.machine}
                key={machineOption.machine}
                value={machineOption.machine}
                disabled={machineOption.disabled}
              >
                {machineOption.feed?.machineName === undefined ? machineOption.machine : `${machineOption.feed.machineName} (${machineOption.machine})`} ({machineOption.statusText})
              </option>
            ))}
          </select>
          <MachineFeedSelectionNotice selectedMachineOption={selectedMachineOption} />
        </label>

        <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-name">
          name
          <input
            data-walk="spawn-name"
            id="spawn-name"
            className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
            value={formLocked ? pendingRecord?.givenName ?? draft.name : draft.name}
            onChange={(changeEvent) => updateDraft("name", applyAgentNameInput(changeEvent.currentTarget, changeEvent.nativeEvent))}
            disabled={isPending}
          />
          {fieldError(pendingRecord, "name") === null ? null : (
            <span className="text-step--1 text-caution" role="alert">{fieldError(pendingRecord, "name")}</span>
          )}
        </label>

        <label className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2" htmlFor="spawn-kind">
          type
          <select
            data-walk="spawn-kind"
            id="spawn-kind"
            className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
            value={selectedAgentKind}
            onChange={(changeEvent) => updateDraft("kind", changeEvent.currentTarget.value)}
            disabled={isPending}
          >
            <option value="">select a type</option>
            {agentKinds.map((agentKind) => (
              <option key={agentKind} value={agentKind}>{agentKind}</option>
            ))}
          </select>
          <AgentKindPresenceNotice selectedMachineOption={selectedMachineOption} />
          {fieldError(pendingRecord, "kind") === null ? null : (
            <span className="text-step--1 text-caution" role="alert">{fieldError(pendingRecord, "kind")}</span>
          )}
        </label>

        {pendingRecord?.status === "confirm" ? null : <LaunchRouteNotice view={routeView} />}

        <ModelAndEffortFields kind={selectedAgentKind} draft={draft} machineFeed={selectedMachineOption?.feed} effortFeeds={reachableFeeds(draft.machine, machineOptions, draft.kind)}
          paidKey={sends.paidKey} grokModels={paidKeysKind === selectedAgentKind ? grokModels : undefined}
          grokModelsUnread={paidKeysKind === selectedAgentKind && grokModelsUnread} disabled={isPending} onChange={updateDraft} />

        <WorkingDirectoryPicker
          key={draft.machine}
          machine={draft.machine}
          recentFolders={recentFolders}
          value={draft.workingDirectory}
          disabled={isPending}
          canBrowse={canBrowseDirectories}
          unavailableReason={directoryUnavailableReason}
          onChange={(value) => updateDraft("workingDirectory", value)}
          error={fieldError(pendingRecord, "workingDirectory")}
        />

        <PastConversationsSelect
          machine={draft.machine}
          kind={selectedAgentKind}
          workingDirectory={draft.workingDirectory}
          machineFeed={selectedMachineOption?.feed}
          value={draft.resumeSessionId ?? ""}
          openSessions={openSessions}
          onChange={(sessionId) => updateDraft("resume", sessionId)}
        />
        <ResumeReadout
          sessionId={draft.resumeSessionId}
          disabled={isPending}
          onClear={() => updateDraft("resume", null)}
        />
        <AccountField kind={held?.kind ?? selectedAgentKind} held={held !== undefined} value={sends.paidKey} paidKeys={paidKeys} unread={paidKeysUnread} switchedOn={paidKeysSwitchedOn}
          grokReady={grokReady} listKind={paidKeysKind}
          saved={draft.resumeSessionId === undefined ? undefined : savedSession} disabled={isPending || readingSavedChoice} onChange={(name) => updateDraft("paidKey", name)} />

        <RoleField
          chosen={startsOrchestrator({ ...draft, kind: selectedAgentKind })}
          refusal={orchestratorRefusal({ ...draft, kind: selectedAgentKind })}
          isPending={isPending}
          onChange={(orchestrator) => editDraft((currentDraft) => ({ ...currentDraft, orchestrator }))}
        />

        {startsOrchestrator({ ...draft, kind: selectedAgentKind }) ? null : (
          <ParentField value={selectedParentValue} parentOptions={parentOptions} isPending={isPending} record={pendingRecord}
            onChange={(value) => updateDraft("parent", value)} />
        )}

        <BypassField
          checked={draft.bypass === true}
          availability={bypass}
          isPending={isPending}
          refusal={bypassError(pendingRecord)}
          onChange={(checked) => {
            editDraft((currentDraft) => ({ ...currentDraft, bypass: checked }));
          }}
        />

        <OneShotField
          checked={draft.oneShot === true}
          refusal={startsOrchestrator({ ...draft, kind: selectedAgentKind }) ? "Orchestrators cannot be one-shot"
            : oneShotRefusal({ kind: selectedAgentKind, name: draft.name.trim(), hasParent: draft.parentAgentId !== null })}
          isPending={isPending}
          error={pendingRecord?.status === "failed" && pendingRecord.errorFieldPath === "oneShot" ? pendingRecord.errorMessage ?? null : null}
          onChange={(checked) => {
            editDraft((currentDraft) => ({ ...currentDraft, oneShot: checked }));
          }}
        />

        <TicketField
          value={draft.ticket}
          localError={localError}
          record={pendingRecord}
          onChange={(ticket) => updateDraft("ticket", ticket)}
        />

        <MachineFeedSubmissionCaveat selectedMachineOption={selectedMachineOption} />
        </fieldset>
        <FormAction record={pendingRecord} snapshot={snapshot} onSubmit={onSubmit} onDiscard={onDiscard}
          bypassToConfirm={bypassToConfirm} onConfirm={confirmBypass} onCancel={() => setBypassToConfirm(null)}
          label={submitLabel}
          disabled={isPending || readingSavedChoice || !kindAvailable || spawnUnavailableReason !== null || routeRefusal !== null || committedAgentName(draft.name).length === 0} />
      </form>
      {pendingRecord?.status === "acknowledged" || formLocked ? null : (
        <div className="grid justify-items-start gap-1 self-start">
          <button className="button-quiet" type="button" onClick={handleReset}>
            Reset form
          </button>
        </div>
      )}
      </div>
      <SpawnSideColumn
        templates={templates}
        recentLanes={recentLanes}
        disabled={formLocked}
        onSelect={handleSelectRecentLane}
        onStartTemplate={templateActions.start}
        onSaveTemplate={templateActions.save}
      />
    </section>
  );
}
