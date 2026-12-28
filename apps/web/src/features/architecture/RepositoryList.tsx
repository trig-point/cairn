import { Link } from "@tanstack/react-router";
import { BookMarked, ChevronRight, Circle, CircleCheck, CircleDashed, Contrast, type LucideIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { releaseRepositoryOnboarding, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";

import { formatEastern } from "../../shared/easternTime.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "../../shared/ui/dialog.tsx";
import { ConfirmButton } from "../spawn/index.tsx";
import { OnboardDialog } from "./OnboardDialog.tsx";
import { useRecheck, useRepositoryList, type HostAccess } from "./repositoryQueries.ts";

type State = RepositoryRow["onboarding"]["state"];

const STATUS: Record<State, { readonly word: string; readonly icon: LucideIcon; readonly tone: string }> = {
  onboarded: { word: "Onboarded", icon: CircleCheck, tone: "text-[var(--color-ok)]" },
  onboarding: { word: "Onboarding", icon: Contrast, tone: "text-[var(--color-caution)]" },
  "not-onboarded": { word: "Not onboarded", icon: Circle, tone: "text-ink-2" },
  unread: { word: "Not read yet", icon: CircleDashed, tone: "text-ink-2" },
};

const FILTERS = ["all", "onboarded", "onboarding", "not-onboarded"] as const;

const LINK = "text-accent underline underline-offset-4";

const HEADING = "px-3 py-2 text-left font-normal [font-variant-caps:all-small-caps] tracking-wide text-ink-2";
const CELL = "border-t border-border px-3 py-3 align-top";

const pullRequestText = (url: string): string => {
  const number = /\/pull\/(\d+)$/u.exec(url)?.[1];
  return number === undefined ? "Pull request" : `#${number}`;
};

const PullRequestLink = ({ url }: { readonly url: string }) => <a className={LINK} href={url} target="_blank" rel="noreferrer">{pullRequestText(url)}</a>;

type RowActions = {
  readonly accessToken: string | undefined;
  readonly readAgain: () => void;
  readonly focusList: () => void;
  readonly onOnboard: (repository: string, opener: HTMLElement) => void;
};

/** Frees a repository whose lane will not come back. */
function AllowNewStart({ repository, accessToken, readAgain, focusList }: Omit<RowActions, "onOnboard"> & { readonly repository: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const released = useRef(false);
  const release = useMutation({
    mutationFn: () => releaseRepositoryOnboarding({ repository, accessToken }),
    networkMode: "always",
    onSettled: readAgain,
    onSuccess: (answer) => {
      if (answer.kind !== "answered" || !answer.reply.released) return;
      released.current = true;
      setOpen(false);
      // Closed before the answer: the focus is back on this button, which goes away now.
      if (document.activeElement === trigger.current) focusList();
    },
  });
  const answer = release.data;
  const problem = answer?.kind === "refused" ? answer.line : answer?.kind === "lost" ? "No answer. Try again." : answer?.reply.released === false ? "No start to clear" : null;
  return (
    <Dialog open={open} onOpenChange={(next) => { release.reset(); setOpen(next); }}>
      <DialogTrigger asChild><button ref={trigger} className="button-quiet" type="button" aria-label={`Allow a new start for ${repository}`}>Allow a new start</button></DialogTrigger>
      <DialogContent
        className="grid-cols-[minmax(0,1fr)]"
        showCloseButton={false}
        onCloseAutoFocus={(event) => { if (released.current || trigger.current === null) { event.preventDefault(); focusList(); } }}
      >
        <DialogTitle>Allow a new start?</DialogTitle>
        <DialogDescription>A lane that still runs is not stopped.</DialogDescription>
        {problem === null ? null : <p className="m-0 text-caution" role="alert">{problem}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => { setOpen(false); }}>Cancel</button>
          <ConfirmButton disabled={release.isPending} onConfirm={() => { release.mutate(); }}>Allow</ConfirmButton>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Status({ row, onOnboard, ...actions }: RowActions & { readonly row: RepositoryRow }): React.JSX.Element {
  const { onboarding } = row;
  const { word, icon: Icon, tone } = STATUS[onboarding.state];
  return (
    <div className="grid justify-items-start gap-1">
      <span className={`inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-0.5 ${tone}`}>
        <Icon aria-hidden size={14} />{word}
      </span>
      {onboarding.state !== "onboarding" ? null : (
        <div className="text-ink-2">
          {onboarding.step}
          {onboarding.pullRequest === undefined ? null : <> <PullRequestLink url={onboarding.pullRequest} /></>}
        </div>
      )}
      {row.closedPullRequest === undefined ? null : <div className="text-ink-2">Closed without merging <PullRequestLink url={row.closedPullRequest} /></div>}
      {row.startFailure === undefined ? null : <div className="text-[var(--color-caution)]">{row.startFailure.message}</div>}
      {onboarding.state === "not-onboarded" && row.repository !== CAIRN_SOURCE_REPOSITORY ? (
        <button type="button" aria-label={`Onboard ${row.repository}`} onClick={(event) => { onOnboard(row.repository, event.currentTarget); }}>Onboard</button>
      ) : null}
      {onboarding.state === "onboarding" && onboarding.pullRequest === undefined ? <AllowNewStart repository={row.repository} {...actions} /> : null}
    </div>
  );
}

function Row({ row, ...actions }: RowActions & { readonly row: RepositoryRow }): React.JSX.Element {
  const [owner, name] = row.repository.split("/");
  return (
    <tr data-repository={row.repository}>
      <td className={CELL}>
        <div className="flex gap-2">
          <BookMarked aria-hidden size={16} className="mt-1 shrink-0 text-ink-2" />
          <div className="min-w-0 break-words">
            <div className="font-mono text-ink-2">{owner}</div>
            <div className="text-step-1 font-semibold">{name}</div>
            <div className="text-ink-2">Last used {formatEastern(row.lastSeenAt)}</div>
          </div>
        </div>
      </td>
      <td className={CELL}><Status row={row} {...actions} /></td>
      <td className={CELL}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="grid gap-1">
            {row.lastReadAt === null ? null : <span className="font-mono">Read {formatEastern(row.lastReadAt)}</span>}
            {row.outdatedLinks === undefined ? null : <span className="text-[var(--color-caution)]">{row.outdatedLinks === 1 ? "1 link" : `${row.outdatedLinks} links`} out of date</span>}
            {row.map.state === "could-not-check" ? <span className="text-ink-2">Could not check the map</span> : null}
            {row.map.state === "invalid" ? <details><summary>Map invalid</summary>{row.map.reason}</details> : null}
          </div>
          <Link className={`inline-flex items-center ${LINK}`} to="/architecture" search={{ repo: row.repository }} aria-label={`Open map of ${row.repository}`}>Open map<ChevronRight aria-hidden size={14} /></Link>
        </div>
      </td>
    </tr>
  );
}

/** Every repository the host has on record, in the host's order. */
export function RepositoryList({ access }: { readonly access: HostAccess }): React.JSX.Element {
  // Its own reader of the list, so coming back from a map reads the list again.
  const { data, isPending, isError, refreshing, refetch } = useRepositoryList(access);
  // A failed reread keeps the rows read before.
  const rows = data ?? [];
  const noAnswer = data === undefined || (isError && data.length === 0);
  useRecheck(refreshing || rows.some((row) => row.onboarding.state === "onboarding"), refetch);
  const readAgain = () => { void refetch(); };
  const heading = useRef<HTMLHeadingElement>(null);
  const focusList = () => { heading.current?.focus(); };
  // Held here rather than in the row, which a filter or a new state can remove while the dialog is open.
  const [chosen, setChosen] = useState<{ readonly repository: string; readonly opener: HTMLElement } | null>(null);
  const actions: RowActions = { accessToken: access.accessToken, readAgain, focusList, onOnboard: (repository, opener) => { setChosen({ repository, opener }); } };
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("all");
  const matching = (wanted: (typeof FILTERS)[number]) => rows.filter((row) => wanted === "all" || row.onboarding.state === wanted);
  return (
    <div className="grid gap-3">
      <h1 ref={heading} tabIndex={-1} className="m-0 text-step-2 font-semibold">Repository maps{noAnswer ? null : <> <span className="font-normal text-ink-2">{rows.length}</span></>}</h1>
      {isPending ? <p className="m-0">Loading repositories.</p> : null}
      {isError ? <p className="m-0" role="status">Repository list unavailable.</p> : null}
      {!isError && data?.length === 0 ? <p className="m-0">Start an agent in a repository to list it.</p> : null}
      {rows.length === 0 ? null : <>
        <div role="group" aria-label="Status" className="flex flex-wrap gap-2">
          {FILTERS.map((wanted) => (
            <button key={wanted} type="button" aria-pressed={filter === wanted} className={filter === wanted ? "border-accent!" : ""} onClick={() => { setFilter(wanted); }}>
              {wanted === "all" ? "All" : STATUS[wanted].word} <span className="text-ink-2">{matching(wanted).length}</span>
            </button>
          ))}
        </div>
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={HEADING}>Repository</th>
                <th className={HEADING}>Map status</th>
                <th className={HEADING}>Map</th>
              </tr>
            </thead>
            <tbody>{matching(filter).map((row) => <Row key={row.repository} row={row} {...actions} />)}</tbody>
          </table>
        </div>
        <p className="m-0 text-ink-2">Not listed: older work outside Tracked Work, starts without a checked repository.</p>
      </>}
      {chosen === null ? null : <OnboardDialog {...chosen} focusList={focusList} accessToken={access.accessToken} onSettled={readAgain} onClose={() => { setChosen(null); }} />}
    </div>
  );
}
