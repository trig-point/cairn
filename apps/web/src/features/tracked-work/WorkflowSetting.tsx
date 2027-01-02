import { useRef, useState } from "react";
import type { WorkflowOverride } from "@cairn/contract/tracked-work";
import type { ProjectDetail } from "@cairn/contract/tracked-work-page";

import type { WorkflowSave } from "../transport/index.ts";
import { effectiveWorkflow, SAVE_TEXT, workflowDraftValue, workflowSourceText, type WorkflowSaveState } from "./railText.ts";

export interface WorkflowSettingChoice {
  readonly onSet: (itemId: string, value: WorkflowOverride | null) => Promise<WorkflowSave>;
}

type Mode = "repository" | "statuses";
type Draft = Readonly<{ mode: Mode; repository: string; onMerge: string; statuses: string; onDeploy: string; onVerify: string }>;

const KNOWN_FIELDS = new Set(["repository", "postMerge.onMerge", "postMerge.statuses", "postMerge.onDeploy", "postMerge.onVerify"]);
const draftFrom = (source: WorkflowOverride | undefined): Draft => source?.kind === "statuses"
  ? { mode: "statuses", repository: "", onMerge: source.postMerge.onMerge, statuses: source.postMerge.statuses?.join("\n") ?? "", onDeploy: source.postMerge.onDeploy ?? "", onVerify: source.postMerge.onVerify ?? "" }
  : { mode: "repository", repository: source?.repository ?? "", onMerge: "", statuses: "", onDeploy: "", onVerify: "" };

const isKnownPath = (path: string | null) => path !== null && (KNOWN_FIELDS.has(path) || path.startsWith("postMerge.statuses."));
const fieldError = (save: WorkflowSaveState, field: string) => save.kind === "refused"
  && (save.fieldPath === field || (field === "postMerge.statuses" && save.fieldPath?.startsWith("postMerge.statuses.") === true)) ? save.reason : null;
const formError = (save: WorkflowSaveState) => save.kind === "unknown" ? SAVE_TEXT.unknown
  : save.kind === "refused" && !isKnownPath(save.fieldPath) ? save.reason : null;

export function WorkflowSetting({ itemId, workflow, choice }: { readonly itemId: string; readonly workflow: ProjectDetail["workflow"]; readonly choice?: WorkflowSettingChoice | undefined }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(workflow?.source));
  const [save, setSave] = useState<WorkflowSaveState>({ kind: "none" });
  const shown = useRef(workflow);
  shown.current = workflow;
  const saving = save.kind === "saving";
  const current = (save.kind === "saved" || save.kind === "unknown") && save.over !== workflow ? { kind: "none" } as const : save;
  const display = effectiveWorkflow(workflow, current);
  const submit = (value: WorkflowOverride | null) => {
    if (choice === undefined) return;
    setSave({ kind: "saving" });
    void choice.onSet(itemId, value).then((outcome) => {
      if (outcome.kind === "refused") return setSave({ kind: "refused", reason: outcome.reason ?? SAVE_TEXT.refused, fieldPath: outcome.fieldPath });
      setSave({ kind: outcome.kind, value, over: shown.current });
      if (outcome.kind === "saved") setEditing(false);
    });
  };
  const open = () => { setDraft(draftFrom(display?.source)); setSave({ kind: "none" }); setEditing(true); };
  const update = (patch: Partial<Draft>) => { setDraft((previous) => ({ ...previous, ...patch })); };
  const statusLine = current.kind === "saved" ? "Saved" : formError(current);
  const renderField = (key: keyof Omit<Draft, "mode">, label: string, path: string, placeholder?: string, multiline = false) => {
    const error = fieldError(current, path);
    const props = { value: draft[key], disabled: saving, placeholder, "aria-invalid": error !== null || undefined };
    return (
      <label className="tracked-work-project__workflow-field">
        {label}
        {multiline
          ? <textarea rows={2} {...props} onChange={(event) => { update({ [key]: event.target.value }); }} />
          : <input type="text" {...props} onChange={(event) => { update({ [key]: event.target.value }); }} />}
        {error === null ? null : <span role="status" className="tracked-work-project__workflow-error">{error}</span>}
      </label>
    );
  };
  return (
    <div className="tracked-work-project__workflow">
      <div className="tracked-work-project__workflow-summary">
        <span className="tracked-work-project__meta">Post-merge: {workflowSourceText(display)}</span>
        {choice === undefined || editing ? null : (
          <>
            <button type="button" className="tracked-work-project__details-toggle" disabled={saving} onClick={open}>Edit</button>
            {display?.source === undefined ? null : <button type="button" className="tracked-work-project__details-toggle" disabled={saving} onClick={() => { submit(null); }}>Clear</button>}
          </>
        )}
        {editing || statusLine === null ? null : <span role="status" className="tracked-work-project__meta">{statusLine}</span>}
      </div>
      {!editing ? null : (
        <form className="tracked-work-project__workflow-form" onSubmit={(event) => { event.preventDefault(); submit(workflowDraftValue(draft)); }}>
          <label className="tracked-work-project__workflow-field">
            Source
            <select value={draft.mode} disabled={saving} onChange={(event) => { update({ mode: event.target.value === "statuses" ? "statuses" : "repository" }); setSave({ kind: "none" }); }}>
              <option value="repository">Repository</option>
              <option value="statuses">Own list</option>
            </select>
          </label>
          {draft.mode === "repository"
            ? renderField("repository", "Repository", "repository", "owner/name")
            : <>{renderField("onMerge", "On merge", "postMerge.onMerge")}{renderField("statuses", "Other statuses (one per line)", "postMerge.statuses", "One per line", true)}{renderField("onDeploy", "On deploy", "postMerge.onDeploy")}{renderField("onVerify", "On verify", "postMerge.onVerify")}</>}
          <div className="tracked-work-project__workflow-actions">
            <button type="submit" className="tracked-work-project__details-toggle" disabled={saving}>Save</button>
            <button type="button" className="tracked-work-project__details-toggle" disabled={saving} onClick={() => { setEditing(false); setSave({ kind: "none" }); }}>Cancel</button>
            {statusLine === null ? null : <span role="status" className="tracked-work-project__workflow-error">{statusLine}</span>}
          </div>
        </form>
      )}
    </div>
  );
}
