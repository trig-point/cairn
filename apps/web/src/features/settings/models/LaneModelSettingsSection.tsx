import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type FormEvent } from "react";
import {
  DEFAULT_LANE_MODEL_SETTINGS, LANE_MODEL_SETTINGS_MAX_STEPS, type LaneModelProviderLine, type LaneModelSettings,
  type LaneModelStartRole, type LaneModelStep, type SupportedAgentKind,
} from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { Button } from "../../../shared/ui/button.tsx";
import {
  AUTO_CEILING_LABEL, MANUAL_ONLY_LABEL, NOT_OFFERED_LABEL, PROVIDER_LABELS, PROVIDER_ORDER, START_ROLES, START_ROLE_LABELS,
  addProviderStep, canRemoveStep, describeSettingsDiff, isModelNotOffered, moveNewLaneProvider, moveProviderStep,
  providerEffortChoices, providerModelChoices, removeProviderStep, rowHasMark, rowMarkLabels, setProviderMark,
  suggestedNewStep, toggleNewLaneProvider, toggleStepManualOnly, updateProviderStep, type NotOfferedEntry,
} from "./model.ts";
import { createHttpLaneModelSettingsTransport, createLaneModelSettingsController, type LaneModelSettingsConflict } from "./saveController.ts";

const controlClass = "min-h-11 pointer-coarse:min-h-[44px] min-w-0 border border-border-strong bg-bg px-2.5 py-1.5 text-step--1 text-ink outline-accent aria-disabled:opacity-60";

function ActionButton({ label, ariaLabel, title, disabled, busy, blocked, moveKey, onClick }: Readonly<{
  label: string; ariaLabel?: string; title?: string | undefined; disabled?: boolean; busy?: boolean; blocked?: boolean; moveKey?: string; onClick: () => void;
}>): React.JSX.Element {
  return (
    <Button
      type="button" variant="outline" size="sm" className="min-h-11 min-w-11 px-2.5 aria-disabled:opacity-60"
      aria-label={ariaLabel} title={title} aria-disabled={busy === true || blocked === true ? true : undefined} disabled={disabled} data-move-key={moveKey}
      onClick={() => { if (!busy && !blocked) onClick(); }}
    >
      {label}
    </Button>
  );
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

function ConflictPanel({ conflict, busy, onResolve }: Readonly<{ conflict: LaneModelSettingsConflict; busy: boolean; onResolve: (choice: "mine" | "theirs") => void }>): React.JSX.Element {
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
        <Button type="button" className="min-h-11 aria-disabled:opacity-60" aria-disabled={busy || undefined} onClick={() => { if (!busy) onResolve("mine"); }}>Use mine</Button>
        <Button type="button" variant="outline" className="min-h-11 aria-disabled:opacity-60" aria-disabled={busy || undefined} onClick={() => { if (!busy) onResolve("theirs"); }}>Keep theirs</Button>
      </div>
    </div>
  );
}

