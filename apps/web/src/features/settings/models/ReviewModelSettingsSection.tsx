import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import type { ReviewModelProvider, ReviewModelSettings } from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { Button } from "../../../shared/ui/button.tsx";
import { NOT_OFFERED_LABEL } from "./model.ts";
import {
  REVIEW_LISTS, REVIEW_PROVIDERS, REVIEW_PROVIDER_LABELS, appendRow, chooseReviewProvider, isReviewRowNotOffered, type parseReview,
  replaceRow, reviewEffortChoices, reviewModelChoices, withoutRow, type ReviewListKey, type ReviewNotOffered, type ReviewRow,
} from "./reviewModel.ts";
import { createHttpReviewTransport, createReviewController } from "./reviewSaveController.ts";

const controlClass = "min-h-11 pointer-coarse:min-h-[44px] min-w-0 border border-border-strong bg-bg px-2.5 py-1.5 text-step--1 text-ink outline-accent aria-disabled:opacity-60";

function ActionButton({ label, ariaLabel, busy, onClick }: Readonly<{
  label: string; ariaLabel?: string; busy: boolean; onClick: () => void;
}>): React.JSX.Element {
  return <Button type="button" variant="outline" size="sm" className="min-h-11 min-w-11 px-2.5"
    aria-label={ariaLabel} disabled={busy} onClick={onClick}>{label}</Button>;
}

type EditFn = (next: ReviewModelSettings, parsed?: ReturnType<typeof parseReview>) => void;
function preferredEffort(provider: ReviewModelProvider, model: string, effort: string, feeds: readonly MachineFeed[]): string {
  const choices = reviewEffortChoices(provider, model, feeds);
  return choices.includes(effort) ? effort : choices[0] ?? effort;
}
function ModelInput({ label, provider, model, busy, commit }: Readonly<{
  label: string; provider: ReviewModelProvider; model: string; busy: boolean; commit: (model: string) => void;
}>): React.JSX.Element {
  return <input key={`${provider}:${model}`} aria-label={label} className={`${controlClass} min-w-[10rem] flex-1 font-mono`} list={`review-model-options-${provider}`}
    defaultValue={model} readOnly={busy} spellCheck={false}
    onBlur={(event) => { if (!busy && globalThis.document.hasFocus()) commit(event.currentTarget.value.trim()); }}
    onKeyDown={(event) => {
      if (!busy && event.key === "Enter") { event.preventDefault(); commit(event.currentTarget.value.trim()); }
      if (event.key === "Escape") event.currentTarget.value = model;
    }} />;
}

