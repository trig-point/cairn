import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import type { LaneModelProviderLine, LaneModelSettings, LaneModelStartRole, LaneModelStep, SupportedAgentKind } from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { Button } from "../../../shared/ui/button.tsx";
import {
  AUTO_CEILING_LABEL, MANUAL_ONLY_LABEL, NOT_OFFERED_LABEL, PROVIDER_LABELS, PROVIDER_ORDER, START_ROLES, START_ROLE_LABELS,
  addProviderStep, canRemoveStep, describeSettingsDiff, isModelNotOffered, moveNewLaneProvider, moveProviderStep,
  providerEffortChoices, providerModelChoices, removeProviderStep, rowHasMark, rowMarkLabels, setProviderMark,
  suggestedNewStep, toggleNewLaneProvider, toggleStepManualOnly, updateProviderStep, type NotOfferedEntry,
} from "./model.ts";
import { createHttpLaneModelSettingsTransport, createLaneModelSettingsController, type LaneModelSettingsConflict } from "./saveQueue.ts";

const controlClass = "min-h-11 pointer-coarse:min-h-[44px] min-w-0 border border-border-strong bg-bg px-2.5 py-1.5 text-step--1 text-ink outline-accent";

function ActionButton({ label, ariaLabel, disabled, onClick }: Readonly<{ label: string; ariaLabel?: string; disabled?: boolean; onClick: () => void }>): React.JSX.Element {
  return <Button type="button" variant="outline" size="sm" className="min-h-11 min-w-11 px-2.5" aria-label={ariaLabel} disabled={disabled} onClick={onClick}>{label}</Button>;
}

function MarkPill({ text, tone }: Readonly<{ text: string; tone: "accent" | "caution" | "muted" }>): React.JSX.Element {
  const toneClass = tone === "accent" ? "border-accent text-accent" : tone === "caution" ? "border-caution text-caution" : "border-border-strong bg-bg-sunk text-ink-2";
  return <span className={`inline-flex items-center border px-1.5 py-0.5 text-step--1 ${toneClass}`}>{text}</span>;
}
function ConflictLines({ line, resetLabel }: Readonly<{ line: LaneModelProviderLine | undefined; resetLabel: string }>): React.JSX.Element {
  if (line === undefined) return <p className="m-0 text-step--1 text-ink-2">{resetLabel}</p>;
  return <ol className="m-0 grid list-none gap-1 p-0 text-step--1">{line.steps.map((step, index) => {
    const marks = rowMarkLabels(line, index);
    return <li key={`${step.model}:${step.effort}:${String(index)}`} className="break-words"><span className="font-mono">{`${String(index + 1)}. ${step.model} · ${step.effort}`}</span>{marks.length === 0 ? null : <span className="text-ink-2">{` (${marks.join(", ")})`}</span>}</li>;
  })}</ol>;
}