function StepRow({ provider, settings, line, step, index, datalistId, feeds, serverNotOffered, busy, onUpdate, onMove, onRemove, onToggleManualOnly }: Readonly<{
  provider: SupportedAgentKind; settings: LaneModelSettings; line: LaneModelProviderLine; step: LaneModelStep; index: number; datalistId: string;
  feeds: readonly MachineFeed[]; serverNotOffered: readonly NotOfferedEntry[]; busy: boolean;
  onUpdate: (model: string, effort: string) => boolean; onMove: (direction: -1 | 1) => void;
  onRemove: () => void; onToggleManualOnly: () => void;
}>): React.JSX.Element {
  const stepIdentity = `${step.model}\0${step.effort}`;
  const [draftModel, setDraftModel] = useState(step.model);
  const [lastStepIdentity, setLastStepIdentity] = useState(stepIdentity);
  if (stepIdentity !== lastStepIdentity) { setLastStepIdentity(stepIdentity); setDraftModel(step.model); }
  const effortChoices = providerEffortChoices(provider, draftModel, feeds);
  const notOffered = isModelNotOffered(provider, { ...step, model: draftModel.trim() || step.model }, feeds, serverNotOffered);
  const rowNumber = String(index + 1);
  const providerLabel = PROVIDER_LABELS[provider];
  const upBlocked = index > 0 && moveProviderStep(settings, provider, index, -1) === null;
  const downBlocked = index < line.steps.length - 1 && moveProviderStep(settings, provider, index, 1) === null;
  const commitModel = (): void => {
    if (busy) return;
    const trimmed = draftModel.trim();
    if (trimmed === step.model) { setDraftModel(step.model); return; }
    const allowed = providerEffortChoices(provider, trimmed, feeds);
    if (!onUpdate(trimmed, allowed.some((effort) => effort === step.effort) ? step.effort : (allowed[0] ?? step.effort))) setDraftModel(step.model);
  };
  return (
    <li className="grid gap-2 border-t border-border py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-border-strong bg-bg-sunk font-mono text-step--1 text-ink">{rowNumber}</span>
        <input aria-label={`${providerLabel} row ${rowNumber} model`} className={`${controlClass} min-w-[11rem] flex-1 font-mono`} list={datalistId} value={draftModel} readOnly={busy} aria-disabled={busy || undefined} spellCheck={false}
          onChange={(event) => { if (!busy) setDraftModel(event.currentTarget.value); }} onBlur={() => { if (document.hasFocus()) commitModel(); }}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commitModel(); } else if (event.key === "Escape") setDraftModel(step.model); }} />
        <select aria-label={`${providerLabel} row ${rowNumber} effort`} className={`${controlClass} w-28 shrink-0`} value={step.effort} aria-disabled={busy || undefined} disabled={effortChoices.length === 0}
          onChange={(event) => { if (!busy && !onUpdate(draftModel.trim() || step.model, event.currentTarget.value)) setDraftModel(step.model); }}>
          {effortChoices.some((effort) => effort === step.effort) ? null : <option value={step.effort} disabled>{step.effort}</option>}
          {effortChoices.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
        <div className="flex shrink-0 items-center gap-1">
          <ActionButton label="↑" ariaLabel={`Move ${providerLabel} row ${rowNumber} up`} title={upBlocked ? "Move the upper limit first" : undefined} busy={busy} blocked={upBlocked} disabled={index === 0} moveKey={`${String(index)}:-1`} onClick={() => onMove(-1)} />
          <ActionButton label="↓" ariaLabel={`Move ${providerLabel} row ${rowNumber} down`} title={downBlocked ? "Move the upper limit first" : undefined} busy={busy} blocked={downBlocked} disabled={index === line.steps.length - 1} moveKey={`${String(index)}:1`} onClick={() => onMove(1)} />
          <ActionButton label="Remove" ariaLabel={`Remove ${providerLabel} row ${rowNumber}`} busy={busy} disabled={!canRemoveStep(line, index)} onClick={onRemove} />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pl-0 sm:pl-7">
        <div className="flex flex-wrap items-center gap-1.5">
          {START_ROLES.filter((role) => line.starts[role] === index).map((role) => <MarkPill key={role} text={START_ROLE_LABELS[role]} tone="accent" />)}
          {line.workerRetryThrough === index ? <MarkPill text={AUTO_CEILING_LABEL} tone="muted" /> : null}
          {step.neverByItself === true ? <MarkPill text={MANUAL_ONLY_LABEL} tone="muted" /> : null}
          {notOffered ? <MarkPill text={NOT_OFFERED_LABEL} tone="caution" /> : null}
        </div>
        <label className="inline-flex min-h-11 pointer-coarse:min-h-[44px] cursor-pointer items-center gap-2 text-step--1 text-ink-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[[aria-disabled=true]]:opacity-60">
          <input type="checkbox" checked={step.neverByItself === true} aria-disabled={busy || undefined} disabled={step.neverByItself !== true && rowHasMark(line, index)} onChange={() => { if (!busy) onToggleManualOnly(); }} /><span>{MANUAL_ONLY_LABEL}</span>
        </label>
      </div>
    </li>
  );
}

