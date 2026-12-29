import { useMemo, type ReactNode } from "react";
import type { WorkflowChangeView, WorkflowPress, WorkflowSending, WorkflowText, WorkflowUnproven } from "@cairn/contract/workflow-change-view";

import { Button } from "../../shared/ui/button.tsx";
import { UpdateDiff } from "../../shared/ui/update-diff.tsx";
import { exactLine, ExactText, textRows } from "./exact-text.tsx";
import { HandedIn } from "./list.tsx";

/** Why Send is off, or undefined. `stale` means the shown answer may no longer be the host's. */
export function sendBlock(view: Pick<WorkflowChangeView, "complete" | "digest">, sending: WorkflowSending, stale: boolean): string | undefined {
  if (stale) return "Out of date. Reload the page.";
  if (!view.complete || view.digest === null) return "The comparison is incomplete.";
  if (sending.state === "not-set-up") return "Sending isn't set up.";
  if (sending.state === "running") return "Another send is running.";
  if (sending.state === "unproven") return "Handing back access isn't proven.";
  return undefined;
}

const LIMITS = [
  "Send can run the workflow with repository keys, before review.",
  "Agents can reuse any workflow text already in the repository.",
  "A program controlling your browser could press Send.",
];

const mode = (value: number | null): string => value === null ? "none" : value.toString(8).padStart(6, "0");

/** `missing` is what an absent side says. */
function Comparison({ title, before, after, missing }: Readonly<{
  title: string; before: WorkflowText; after: string | WorkflowText; missing: string;
}>): React.JSX.Element {
  // An unreadable side counts as empty, so the other side still shows in full.
  const next = typeof after === "string" ? after : after.kind === "text" ? after.text : "";
  const unreadable = before.kind === "unreadable" || (typeof after !== "string" && after.kind === "unreadable");
  const previous = before.kind === "text" ? before.text : "";
  // The page renders again on every list read, and a comparison can take most of a second.
  const shown = useMemo(() => textRows(previous, next), [previous, next]);
  const note = unreadable ? "Could not be read" : before.kind === "absent" ? missing : undefined;
  return <section className="min-w-0 rounded border border-border">
    <h4 className="m-0 border-b border-border px-2 py-1 text-step--1">{title}</h4>
    {note !== undefined && <p className="m-0 px-2 text-ink-2">{note}</p>}
    {!shown.compared && <p className="m-0 px-2 text-ink-2">Too different to compare. Both shown whole.</p>}
    {!unreadable && shown.rows.length === 0 && <p className="m-0 px-2 text-ink-2">No text</p>}
    <UpdateDiff rows={shown.rows} render={exactLine} />
  </section>;
}

function HandedInFile({ file }: Readonly<{ file: WorkflowChangeView["files"][number] }>): React.JSX.Element {
  const after = file.newText ?? { kind: "absent" as const };
  return <article className="grid min-w-0 gap-2">
    <h3 className="m-0 font-mono text-step--1 break-all"><ExactText text={file.path} /> ({file.change})</h3>
    {file.headMode !== null && file.headMode !== 0o100644 && <p className="m-0 text-ink-2">Mode {mode(file.headMode)}</p>}
    <Comparison title="Against the branch head" before={file.head} after={after} missing="Not on the branch" />
    <Comparison title="Against the default branch" before={file.default} after={after} missing="Not on the default branch" />
  </article>;
}

function OtherFile({ file }: Readonly<{ file: WorkflowChangeView["otherFiles"][number] }>): React.JSX.Element {
  return <article className="grid min-w-0 gap-2">
    <h3 className="m-0 font-mono text-step--1 break-all"><ExactText text={file.path} /> ({file.change}{file.folder ? ", folder" : ""})</h3>
    {file.headMode !== file.defaultMode && <p className="m-0 text-ink-2">Mode {mode(file.defaultMode)} → {mode(file.headMode)}</p>}
    {file.texts === undefined ? <p className="m-0 text-ink-2">Text not shown</p>
      : <Comparison title="Default branch to this branch" before={file.texts.default} after={file.texts.head} missing="Not on the default branch" />}
  </article>;
}

const OUTCOMES: Readonly<Record<WorkflowPress["outcome"], string>> = {
  sent: "Sent", "not-sent": "Not sent", unknown: "Not known whether it was sent.",
};

/** The last press: sending, the commit and handing back are reported apart. */
function PressResult({ press }: Readonly<{ press: WorkflowPress }>): React.JSX.Element {
  return <section className="break-words" aria-label="Last send">
    <p className="m-0">{OUTCOMES[press.outcome]}</p>
    {press.reason !== null && <p className="m-0"><ExactText text={press.reason} /></p>}
    {press.commit !== null ? <p className="m-0">Commit <code className="break-all">{press.commit}</code></p>
      : press.outcome === "not-sent" && <p className="m-0">No commit</p>}
    <p className="m-0">{press.handedBack ? "Access handed back" : press.cleared === true ? "Access cleared" : "Handing back not proven"}</p>
  </section>;
}

