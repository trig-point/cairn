import { useState, type FormEvent } from "react";
import type { SavedLaneTemplate } from "@cairn/contract";
import { templateStartable } from "../state.ts";

export interface SavedLaneTemplatesProps {
  readonly templates: readonly SavedLaneTemplate[] | undefined;
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly isSaving?: boolean;
  readonly saveError?: string | null;
}

type SavedLaneTemplatesPanelProps = SavedLaneTemplatesProps & Readonly<{
  disabled?: boolean;
  onStart?: (template: SavedLaneTemplate) => void;
  onSave?: ((id: string) => void) | undefined;
}>;

function TemplateRowContent({ template }: Readonly<{ template: SavedLaneTemplate }>): React.JSX.Element {
  return (
    <>
      <span className="truncate font-medium text-ink">{template.id}</span>
      <span className="flex items-center gap-2 text-step--1 text-ink-2">
        {template.machine === undefined ? null : <span>{template.machine}</span>}
        {template.kind === undefined ? null : <span className="text-ink-3">{template.kind}</span>}
      </span>
      {template.folder === undefined ? null : <span className="truncate text-step--1 text-ink-3">{template.folder}</span>}
    </>
  );
}

function SaveTemplateField({ disabled, isSaving, saveError, onSave }: Readonly<{
  disabled: boolean; isSaving: boolean; saveError: string | null; onSave: (id: string) => void;
}>): React.JSX.Element {
  const [id, setId] = useState("");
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
            <li key={template.id}>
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
            </li>
          ))}
        </ul>
      )}
      {onSave === undefined ? null : <SaveTemplateField disabled={disabled} isSaving={isSaving} saveError={saveError} onSave={onSave} />}
    </aside>
  );
}