function AddStepForm({ provider, settings, datalistId, feeds, busy, onAdd, onCancel }: Readonly<{
  provider: SupportedAgentKind; settings: LaneModelSettings; datalistId: string; feeds: readonly MachineFeed[]; busy: boolean;
  onAdd: (model: string, effort: string) => boolean; onCancel: () => void;
}>): React.JSX.Element {
  const initial = useMemo(() => suggestedNewStep(settings, provider, feeds), [settings, provider, feeds]);
  const [model, setModel] = useState(initial.model);
  const [effort, setEffort] = useState<string>(initial.effort);
  const effortChoices = providerEffortChoices(provider, model, feeds);
  const effectiveEffort = effortChoices.some((entry) => entry === effort) ? effort : (effortChoices[0] ?? "");
  const providerLabel = PROVIDER_LABELS[provider];
  const submit = (event: FormEvent<HTMLFormElement>): void => { event.preventDefault(); if (!busy && onAdd(model, effectiveEffort)) onCancel(); };
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <input aria-label={`New ${providerLabel} model`} className={`${controlClass} min-w-[11rem] flex-1 font-mono`} list={datalistId} placeholder="Model name" value={model} readOnly={busy} aria-disabled={busy || undefined} spellCheck={false} onChange={(event) => { if (!busy) setModel(event.currentTarget.value); }} />
      <select aria-label={`New ${providerLabel} effort`} className={`${controlClass} w-28 shrink-0`} value={effectiveEffort} aria-disabled={busy || undefined} disabled={effortChoices.length === 0} onChange={(event) => { if (!busy) setEffort(event.currentTarget.value); }}>{effortChoices.map((option) => <option key={option} value={option}>{option}</option>)}</select>
      <div className="flex items-center gap-2"><Button type="submit" size="sm" className="min-h-11 min-w-11 px-2.5 aria-disabled:opacity-60" aria-disabled={busy || undefined} disabled={model.trim() === "" || effectiveEffort === ""}>Add</Button><ActionButton label="Cancel" busy={busy} onClick={onCancel} /></div>
    </form>
  );
}

/** Moves focus onto the moved row's arrow button so pressing the key twice moves it twice. */
function useMoveFocus(listRef: React.RefObject<HTMLOListElement | null>, key: string) {
  const pendingKey = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const targetKey = pendingKey.current;
    if (targetKey === undefined) return;
    pendingKey.current = undefined;
    listRef.current?.querySelector<HTMLButtonElement>(`button[data-move-key="${targetKey}"]`)?.focus();
  }, [listRef, key]);
  return (targetIndex: number, direction: -1 | 1, length: number): void => {
    const nextDirection = (direction === -1 && targetIndex === 0) ? 1 : (direction === 1 && targetIndex === length - 1) ? -1 : direction;
    pendingKey.current = `${String(targetIndex)}:${String(nextDirection)}`;
  };
}

