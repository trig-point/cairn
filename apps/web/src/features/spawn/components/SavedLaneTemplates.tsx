import { useState, type FormEvent } from "react";
import type { SavedLaneTemplate } from "@cairn/contract";
import { RoleMark } from "../../../shared/ui/RoleMark.tsx";
import { templateStartable } from "../state.ts";

export interface SavedLaneTemplatesProps {
  readonly templates: readonly SavedLaneTemplate[] | undefined;
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly isSaving?: boolean;
  readonly saveError?: string | null;
  readonly editError?: string | null;
  readonly onRename?: ((id: string, to: string) => void) | undefined;
  readonly onDelete?: ((id: string) => void) | undefined;
}

type SavedLaneTemplatesPanelProps = SavedLaneTemplatesProps & Readonly<{
  disabled?: boolean;
  onStart?: (template: SavedLaneTemplate) => void;
  onSave?: ((id: string) => void) | undefined;
}>;

function TemplateRowContent({ template }: Readonly<{ template: SavedLaneTemplate }>): React.JSX.Element {
  return (
    <>
      <span className="flex min-w-0 items-center gap-2 font-medium text-ink">
        <span className="truncate">{template.id}</span>
        {template.orchestrator === true ? <span className="shrink-0"><RoleMark role="orchestrator" /></span> : null}
      </span>
      <span className="flex min-w-0 items-center gap-2 text-step--1 text-ink-2">
        {template.agentName === undefined || template.agentName === template.id ? null : <span className="truncate">{template.agentName}</span>}
        {template.machine === undefined ? null : <span>{template.machine}</span>}
        {template.kind === undefined ? null : <span className="text-ink-3">{template.kind}</span>}
      </span>
      {template.folder === undefined ? null : <span className="truncate text-step--1 text-ink-3">{template.folder}</span>}
    </>
  );
}

type TemplateStep = Readonly<{ kind: "idle" } | { kind: "delete" } | { kind: "rename"; to: string }>;

/**
 * Takes its step from its owner, so what each button does is testable without a browser.
 * Exported for that test, which loads it through Vite, where Knip cannot see it.
 * @public
 */
export function TemplateActions({ id, step, disabled, onStep, onRename, onDelete }: Readonly<{
  id: string; step: TemplateStep; disabled: boolean; onStep: (step: TemplateStep) => void;
  onRename: ((id: string, to: string) => void) | undefined; onDelete: ((id: string) => void) | undefined;
}>): React.JSX.Element {
  const cancel = <button className="button-quiet" type="button" onClick={() => onStep({ kind: "idle" })}>Cancel</button>;
  if (step.kind === "delete") {
    return (
      <div className="flex flex-wrap items-center gap-2 text-step--1 text-ink-2">
        <span>Delete {id}?</span>
        <button className="button-quiet" type="button" disabled={disabled} onClick={() => { onStep({ kind: "idle" }); onDelete?.(id); }}>Delete</button>
        {cancel}
      </div>
    );
  }
  if (step.kind === "rename") {
    const submit = (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      if (step.to === "") return;
      onStep({ kind: "idle" });
      if (step.to !== id) onRename?.(id, step.to);
    };
    return (
      <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
        <input
          aria-label={`New name for ${id}`}
          className="min-w-0 flex-1 border border-border-strong bg-bg px-3 py-2 text-step--1 text-ink outline-accent"
          value={step.to}
          onChange={(event) => onStep({ kind: "rename", to: event.target.value.replace(/\s/gu, "-") })}
        />
        <button className="button-quiet" type="submit" disabled={disabled || step.to === ""}>Save</button>
        {cancel}
      </form>
    );
  }
  return (
    <div className="flex gap-2">
      {onRename === undefined ? null : <button className="button-quiet" type="button" disabled={disabled} onClick={() => onStep({ kind: "rename", to: id })}>Rename</button>}
      {onDelete === undefined ? null : <button className="button-quiet" type="button" disabled={disabled} onClick={() => onStep({ kind: "delete" })}>Delete</button>}
    </div>
  );
}

function TemplateRowActions(props: Readonly<Omit<Parameters<typeof TemplateActions>[0], "step" | "onStep">>): React.JSX.Element {
  const [step, setStep] = useState<TemplateStep>({ kind: "idle" });
  return <TemplateActions {...props} step={step} onStep={setStep} />;
}

function SaveTemplateField({ disabled, isSaving, saveError, onSave }: Readonly<{
  disabled: boolean; isSaving: boolean; saveError: string | null; onSave: (id: string) => void;
}>): React.JSX.Element {
  const [id, setId] = useState("");
  const [saving, setSaving] = useState(isSaving);
  if (saving !== isSaving) {
    setSaving(isSaving);
    if (saving && !isSaving && saveError === null) setId("");
  }
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (id.trim() !== "") onSave(id.trim());
  };
  return (
    <form className="grid gap-2" onSubmit={submit}>
      <label className="grid gap-1 text-step--1 text-ink-2" htmlFor="save-lane-template-name">
        Save this form as
        <input
          id="save-lane-template-name"
          className="border border-border-strong bg-bg px-3 py-2 text-ink outline-accent"
          value={id}
          disabled={disabled || isSaving}
          onChange={(event) => setId(event.target.value.replace(/\s/gu, "-"))}
          placeholder="m5-dev"
        />
      </label>
      <button className="button-quiet justify-self-start" type="submit" disabled={disabled || isSaving || id.trim() === ""}>
        {isSaving ? "Saving..." : "Save template"}
      </button>
      {saveError === null ? null : <p className="m-0 text-step--1 text-caution" role="alert">{saveError}</p>}
    </form>
  );
}

export function SavedLaneTemplates({
  templates, isLoading, isError, isSaving = false, saveError = null, disabled = false, onStart, onSave,
  editError = null, onRename, onDelete,
}: SavedLaneTemplatesPanelProps): React.JSX.Element {
  return (
    <aside className="grid gap-3 border border-border-strong bg-bg p-4" aria-labelledby="saved-lane-templates-heading" data-walk="spawn-templates">
      <h2 id="saved-lane-templates-heading" className="m-0 text-step-0 font-semibold text-ink">Templates</h2>
      {isError ? (
        <p className="m-0 text-step--1 text-caution" role="alert">Could not load</p>
      ) : isLoading ? (
        <p className="m-0 text-step--1 text-ink-3" role="status">Loading...</p>
      ) : templates === undefined || templates.length === 0 ? (
        <p className="m-0 text-step--1 text-ink-3">No saved templates</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {templates.map((template) => (
            <li key={template.id} className="grid gap-1">
              {onStart !== undefined && templateStartable(template) ? (
                <button
                  type="button"
                  disabled={disabled}
                  title="Start a lane"
                  onClick={() => onStart(template)}
                  className="grid w-full gap-1 border border-border bg-bg px-3 py-2 text-left hover:bg-bg-sunk disabled:opacity-50"
                >
                  <TemplateRowContent template={template} />
                </button>
              ) : (
                <div className="grid gap-1 border border-border bg-bg px-3 py-2">
                  <TemplateRowContent template={template} />
                </div>
              )}
              {onRename === undefined && onDelete === undefined ? null : (
                <TemplateRowActions id={template.id} disabled={disabled} onRename={onRename} onDelete={onDelete} />
              )}
            </li>
          ))}
        </ul>
      )}
      {editError === null ? null : <p className="m-0 text-step--1 text-caution" role="alert">{editError}</p>}
      {onSave === undefined ? null : <SaveTemplateField disabled={disabled} isSaving={isSaving} saveError={saveError} onSave={onSave} />}
    </aside>
  );
}