function ConflictPanel({ conflict, saving, onResolve }: Readonly<{ conflict: LaneModelSettingsConflict; saving: boolean; onResolve: (choice: "mine" | "theirs") => void }>): React.JSX.Element {
  const diff = describeSettingsDiff(conflict.theirs, conflict.mine);
  const orderText = (settings: LaneModelSettings | null, emptyText: string): string =>
    settings === null ? emptyText : settings.newLanes.providers.map((provider) => PROVIDER_LABELS[provider]).join(", ");
  return (
    <div className="grid gap-4 border border-caution bg-bg-sunk p-4" role="region" aria-label="Model settings changed">
      <div className="grid gap-1">
        <p className="m-0 text-step-0 font-semibold text-ink">{conflict.theirsSavedBy === undefined ? "Settings changed elsewhere" : `Changed by ${conflict.theirsSavedBy}`}</p>
        <p className="m-0 text-step--1 text-ink-2">Choose which version to keep.</p>
      </div>
      {diff.newLanesChanged ? (
        <div className="grid gap-2 border-t border-border pt-3 sm:grid-cols-2">
          <div className="grid gap-1"><span className="text-step--1 font-semibold text-ink-2">Saved now (New lanes)</span><span className="text-step--1 text-ink">{orderText(conflict.theirs, "Not saved yet")}</span></div>
          <div className="grid gap-1"><span className="text-step--1 font-semibold text-ink-2">Your change (New lanes)</span><span className="text-step--1 text-ink">{orderText(conflict.mine, "Reset to defaults")}</span></div>
        </div>
      ) : null}
      {diff.changedProviders.map((provider) => (
        <div key={provider} className="grid gap-2 border-t border-border pt-3">
          <span className="text-step--1 font-semibold text-ink">{PROVIDER_LABELS[provider]}</span>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid content-start gap-1"><span className="text-step--1 text-ink-2">Saved now</span><ConflictLines line={conflict.theirs?.providers[provider]} resetLabel="Not saved yet" /></div>
            <div className="grid content-start gap-1"><span className="text-step--1 text-ink-2">Your change</span><ConflictLines line={conflict.mine?.providers[provider]} resetLabel="Reset to defaults" /></div>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11" disabled={saving} onClick={() => onResolve("mine")}>Use mine</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={saving} onClick={() => onResolve("theirs")}>Keep theirs</Button>
      </div>
    </div>
  );
}

function StepRow({ provider, line, step, index, datalistId, feeds, serverNotOffered, onUpdate, onMove, onRemove, onToggleManualOnly }: Readonly<{
  provider: SupportedAgentKind; line: LaneModelProviderLine; step: LaneModelStep; index: number; datalistId: string;
  feeds: readonly MachineFeed[]; serverNotOffered: readonly NotOfferedEntry[];
  onUpdate: (model: string, effort: string) => boolean; onMove: (direction: -1 | 1) => void;
  onRemove: () => void; onToggleManualOnly: () => void;
}>): React.JSX.Element {
  const [draftModel, setDraftModel] = useState(step.model);
  const [lastSavedModel, setLastSavedModel] = useState(step.model);
  if (step.model !== lastSavedModel) { setLastSavedModel(step.model); setDraftModel(step.model); }
  const effortChoices = providerEffortChoices(provider, draftModel, feeds);
  const notOffered = isModelNotOffered(provider, { ...step, model: draftModel.trim() || step.model }, feeds, serverNotOffered);
  const rowNumber = String(index + 1);
  const providerLabel = PROVIDER_LABELS[provider];
  const commitModel = (): void => {
    const trimmed = draftModel.trim();
    if (trimmed === step.model) { setDraftModel(step.model); return; }
    const allowed = providerEffortChoices(provider, trimmed, feeds);
    if (!onUpdate(trimmed, allowed.some((effort) => effort === step.effort) ? step.effort : (allowed[0] ?? step.effort))) setDraftModel(step.model);
  };
  return (
    <li className="grid gap-2 border-t border-border py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-5 shrink-0 font-mono text-step--1 text-ink-3">{rowNumber}</span>
        <input aria-label={`${providerLabel} row ${rowNumber} model`} className={`${controlClass} min-w-[11rem] flex-1 font-mono`} list={datalistId} value={draftModel} spellCheck={false}
          onChange={(event) => setDraftModel(event.currentTarget.value)} onBlur={commitModel}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commitModel(); } else if (event.key === "Escape") setDraftModel(step.model); }} />
        <select aria-label={`${providerLabel} row ${rowNumber} effort`} className={`${controlClass} w-28 shrink-0`} value={step.effort} disabled={effortChoices.length === 0}
          onChange={(event) => { if (!onUpdate(draftModel.trim() || step.model, event.currentTarget.value)) setDraftModel(step.model); }}>
          {effortChoices.some((effort) => effort === step.effort) ? null : <option value={step.effort} disabled>{step.effort}</option>}
          {effortChoices.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
        <div className="flex shrink-0 items-center gap-1">
          <ActionButton label="↑" ariaLabel={`Move ${providerLabel} row ${rowNumber} up`} disabled={index === 0} onClick={() => onMove(-1)} />
          <ActionButton label="↓" ariaLabel={`Move ${providerLabel} row ${rowNumber} down`} disabled={index === line.steps.length - 1} onClick={() => onMove(1)} />
          <ActionButton label="Remove" ariaLabel={`Remove ${providerLabel} row ${rowNumber}`} disabled={!canRemoveStep(line, index)} onClick={onRemove} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pl-0 sm:pl-7">
        <div className="flex flex-wrap items-center gap-1.5">
          {START_ROLES.filter((role) => line.starts[role] === index).map((role) => <MarkPill key={role} text={START_ROLE_LABELS[role]} tone="accent" />)}
          {line.workerRetryThrough === index ? <MarkPill text={AUTO_CEILING_LABEL} tone="muted" /> : null}
          {step.neverByItself === true ? <MarkPill text={MANUAL_ONLY_LABEL} tone="muted" /> : null}
          {notOffered ? <MarkPill text={NOT_OFFERED_LABEL} tone="caution" /> : null}
        </div>
        <label className="inline-flex min-h-11 pointer-coarse:min-h-[44px] cursor-pointer items-center gap-2 text-step--1 text-ink-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
          <input type="checkbox" checked={step.neverByItself === true} disabled={step.neverByItself !== true && rowHasMark(line, index)} onChange={onToggleManualOnly} /><span>{MANUAL_ONLY_LABEL}</span>
        </label>
      </div>
    </li>
  );
}
function AddStepForm({ provider, settings, datalistId, feeds, onAdd, onCancel }: Readonly<{
  provider: SupportedAgentKind; settings: LaneModelSettings; datalistId: string; feeds: readonly MachineFeed[];
  onAdd: (model: string, effort: string) => boolean; onCancel: () => void;
}>): React.JSX.Element {
  const initial = useMemo(() => suggestedNewStep(settings, provider, feeds), [settings, provider, feeds]);
  const [model, setModel] = useState(initial.model);
  const [effort, setEffort] = useState<string>(initial.effort);
  const effortChoices = providerEffortChoices(provider, model, feeds);
  const effectiveEffort = effortChoices.some((entry) => entry === effort) ? effort : (effortChoices[0] ?? "");
  const providerLabel = PROVIDER_LABELS[provider];
  const submit = (event: FormEvent<HTMLFormElement>): void => { event.preventDefault(); if (onAdd(model, effectiveEffort)) onCancel(); };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <input aria-label={`New ${providerLabel} model`} className={`${controlClass} min-w-[11rem] flex-1 font-mono`} list={datalistId} placeholder="Model name" value={model} spellCheck={false} onChange={(event) => setModel(event.currentTarget.value)} />
      <select aria-label={`New ${providerLabel} effort`} className={`${controlClass} w-28 shrink-0`} value={effectiveEffort} disabled={effortChoices.length === 0} onChange={(event) => setEffort(event.currentTarget.value)}>{effortChoices.map((option) => <option key={option} value={option}>{option}</option>)}</select>
      <div className="flex items-center gap-2"><Button type="submit" size="sm" className="min-h-11 min-w-11 px-2.5" disabled={model.trim() === "" || effectiveEffort === ""}>Add</Button><ActionButton label="Cancel" onClick={onCancel} /></div>
    </form>
  );
}