function ProviderLineBlock({ provider, settings, feeds, serverNotOffered, busy, onSave, onError }: Readonly<{
  provider: SupportedAgentKind; settings: LaneModelSettings; feeds: readonly MachineFeed[];
  serverNotOffered: readonly NotOfferedEntry[]; busy: boolean; onSave: (next: LaneModelSettings) => void; onError: (message: string) => void;
}>): React.JSX.Element {
  const [adding, setAdding] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const line = settings.providers[provider];
  const scheduleFocus = useMoveFocus(listRef, line.steps.map((step) => `${step.model}:${step.effort}`).join("|"));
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
      <ol ref={listRef} className="m-0 grid list-none p-0">
        {line.steps.map((step, index) => (
          <Fragment key={`${provider}:${String(index)}`}>
            <StepRow provider={provider} settings={settings} line={line} step={step} index={index} datalistId={datalistId} feeds={feeds} serverNotOffered={serverNotOffered} busy={busy}
              onUpdate={(model, effort) => applyStepEdit(updateProviderStep(settings, provider, index, model, effort))}
              onMove={(direction) => { const moved = moveProviderStep(settings, provider, index, direction); if (moved !== null) { scheduleFocus(index + direction, direction, line.steps.length); onSave(moved); } }}
              onRemove={() => { const removed = removeProviderStep(settings, provider, index); if (removed !== null) onSave(removed); }}
              onToggleManualOnly={() => { const toggled = toggleStepManualOnly(settings, provider, index); if (toggled !== null) onSave(toggled); }} />
            {index === line.workerRetryThrough ? (
              <li aria-hidden="true" className="border-t-2 border-dashed border-caution px-1 py-2 pl-0 sm:pl-9">
                <span className="text-step--1 font-semibold text-caution">{`Automatic retries stop at step ${String(index + 1)}.`}</span>
              </li>
            ) : null}
          </Fragment>
        ))}
      </ol>
      {adding
        ? <AddStepForm provider={provider} settings={settings} datalistId={datalistId} feeds={feeds} busy={busy} onAdd={(model, effort) => applyStepEdit(addProviderStep(settings, provider, model, effort))} onCancel={() => setAdding(false)} />
        : <div><ActionButton label="Add row" busy={busy} disabled={line.steps.length >= LANE_MODEL_SETTINGS_MAX_STEPS} onClick={() => setAdding(true)} /></div>}
      <div className="grid gap-2 pt-1 sm:grid-cols-2 lg:grid-cols-3">{markPickers.map((picker) => (
        <label key={picker.key} className={`grid min-w-0 gap-1 text-step--1 text-ink-2 ${picker.wide ? "sm:col-span-2 lg:col-span-2" : ""}`}>
          <span>{picker.label}</span>
          <select aria-label={`${providerLabel} ${picker.label}`} className={controlClass} value={String(picker.value)} aria-disabled={busy || undefined} onChange={(event) => { if (busy) return; const updated = setProviderMark(settings, provider, picker.key, Number(event.currentTarget.value)); if (updated !== null) onSave(updated); }}>
            {eligibleRows.map(({ index, step }) => <option key={index} value={String(index)}>{`${String(index + 1)}. ${step.model} · ${step.effort}`}</option>)}
          </select>
        </label>
      ))}</div>
    </div>
  );
}