export function SendingUnavailable(): React.JSX.Element {
  return <p className="m-0 text-ink-2" role="status">Sending to GitHub doesn&apos;t work on this page yet.</p>;
}

/** Also on the list page, so a discarded change can't take the buttons with it. */
export function UnprovenAccess({ unproven, busy, onHandBack, onRemoved }: Readonly<{
  unproven: WorkflowUnproven; busy: boolean; onHandBack: ((pressId: string) => void) | undefined; onRemoved: (pressId: string) => void;
}>): React.JSX.Element {
  return <div className="flex flex-wrap items-center gap-3">
    <a className="inline-flex min-h-11 items-center underline" href={unproven.settingsUrl} target="_blank" rel="noreferrer">Open GitHub settings</a>
    {onHandBack !== undefined && <Button variant="outline" disabled={busy} onClick={() => onHandBack(unproven.pressId)}>Hand access back</Button>}
    <Button variant="outline" disabled={busy} onClick={() => onRemoved(unproven.pressId)}>I removed it</Button>
    {unproven.problem !== undefined && <p className="m-0" role="status"><ExactText text={unproven.problem} /></p>}
  </div>;
}

export type ChangeDetailsProps = Readonly<{
  view: WorkflowChangeView;
  sending: WorkflowSending;
  lastPress: WorkflowPress | null;
  stale: boolean;
  busy: boolean;
  /** Undefined where the page can't send; it says so instead of showing the button. */
  onSend: ((digest: string) => void) | undefined;
  onRemoved: (pressId: string) => void;
  onHandBack: ((pressId: string) => void) | undefined;
  /** Buttons beside Send. */
  children?: ReactNode;
}>;

export function ChangeDetails({ view, sending, lastPress, stale, busy, onSend, onRemoved, onHandBack, children }: ChangeDetailsProps): React.JSX.Element {
  const blocked = sendBlock(view, sending, stale);
  // A sent change has moved its own branch, so there is nothing left to compare, send or discard.
  const sent = lastPress?.outcome === "sent";
  return <div className="grid min-w-0 grid-cols-1 gap-5">
    <h2 className="m-0 break-words text-step-2"><ExactText text={view.title} /></h2>
    <dl className="m-0 grid grid-cols-1 gap-1 break-words">
      <div><dt className="text-ink-2">Repository</dt><dd className="m-0"><ExactText text={view.repository} /></dd></div>
      <div><dt className="text-ink-2">Branch</dt><dd className="m-0"><ExactText text={view.branch} /></dd></div>
      <div><dt className="text-ink-2">Ticket</dt><dd className="m-0"><ExactText text={view.ticket ?? "None"} /></dd></div>
      <div><dt className="text-ink-2">Handed in</dt><dd className="m-0"><HandedIn change={view} /></dd></div>
      <div>
        <dt className="text-ink-2">Commit message</dt>
        <dd className="m-0 rounded border border-border py-2" data-commit-message="">
          <UpdateDiff rows={view.commitMessage.split("\n").map((text) => ({ type: "ctx", text }))} render={exactLine} />
        </dd>
      </div>
    </dl>
    {!sent && view.missing.length > 0 && <ul className="m-0 list-none p-0 text-needs-human [overflow-wrap:anywhere]" role="alert">
      {view.missing.map((sentence, index) => <li key={index}><ExactText text={sentence} /></li>)}
    </ul>}
    {view.files.map((file) => <HandedInFile key={file.path} file={file} />)}
    <h2 className="m-0 text-step-1">Other differences from the default branch under .github/workflows and .github/actions</h2>
    {view.otherFiles.length === 0 ? <p className="m-0">{view.complete ? "None" : "Unknown"}</p>
      : view.otherFiles.map((file) => <OtherFile key={file.path} file={file} />)}
    {lastPress !== null && <PressResult press={lastPress} />}
    <ul className="m-0 list-none p-0 text-ink-2">{LIMITS.map((limit) => <li key={limit}>{limit}</li>)}</ul>
    {sending.state === "unproven" && <UnprovenAccess unproven={sending} busy={busy} onHandBack={onHandBack} onRemoved={onRemoved} />}
    {!sent && <div className="flex flex-wrap items-center gap-3">
      {onSend !== undefined && <Button disabled={busy || blocked !== undefined} onClick={() => { if (view.digest !== null) onSend(view.digest); }}>Send to GitHub</Button>}
      {children}
    </div>}
    {onSend === undefined && (!sent || sending.state === "unproven") && <SendingUnavailable />}
    {onSend !== undefined && !sent && blocked !== undefined && <p className="m-0 text-ink-2" role="status">{blocked}</p>}
  </div>;
}