function ProviderLineBlock({ provider, settings, feeds, serverNotOffered, onSave, onError }: Readonly<{
  provider: SupportedAgentKind; settings: LaneModelSettings; feeds: readonly MachineFeed[];
  serverNotOffered: readonly NotOfferedEntry[]; onSave: (next: LaneModelSettings) => void; onError: (message: string) => void;
}>): React.JSX.Element {
  const [adding, setAdding] = useState(false);
  const line = settings.providers[provider];
  const providerLabel = PROVIDER_LABELS[provider];
  const datalistId = `lane-model-options-${provider}`;
  const modelChoices = useMemo(() => providerModelChoices(provider, feeds), [provider, feeds]);
  const eligibleRows = line.steps.flatMap((step, index) => step.neverByItself === true ? [] : [{ index, step }]);
  const applyStepEdit = (result: ReturnType<typeof updateProviderStep>): boolean => { if (!result.ok) { onError(result.error); return false; } onSave(result.settings); return true; };
  const markPickers: readonly Readonly<{ key: LaneModelStartRole | "ceiling"; label: string; value: number; wide?: true }>[] = [
    ...START_ROLES.map((role) => ({ key: role, label: START_ROLE_LABELS[role], value: line.starts[role] })),
    { key: "ceiling", label: AUTO_CEILING_LABEL, value: line.workerRetryThrough, wide: true },
  ];
  return (
    <div className="grid gap-3 border-t border-border pt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="m-0 text-step-0 font-semibold text-ink">{providerLabel}</h3><span className="text-step--1 text-ink-3">Cheapest first</span></div>
      <datalist id={datalistId}>{modelChoices.map((name) => <option key={name} value={name} />)}</datalist>
      <ol className="m-0 grid list-none p-0">
        {line.steps.map((step, index) => (
          <StepRow key={`${provider}:${String(index)}`} provider={provider} line={line} step={step} index={index} datalistId={datalistId} feeds={feeds} serverNotOffered={serverNotOffered}
            onUpdate={(model, effort) => applyStepEdit(updateProviderStep(settings, provider, index, model, effort))}
            onMove={(direction) => { const moved = moveProviderStep(settings, provider, index, direction); if (moved !== null) onSave(moved); }}
            onRemove={() => { const removed = removeProviderStep(settings, provider, index); if (removed !== null) onSave(removed); }}
            onToggleManualOnly={() => { const toggled = toggleStepManualOnly(settings, provider, index); if (toggled !== null) onSave(toggled); }} />
        ))}
      </ol>
      {adding
        ? <AddStepForm provider={provider} settings={settings} datalistId={datalistId} feeds={feeds} onAdd={(model, effort) => applyStepEdit(addProviderStep(settings, provider, model, effort))} onCancel={() => setAdding(false)} />
        : <div><ActionButton label="Add row" disabled={line.steps.length >= 32} onClick={() => setAdding(true)} /></div>}
      <div className="grid gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3">{markPickers.map((picker) => (
        <label key={picker.key} className={`grid min-w-0 gap-1 text-step--1 text-ink-2 ${picker.wide ? "sm:col-span-2 lg:col-span-2" : ""}`}>
          <span>{picker.label}</span>
          <select aria-label={`${providerLabel} ${picker.label}`} className={controlClass} value={String(picker.value)} onChange={(event) => { const updated = setProviderMark(settings, provider, picker.key, Number(event.currentTarget.value)); if (updated !== null) onSave(updated); }}>
            {eligibleRows.map(({ index, step }) => <option key={index} value={String(index)}>{`${String(index + 1)}. ${step.model} · ${step.effort}`}</option>)}
          </select>
        </label>
      ))}</div>
    </div>
  );
}
function NewLanesOrder({ settings, onSave }: Readonly<{ settings: LaneModelSettings; onSave: (next: LaneModelSettings) => void }>): React.JSX.Element {
  const active = settings.newLanes.providers;
  const ordered = [...active, ...PROVIDER_ORDER.filter((provider) => !active.includes(provider))];
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="m-0 text-step-0 font-semibold text-ink">New lanes</h3><span className="text-step--1 text-ink-3">Providers in order</span></div>
      <ol className="m-0 grid list-none p-0">{ordered.map((provider) => {
        const position = active.indexOf(provider);
        const isActive = position >= 0;
        const label = PROVIDER_LABELS[provider];
        return (
          <li key={provider} className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-2">
            <label className="inline-flex min-h-11 pointer-coarse:min-h-[44px] cursor-pointer items-center gap-3 text-step-0 text-ink has-[:disabled]:opacity-70">
              <input type="checkbox" checked={isActive} disabled={isActive && active.length <= 1} onChange={() => { const updated = toggleNewLaneProvider(settings, provider); if (updated !== null) onSave(updated); }} /><span>{label}</span>
            </label>
            {isActive ? <div className="flex items-center gap-1"><ActionButton label="↑" ariaLabel={`Move ${label} earlier`} disabled={position === 0} onClick={() => { const moved = moveNewLaneProvider(settings, provider, -1); if (moved !== null) onSave(moved); }} /><ActionButton label="↓" ariaLabel={`Move ${label} later`} disabled={position === active.length - 1} onClick={() => { const moved = moveNewLaneProvider(settings, provider, 1); if (moved !== null) onSave(moved); }} /></div> : null}
          </li>
        );
      })}</ol>
    </div>
  );
}