function NewLanesOrder({ settings, busy, onSave }: Readonly<{ settings: LaneModelSettings; busy: boolean; onSave: (next: LaneModelSettings) => void }>): React.JSX.Element {
  const active = settings.newLanes.providers;
  const listRef = useRef<HTMLOListElement>(null);
  const scheduleFocus = useMoveFocus(listRef, active.join("|"));
  const [dragged, setDragged] = useState<SupportedAgentKind | undefined>(undefined);
  const ordered = [...active, ...PROVIDER_ORDER.filter((provider) => !active.includes(provider))];
  const moveToPosition = (provider: SupportedAgentKind, target: number): void => {
    if (busy) return;
    const without = active.filter((entry) => entry !== provider);
    if (!active.includes(provider)) { onSave({ ...settings, newLanes: { providers: [...without.slice(0, target), provider, ...without.slice(target)] } }); return; }
    const from = active.indexOf(provider);
    if (from === target) return;
    scheduleFocus(target, target > from ? 1 : -1, active.length);
    onSave({ ...settings, newLanes: { providers: [...without.slice(0, target), provider, ...without.slice(target)] } });
  };
  const onDrop = (event: DragEvent<HTMLElement>, targetProvider: SupportedAgentKind): void => {
    event.preventDefault();
    if (busy || dragged === undefined) return;
    const target = active.indexOf(targetProvider);
    moveToPosition(dragged, target >= 0 ? target : active.length - 1);
    setDragged(undefined);
  };
  return (
    <div className="grid gap-3">
      <div className="grid gap-0.5">
        <h3 className="m-0 text-step-0 font-semibold text-ink">Provider priority for new lanes</h3>
        <p className="m-0 text-step--1 text-ink-2">First enabled provider with quota is used. Drag a card, or use its arrows.</p>
      </div>
      <ol ref={listRef} className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-4">{ordered.map((provider) => {
        const position = active.indexOf(provider);
        const isActive = position >= 0;
        const label = PROVIDER_LABELS[provider];
        const line = settings.providers[provider];
        return (
          <li key={provider} draggable={isActive && !busy} aria-label={isActive ? `${label}, priority ${String(position + 1)} of ${String(active.length)}` : `${label}, off for new lanes`}
            onDragStart={(event) => { setDragged(provider); event.dataTransfer.effectAllowed = "move"; }}
            onDragEnd={() => setDragged(undefined)}
            onDragOver={(event) => { if (isActive) event.preventDefault(); }}
            onDrop={(event) => onDrop(event, provider)}
            className={`grid content-start gap-2 border bg-bg p-3 ${isActive && position === 0 ? "border-accent" : "border-border-strong"} ${dragged === provider ? "opacity-60" : ""}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <span aria-hidden="true" className={`grid h-7 w-7 shrink-0 place-items-center rounded-full border font-mono text-step--1 ${isActive ? "border-accent bg-bg-sunk text-accent" : "border-border-strong bg-bg-sunk text-ink-3"}`}>{isActive ? String(position + 1) : "Off"}</span>
                <span className="truncate text-step-0 font-semibold text-ink">{label}</span>
              </span>
              <label className="inline-flex min-h-11 pointer-coarse:min-h-[44px] cursor-pointer items-center has-[:disabled]:opacity-70 has-[[aria-disabled=true]]:opacity-60">
                <input type="checkbox" role="switch" aria-label={`${label} for new lanes`} checked={isActive} aria-disabled={busy || undefined} disabled={isActive && active.length <= 1} onChange={() => { if (busy) return; const updated = toggleNewLaneProvider(settings, provider); if (updated !== null) onSave(updated); }} />
              </label>
            </div>
            <p className="m-0 text-step--1 text-ink-2">{isActive ? `${String(line.steps.length)} steps, cheapest first` : "Off for new lanes"}</p>
            {isActive ? (
              <div className="flex items-center gap-1 border-t border-border pt-2">
                <ActionButton label="←" ariaLabel={`Move ${label} earlier`} title="Move earlier" busy={busy} disabled={position === 0} moveKey={`${String(position)}:-1`} onClick={() => { const moved = moveNewLaneProvider(settings, provider, -1); if (moved !== null) { scheduleFocus(position - 1, -1, active.length); onSave(moved); } }} />
                <ActionButton label="→" ariaLabel={`Move ${label} later`} title="Move later" busy={busy} disabled={position === active.length - 1} moveKey={`${String(position)}:1`} onClick={() => { const moved = moveNewLaneProvider(settings, provider, 1); if (moved !== null) { scheduleFocus(position + 1, 1, active.length); onSave(moved); } }} />
                <span aria-hidden="true" className="pl-1 text-step--1 text-ink-3">Drag</span>
              </div>
            ) : null}
          </li>
        );
      })}</ol>
    </div>
  );
}

export function LaneModelSettingsSection({ accessToken, feeds }: Readonly<{ accessToken?: string | undefined; feeds: readonly MachineFeed[] }>): React.JSX.Element {
  const [activeProvider, setActiveProvider] = useState<SupportedAgentKind>(PROVIDER_ORDER[0] ?? "codex");
  const [providerPicked, setProviderPicked] = useState(false);
  const controller = useMemo(() => createLaneModelSettingsController(createHttpLaneModelSettingsTransport(accessToken)), [accessToken]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => { void controller.load(); }, [controller]);
  useEffect(() => {
    const onFocus = (): void => { void controller.load(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [controller]);
  const displayed = state.displayed;
  useEffect(() => {
    if (!providerPicked && displayed !== null) setActiveProvider(displayed.newLanes.providers[0] ?? PROVIDER_ORDER[0] ?? "codex");
  }, [displayed, providerPicked]);
  const busy = state.saving;
  const statusText = state.phase === "loading" ? "Loading model settings"
    : state.phase === "unreadable" ? (state.error ?? "Could not read model settings") : state.notice;
  const statusTone = state.phase === "unreadable" || state.conflict !== undefined ? "text-caution" : "text-ink-2";
  return (
    <section aria-busy={busy || state.phase === "loading"} className="grid grid-cols-[minmax(0,1fr)] gap-5 border border-border-strong p-5 sm:p-7" aria-labelledby="models-heading">
      <div className="sticky top-0 z-10 grid gap-2 border-b border-border bg-bg py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="models-heading" className="m-0 text-step-1 font-semibold">Models</h2>
          {state.canUndo && state.conflict === undefined ? <ActionButton label="Undo" busy={busy} onClick={() => { void controller.undo(); }} /> : null}
        </div>
        {statusText === undefined ? null : <p className={`m-0 text-step--1 ${statusTone}`} role="status">{statusText}</p>}
      </div>
      {state.phase === "unreadable" ? <div><ActionButton label="Try again" busy={busy} onClick={() => { void controller.load(); }} /></div> : null}
      {state.conflict !== undefined ? <ConflictPanel conflict={state.conflict} busy={busy} onResolve={(choice) => { void controller.resolveConflict(choice); }} /> : null}
      {state.phase === "ready" && displayed !== null && state.conflict === undefined ? (
        <>
          <NewLanesOrder settings={displayed} busy={busy} onSave={(next) => { void controller.save(next); }} />
          <div className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="m-0 text-step-0 font-semibold text-ink">Escalation ladder</h3>
              <ActionButton label={`Reset ${PROVIDER_LABELS[activeProvider]} defaults`} busy={busy} onClick={() => { void controller.save({ ...displayed, providers: { ...displayed.providers, [activeProvider]: DEFAULT_LANE_MODEL_SETTINGS.providers[activeProvider] } }); }} />
            </div>
            <div role="tablist" aria-label="Provider ladder" className="flex flex-wrap gap-1 border-b border-border">
              {PROVIDER_ORDER.map((provider) => (
                <button key={provider} type="button" role="tab" id={`ladder-tab-${provider}`} aria-selected={provider === activeProvider} aria-controls={`ladder-panel-${provider}`}
                  className={`min-h-11 pointer-coarse:min-h-[44px] shrink-0 cursor-pointer border-0 border-b-2 bg-transparent px-3 text-step-0 ${provider === activeProvider ? "border-accent font-semibold text-accent" : "border-transparent text-ink-2"}`}
                  onClick={() => { setProviderPicked(true); setActiveProvider(provider); }}>{PROVIDER_LABELS[provider]}</button>
              ))}
              <span className="ml-auto hidden items-center text-step--1 text-ink-3 sm:inline-flex">{`Step 1 cheapest to step ${String(displayed.providers[activeProvider].steps.length)} strongest`}</span>
            </div>
            <div role="tabpanel" id={`ladder-panel-${activeProvider}`} aria-labelledby={`ladder-tab-${activeProvider}`}>
              <ProviderLineBlock provider={activeProvider} settings={displayed} feeds={feeds} serverNotOffered={state.notOffered} busy={busy} onSave={(next) => { void controller.save(next); }} onError={(message) => controller.setLocalNotice(message)} />
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
