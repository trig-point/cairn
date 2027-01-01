import { useRef, useState } from "react";
import type { WorkflowOverride } from "@cairn/contract/tracked-work";
import type { ProjectDetail } from "@cairn/contract/tracked-work-page";

import type { WorkflowSave } from "../transport/index.ts";
import { SAVE_TEXT } from "./railText.ts";

export interface WorkflowSettingChoice {
  readonly onSet: (itemId: string, value: WorkflowOverride | null) => Promise<WorkflowSave>;
}

const unreadProblem = (workflow: ProjectDetail["workflow"]) =>
  workflow?.problems.some((problem) => problem.kind === "access" || (problem.kind === "read" && problem.absent !== true)) ?? false;

/** Short label saying where a project's post-merge statuses come from. */
export function workflowSourceText(workflow: ProjectDetail["workflow"]): string {
  const source = workflow?.source;
  const empty = (workflow?.statuses.length ?? 0) === 0;
  if (source?.kind === "repository") return empty ? `${source.repository} (${unreadProblem(workflow) ? "not read" : "none"})` : source.repository;
  if (source?.kind === "statuses") return "Project list";
  if (workflow === undefined) return "Not read";
  if (empty) return unreadProblem(workflow) ? "Not read" : "None";
  return "Project repository";
}

type Mode = "repository" | "statuses";
type SaveState =
  | { readonly kind: "none" | "saving" }
  | { readonly kind: "saved" | "unknown"; readonly over: ProjectDetail["workflow"] }
  | { readonly kind: "refused"; readonly reason: string; readonly fieldPath: string | null };
type Draft = Readonly<{ mode: Mode; repository: string; onMerge: string; statuses: string; onDeploy: string; onVerify: string }>;

const KNOWN_FIELDS = new Set(["repository", "postMerge.onMerge", "postMerge.statuses", "postMerge.onDeploy", "postMerge.onVerify"]);
const draftFrom = (source: WorkflowOverride | undefined): Draft => source?.kind === "statuses"
  ? { mode: "statuses", repository: "", onMerge: source.postMerge.onMerge, statuses: source.postMerge.statuses?.join(", ") ?? "", onDeploy: source.postMerge.onDeploy ?? "", onVerify: source.postMerge.onVerify ?? "" }
  : { mode: "repository", repository: source?.repository ?? "", onMerge: "", statuses: "", onDeploy: "", onVerify: "" };

export function draftValue(draft: Draft): WorkflowOverride {
  if (draft.mode === "repository") return { kind: "repository", repository: draft.repository.trim() };
  const list = draft.statuses.split(",").map((part) => part.trim()).filter((part) => part !== "");
  const onDeploy = draft.onDeploy.trim();
  const onVerify = draft.onVerify.trim();
  return { kind: "statuses", postMerge: { ...(list.length === 0 ? {} : { statuses: list }), onMerge: draft.onMerge.trim(),
    ...(onDeploy === "" ? {} : { onDeploy }), ...(onVerify === "" ? {} : { onVerify }) } };
}

const isKnownPath = (path: string | null) => path !== null && (KNOWN_FIELDS.has(path) || path.startsWith("postMerge.statuses."));
const fieldError = (save: SaveState, field: string) => save.kind === "refused"
  && (save.fieldPath === field || (field === "postMerge.statuses" && save.fieldPath?.startsWith("postMerge.statuses.") === true)) ? save.reason : null;
const formError = (save: SaveState) => save.kind === "unknown" ? SAVE_TEXT.unknown
  : save.kind === "refused" && !isKnownPath(save.fieldPath) ? save.reason : null;

export function WorkflowSetting({ itemId, workflow, choice }: { readonly itemId: string; readonly workflow: ProjectDetail["workflow"]; readonly choice?: WorkflowSettingChoice | undefined }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(workflow?.source));
  const [save, setSave] = useState<SaveState>({ kind: "none" });
  const shown = useRef(workflow);
  shown.current = workflow;
  const saving = save.kind === "saving";
  const current = (save.kind === "saved" || save.kind === "unknown") && save.over !== workflow ? { kind: "none" } as const : save;
  const submit = (value: WorkflowOverride | null) => {
    if (choice === undefined) return;
    setSave({ kind: "saving" });
    void choice.onSet(itemId, value).then((outcome) => {
      if (outcome.kind === "refused") return setSave({ kind: "refused", reason: outcome.reason ?? SAVE_TEXT.refused, fieldPath: outcome.fieldPath });
      setSave({ kind: outcome.kind, over: shown.current });
      if (outcome.kind === "saved") setEditing(false);
    });
  };
  const open = () => { setDraft(draftFrom(workflow?.source)); setSave({ kind: "none" }); setEditing(true); };
  const update = (patch: Partial<Draft>) => { setDraft((previous) => ({ ...previous, ...patch })); };
  const statusLine = current.kind === "saved" ? "Saved" : formError(current);
  const renderField = (key: keyof Omit<Draft, "mode">, label: string, path: string, placeholder?: string) => {
    const error = fieldError(current, path);
    return (
      <label className="tracked-work-project__workflow-field">
        {label}
        <input type="text" value={draft[key]} disabled={saving} placeholder={placeholder} aria-invalid={error !== null || undefined} onChange={(event) => { update({ [key]: event.target.value }); }} />
        {error === null ? null : <span role="status" className="tracked-work-project__workflow-error">{error}</span>}
      </label>
    );
  };
  return (
    <div className="tracked-work-project__workflow">
      <div className="tracked-work-project__workflow-summary">
        <span className="tracked-work-project__meta">Post-merge: {workflowSourceText(workflow)}</span>
        {choice === undefined || editing ? null : (
          <>
            <button type="button" className="tracked-work-project__details-toggle" disabled={saving} onClick={open}>Edit</button>
            {workflow?.source === undefined ? null : <button type="button" className="tracked-work-project__details-toggle" disabled={saving} onClick={() => { submit(null); }}>Clear</button>}
          </>
        )}
        {editing || statusLine === null ? null : <span role="status" className="tracked-work-project__meta">{statusLine}</span>}
      </div>
      {!editing ? null : (
        <form className="tracked-work-project__workflow-form" onSubmit={(event) => { event.preventDefault(); submit(draftValue(draft)); }}>
          <label className="tracked-work-project__workflow-field">
            Source
            <select value={draft.mode} disabled={saving} onChange={(event) => { update({ mode: event.target.value === "statuses" ? "statuses" : "repository" }); setSave({ kind: "none" }); }}>
              <option value="repository">Repository</option>
              <option value="statuses">Own list</option>
            </select>
          </label>
          {draft.mode === "repository"
            ? renderField("repository", "Repository", "repository", "owner/name")
            : <>{renderField("onMerge", "On merge", "postMerge.onMerge")}{renderField("statuses", "Other statuses", "postMerge.statuses", "Comma-separated")}{renderField("onDeploy", "On deploy", "postMerge.onDeploy")}{renderField("onVerify", "On verify", "postMerge.onVerify")}</>}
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