function ReviewRowControl({ listLabel, list, index, row, document, saved, feeds, serverNotOffered, busy, onEdit, warn }: Readonly<{
  listLabel: string; list: ReviewListKey; index: number; row: ReviewRow; document: ReviewModelSettings; saved: ReviewModelSettings | null;
  feeds: readonly MachineFeed[]; serverNotOffered: readonly ReviewNotOffered[]; busy: boolean; onEdit: EditFn; warn: (message: string) => void;
}>): React.JSX.Element {
  const title = `${listLabel} row ${index + 1}`;
  const effortChoices = reviewEffortChoices(row.provider, row.model, feeds);
  const notOffered = isReviewRowNotOffered(row, feeds, serverNotOffered);
  return <li className="grid gap-1.5 border-t border-border py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-5 shrink-0 font-mono text-step--1 text-ink-3">{index + 1}</span>
        <select aria-label={`${title} provider`} className={`${controlClass} w-28 shrink-0`} value={row.provider} aria-disabled={busy || undefined}
          onChange={(event) => {
            if (busy) return;
            const provider = event.currentTarget.value as ReviewModelProvider;
            const choice = chooseReviewProvider(document, list, index, provider, feeds, saved, serverNotOffered);
            if (choice === undefined) warn(`No available ${REVIEW_PROVIDER_LABELS[provider]} model for ${listLabel}`);
            else onEdit(choice.next, choice.parsed);
          }}>
          {REVIEW_PROVIDERS.map((provider) => <option key={provider} value={provider}>{REVIEW_PROVIDER_LABELS[provider]}</option>)}
        </select>
        <ModelInput label={`${title} model`} provider={row.provider} model={row.model} busy={busy} commit={(model) => {
          if (model !== row.model) onEdit(replaceRow(document, list, index, { ...row, model,
            effort: preferredEffort(row.provider, model, row.effort, feeds) }));
        }} />
        <select aria-label={`${title} effort`} className={`${controlClass} w-28 shrink-0`} value={row.effort} aria-disabled={busy || undefined} disabled={effortChoices.length === 0}
          onChange={(event) => { if (!busy) onEdit(replaceRow(document, list, index, { ...row, effort: event.currentTarget.value })); }}>
          {effortChoices.some((effort) => effort === row.effort) ? null : <option value={row.effort} disabled>{row.effort}</option>}
          {effortChoices.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
        <label className="inline-flex min-h-11 pointer-coarse:min-h-[44px] cursor-pointer items-center gap-2 text-step--1 text-ink has-[:disabled]:opacity-60 has-[[aria-disabled=true]]:opacity-60">
          <input type="checkbox" role="switch" aria-label={`${title} on`} checked={row.on} aria-disabled={busy || undefined}
            onChange={() => { if (!busy) onEdit(replaceRow(document, list, index, { ...row, on: !row.on })); }} /><span>On</span>
        </label>
        <ActionButton label="Remove" ariaLabel={`Remove ${title}`} busy={busy} onClick={() => onEdit(withoutRow(document, list, index))} />
      </div>
      {notOffered ? <p className="m-0 pl-0 text-step--1 text-caution sm:pl-7">{NOT_OFFERED_LABEL}</p> : null}
    </li>;
}

function AddRowForm({ listLabel, list, document, feeds, busy, onEdit, onCancel }: Readonly<{
  listLabel: string; list: ReviewListKey; document: ReviewModelSettings; feeds: readonly MachineFeed[]; busy: boolean; onEdit: EditFn; onCancel: () => void;
}>): React.JSX.Element {
  const [provider, setProvider] = useState<ReviewModelProvider>("codex");
  const [model, setModel] = useState(""); const [effort, setEffort] = useState("high");
  const choices = reviewModelChoices(provider, document, feeds);
  const effortChoices = reviewEffortChoices(provider, model.trim() || choices[0] || "", feeds);
  const effectiveEffort = effortChoices.some((entry) => entry === effort) ? effort : (effortChoices[0] ?? "");
  const submit = (event: FormEvent<HTMLFormElement>): void => { event.preventDefault();
    if (!busy && model.trim() !== "" && effectiveEffort !== "") {
      onEdit(appendRow(document, list, { provider, model: model.trim(), effort: effectiveEffort, on: true })); onCancel(); } };
  return <form onSubmit={submit} className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
      <select aria-label={`New ${listLabel} provider`} className={`${controlClass} w-28 shrink-0`} value={provider} aria-disabled={busy || undefined}
        onChange={(event) => { if (!busy) setProvider(event.currentTarget.value as ReviewModelProvider); }}>
        {REVIEW_PROVIDERS.map((entry) => <option key={entry} value={entry}>{REVIEW_PROVIDER_LABELS[entry]}</option>)}
      </select>
      <input aria-label={`New ${listLabel} model`} className={`${controlClass} min-w-[10rem] flex-1 font-mono`} list={`review-model-options-${provider}`}
        placeholder="Model name" value={model} readOnly={busy} aria-disabled={busy || undefined} spellCheck={false}
        onChange={(event) => { if (!busy) setModel(event.currentTarget.value); }} />
      <select aria-label={`New ${listLabel} effort`} className={`${controlClass} w-28 shrink-0`} value={effectiveEffort} aria-disabled={busy || undefined} disabled={effortChoices.length === 0}
        onChange={(event) => { if (!busy) setEffort(event.currentTarget.value); }}>
        {effortChoices.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
      </select>
      <Button type="submit" size="sm" className="min-h-11 min-w-11 px-2.5 aria-disabled:opacity-60" aria-disabled={busy || undefined} disabled={model.trim() === "" || effectiveEffort === ""}>Add</Button>
      <ActionButton label="Cancel" busy={busy} onClick={onCancel} />
    </form>;
}

function ConventionsControl({ document, feeds, serverNotOffered, busy, onEdit }: Readonly<{
  document: ReviewModelSettings; feeds: readonly MachineFeed[]; serverNotOffered: readonly ReviewNotOffered[]; busy: boolean; onEdit: EditFn;
}>): React.JSX.Element {
  const current = document.conventions;
  const effortChoices = reviewEffortChoices("claude", current.model, feeds);
  return <section aria-label="Conventions" className="grid gap-2 border-t border-border pt-4">
      <h3 className="m-0 text-step-0 font-semibold text-ink">Conventions</h3>
      <div className="flex flex-wrap items-center gap-2">
        <ModelInput label="Conventions model" provider="claude" model={current.model} busy={busy} commit={(model) => {
          if (model !== current.model) onEdit({ ...document, conventions: { model, effort: preferredEffort("claude", model, current.effort, feeds) } });
        }} />
        <select aria-label="Conventions effort" className={`${controlClass} w-28 shrink-0`} value={current.effort} aria-disabled={busy || undefined} disabled={effortChoices.length === 0}
          onChange={(event) => { if (!busy) onEdit({ ...document, conventions: { model: current.model, effort: event.currentTarget.value } }); }}>
          {effortChoices.some((effort) => effort === current.effort) ? null : <option value={current.effort} disabled>{current.effort}</option>}
          {effortChoices.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </div>
      {isReviewRowNotOffered({ ...current, provider: "claude", on: true }, feeds, serverNotOffered) ? <p className="m-0 text-step--1 text-caution">{NOT_OFFERED_LABEL}</p> : null}
    </section>;
}

export function ReviewModelSettingsSection({ accessToken, feeds }: Readonly<{
  accessToken?: string | undefined; feeds: readonly MachineFeed[];
}>): React.JSX.Element {
  const controller = useMemo(() => createReviewController(createHttpReviewTransport(accessToken)), [accessToken]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useEffect(() => { const onFocus = (): void => { void controller.load(); };
    onFocus();
    window.addEventListener("focus", onFocus); return () => window.removeEventListener("focus", onFocus); }, [controller]);
  const [addingList, setAddingList] = useState<ReviewListKey | undefined>(undefined);
  const [activeList, setActiveList] = useState<ReviewListKey | "conventions">("full");
  const { displayed, saving: busy } = state;
  const statusText = state.phase === "loading" ? "Loading review model settings" : state.notice;
  return <section aria-busy={busy || state.phase === "loading"} className="grid grid-cols-[minmax(0,1fr)] gap-5 border border-border-strong p-5 sm:p-7" aria-labelledby="review-models-heading">
      <div className="sticky top-0 z-10 grid gap-2 border-b border-border bg-bg py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="review-models-heading" className="m-0 text-step-1 font-semibold">Review models</h2>
          <div className="flex flex-wrap items-center gap-2">
            {state.canRetry ? <ActionButton label="Retry save" busy={busy} onClick={() => { void controller.retry(); }} /> : null}
            {state.canUndo && state.phase === "ready" ? <ActionButton label="Undo" busy={busy} onClick={() => { void controller.undo(); }} /> : null}
            {state.saved !== null ? <ActionButton label="Reset to defaults" busy={busy} onClick={() => { void controller.reset(); }} /> : null}
          </div>
        </div>
        <p className="m-0 text-step--1 text-ink-2">Models that review changes and check approaches. Changes save at once.</p>
        {statusText === undefined ? null : <p className={`m-0 text-step--1 ${state.phase === "unreadable" ? "text-caution" : "text-ink-2"}`} role="status">{statusText}</p>}
        {state.issues.length > 0 ? <ul role="alert" className="m-0 text-step--1 text-caution">{state.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : null}
      </div>
      {state.phase === "unreadable" ? <ActionButton label="Try again" busy={busy} onClick={() => { void controller.load(); }} /> : null}
      {state.phase === "ready" && displayed !== null ? (
        <>
          {REVIEW_PROVIDERS.map((provider) => (
            <datalist key={provider} id={`review-model-options-${provider}`}>{reviewModelChoices(provider, displayed, feeds).map((name) => <option key={name} value={name} />)}</datalist>))}
          <div role="tablist" aria-label="Review rosters" className="flex flex-wrap gap-1 border-b border-border">
            {[...REVIEW_LISTS.map(({ key, label }) => ({ key: key as ReviewListKey | "conventions", label })), { key: "conventions" as const, label: "Conventions" }].map(({ key, label }) => (
              <button key={key} type="button" role="tab" id={`review-tab-${key}`} aria-selected={key === activeList} aria-controls={`review-panel-${key}`}
                className={`min-h-11 pointer-coarse:min-h-[44px] shrink-0 cursor-pointer border-0 border-b-2 bg-transparent px-3 text-step-0 ${key === activeList ? "border-accent font-semibold text-accent" : "border-transparent text-ink-2"}`}
                onClick={() => setActiveList(key)}>{label}</button>
            ))}
          </div>
          {activeList === "conventions" ? (
            <div role="tabpanel" id="review-panel-conventions" aria-labelledby="review-tab-conventions">
              <ConventionsControl document={displayed} feeds={feeds} serverNotOffered={state.notOffered} busy={busy} onEdit={controller.edit} />
            </div>
          ) : REVIEW_LISTS.filter(({ key }) => key === activeList).map(({ key, label }) => (
              <div key={key} role="tabpanel" id={`review-panel-${key}`} aria-labelledby={`review-tab-${key}`}>
                <section aria-label={label} className="grid gap-2">
                  <h3 className="m-0 text-step-0 font-semibold text-ink">{label}</h3>
                  <ol className="m-0 grid list-none p-0">{displayed[key].map((row, index) => (
                    <ReviewRowControl key={`${key}:${String(index)}`} listLabel={label} list={key} index={index} row={row} document={displayed} saved={state.saved}
                      feeds={feeds} serverNotOffered={state.notOffered} busy={busy} onEdit={controller.edit} warn={controller.warn} />))}</ol>
                  {addingList === key
                    ? <AddRowForm listLabel={label} list={key} document={displayed} feeds={feeds} busy={busy} onEdit={controller.edit} onCancel={() => setAddingList(undefined)} />
                    : <ActionButton label="Add row" busy={busy} onClick={() => setAddingList(key)} />}
                </section>
              </div>
          ))}
        </>
      ) : null}
    </section>;
}