export function LaneModelSettingsSection({ accessToken, feeds }: Readonly<{ accessToken?: string | undefined; feeds: readonly MachineFeed[] }>): React.JSX.Element {
  const controller = useMemo(() => createLaneModelSettingsController(createHttpLaneModelSettingsTransport(accessToken)), [accessToken]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => { void controller.load(); }, [controller]);
  const displayed = state.displayed;
  return (
    <section id="models" className="grid grid-cols-[minmax(0,1fr)] gap-5 border border-border-strong p-5 sm:p-7" aria-labelledby="models-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="models-heading" className="m-0 text-step-1 font-semibold">Models</h2>
        {state.canUndo && state.conflict === undefined ? <ActionButton label="Undo" disabled={state.saving} onClick={() => { void controller.undo(); }} /> : null}
      </div>
      {state.phase === "loading" ? <p className="m-0 text-step--1 text-ink-2" role="status">Loading model settings</p> : null}
      {state.phase === "unreadable" ? <div className="grid gap-3"><p className="m-0 text-step--1 text-caution" role="status">{state.error ?? "Could not read model settings"}</p><div><ActionButton label="Try again" onClick={() => { void controller.load(); }} /></div></div> : null}
      {state.phase === "ready" && state.notice !== undefined ? <p className="m-0 text-step--1 text-ink-2" role="status">{state.notice}</p> : null}
      {state.conflict !== undefined ? <ConflictPanel conflict={state.conflict} saving={state.saving} onResolve={(choice) => { void controller.resolveConflict(choice); }} /> : null}
      {state.phase === "ready" && displayed !== null && state.conflict === undefined ? (
        <>
          <NewLanesOrder settings={displayed} onSave={(next) => { void controller.save(next); }} />
          {PROVIDER_ORDER.map((provider) => <ProviderLineBlock key={provider} provider={provider} settings={displayed} feeds={feeds} serverNotOffered={state.notOffered} onSave={(next) => { void controller.save(next); }} onError={(message) => controller.setLocalNotice(message)} />)}
        </>
      ) : null}
    </section>
  );
}
