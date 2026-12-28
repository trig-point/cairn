import type { ReactNode } from "react";
import type { WorkflowChangeList } from "@cairn/contract/workflow-change-view";

import { formatEastern } from "../../shared/easternTime.ts";
import { ExactText } from "./exact-text.tsx";

type Listed = WorkflowChangeList["changes"][number];

const hasNewer = (change: Listed, all: readonly Listed[]) => all.some((other) =>
  other.repository === change.repository && other.branch === change.branch && Date.parse(other.handedInAt) > Date.parse(change.handedInAt));

export function HandedIn({ change }: Readonly<{ change: Pick<Listed, "handedInBy" | "handedInAt"> }>): React.JSX.Element {
  return <>
    <ExactText text={change.handedInBy ?? "Unknown agent"} /> · <time dateTime={change.handedInAt}>{formatEastern(change.handedInAt)}</time>
  </>;
}

export function WorkflowChangeRows({ changes, open }: Readonly<{
  changes: readonly Listed[];
  /** The link to one change's page, around its title. */
  open: (id: string, title: ReactNode) => ReactNode;
}>): React.JSX.Element {
  if (changes.length === 0) return <p>No waiting changes</p>;
  return <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0">
    {changes.map((change) => <li className="min-w-0 rounded border border-border p-4 break-words" key={change.id}>
      {open(change.id, <ExactText text={change.title} />)}
      <p className="m-0 font-mono text-step--1"><ExactText text={change.repository} /> · <ExactText text={change.branch} /></p>
      <p className="m-0 text-ink-2"><HandedIn change={change} /></p>
      {hasNewer(change, changes) && <p className="m-0 text-caution">A newer change for this branch is open</p>}
    </li>)}
  </ul>;
}
