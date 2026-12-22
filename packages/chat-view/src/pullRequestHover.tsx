import type { GitHubPullRequest } from "@cairn/contract";
import { CircleAlert, CircleDot, CircleX, GitPullRequest } from "lucide-react";

import { githubRefusal } from "./githubRefusals.ts";
import type { HoverContent, HoverKind } from "./HoverBox.tsx";
import type { HoverSubject } from "./hoverSubject.ts";
import type { TicketFactsSource } from "./ticketFactsSource.ts";

const PULL_REQUEST: HoverKind = { slug: "pull-request", noun: "Pull request", Icon: GitPullRequest, detailedHeight: "h-[max(208px,calc(208px*var(--ui-zoom,1)))]" };

const STATES: Readonly<Record<GitHubPullRequest["state"], string>> = { open: "Open", draft: "Draft", closed: "Closed", merged: "Merged" };
const REVIEWS: Readonly<Record<GitHubPullRequest["reviewDecision"], string>> = {
  approved: "Approved", "changes-requested": "Changes requested", "review-required": "Review required", none: "No review yet",
};
const CHECK_WORDS: Readonly<Record<GitHubPullRequest["checks"]["state"], string>> = {
  passed: "Checks passed", failed: "Checks failed", skipped: "Checks skipped", running: "Checks running", none: "No checks", unknown: "Checks not readable",
};
const CHECK_KINDS = ["passed", "skipped", "failed", "running"] as const;
type CheckKind = (typeof CHECK_KINDS)[number];
type Counts = Readonly<Record<CheckKind, number>>;

const BAR_PIECES = 60;
const PIECE = "flex-1 rounded-[1px] forced-colors:border forced-colors:border-[CanvasText]";
const PIECES: Readonly<Record<CheckKind, string>> = {
  passed: "bg-ok",
  skipped: "bg-border",
  failed: "border border-needs-human bg-[repeating-linear-gradient(135deg,var(--color-needs-human)_0_2px,transparent_2px_4px)]",
  running: "border border-dashed border-caution",
};

/** One piece for each check; past the bar's room, each kind takes its share and keeps at least one. */
function barPieces(counts: Counts): readonly CheckKind[] {
  const total = CHECK_KINDS.reduce((sum, kind) => sum + counts[kind], 0);
  const exact = (kind: CheckKind): number => (total <= BAR_PIECES ? counts[kind] : (counts[kind] * BAR_PIECES) / total);
  const shares = new Map(CHECK_KINDS.map((kind) => [kind, counts[kind] === 0 ? 0 : Math.max(1, Math.floor(exact(kind)))]));
  const used = (): number => [...shares.values()].reduce((sum, share) => sum + share, 0);
  const short = (kind: CheckKind): number => exact(kind) - (shares.get(kind) ?? 0);
  while (used() < Math.min(total, BAR_PIECES)) {
    const next = CHECK_KINDS.reduce((best, kind) => (short(kind) > short(best) ? kind : best));
    shares.set(next, (shares.get(next) ?? 0) + 1);
  }
  while (used() > BAR_PIECES) {
    const largest = CHECK_KINDS.reduce((best, kind) => ((shares.get(kind) ?? 0) > (shares.get(best) ?? 0) ? kind : best));
    shares.set(largest, (shares.get(largest) ?? 0) - 1);
  }
  return CHECK_KINDS.flatMap((kind) => Array.from({ length: shares.get(kind) ?? 0 }, () => kind));
}

interface Lead {
  readonly text: string;
  /** What the lead already says, so the other lines leave it out. */
  readonly about: "state" | "review" | "checks";
  readonly tone?: "failure" | "changes" | undefined;
}

function checkCount(count: number, kind: CheckKind): string {
  return `${String(count)} ${count === 1 ? "check" : "checks"} ${kind}`;
}

function leadOf({ state, checks, reviewDecision }: GitHubPullRequest): Lead {
  if (state === "merged" || state === "closed") return { text: STATES[state], about: "state" };
  const counts = "counts" in checks ? checks.counts : undefined;
  const failed = counts?.failed ?? 0;
  const running = counts?.running ?? 0;
  if (checks.state === "failed" || failed > 0) return { text: failed > 0 ? checkCount(failed, "failed") : CHECK_WORDS.failed, about: "checks", tone: "failure" };
  if (reviewDecision === "changes-requested") return { text: REVIEWS[reviewDecision], about: "review", tone: "changes" };
  if (checks.state === "running" || running > 0) return { text: running > 0 ? checkCount(running, "running") : CHECK_WORDS.running, about: "checks" };
  if (reviewDecision !== "none") return { text: REVIEWS[reviewDecision], about: "review" };
  return { text: CHECK_WORDS[checks.state], about: "checks" };
}

/** The compact box's checks, without the count its lead already gives. */
function checkSummary({ checks }: GitHubPullRequest, lead: Lead): string | undefined {
  const counts = "counts" in checks ? checks.counts : undefined;
  if (counts === undefined) return lead.about === "checks" ? undefined : CHECK_WORDS[checks.state];
  const led: CheckKind | undefined = lead.about !== "checks" ? undefined : counts.failed > 0 ? "failed" : counts.running > 0 ? "running" : undefined;
  const kinds = (["passed", "running", "failed", "skipped"] as const).filter((kind) => kind !== led && counts[kind] > 0);
  const parts = kinds.map((kind, index) => (index === 0 && led === undefined ? checkCount(counts[kind], kind) : `${String(counts[kind])} ${kind}`));
  return parts.length === 0 ? undefined : parts.join(", ");
}

function reviewLine({ state, reviewDecision }: GitHubPullRequest): string {
  const over = state === "merged" || state === "closed";
  return over && reviewDecision === "none" ? "No review" : REVIEWS[reviewDecision];
}

function Checks({ checks }: Pick<GitHubPullRequest, "checks">): React.JSX.Element {
  const counts = "counts" in checks ? checks.counts : undefined;
  if (counts === undefined) return <p className="m-0 mt-auto text-step--1 text-ink-2">{CHECK_WORDS[checks.state]}</p>;
  const labels = (["passed", "running", "failed", "skipped"] as const).filter((kind) => kind !== "skipped" || counts.skipped > 0);
  return (
    <div aria-label="Checks" className="mt-auto grid gap-1" role="group">
      <div aria-hidden="true" className="flex h-[5px] gap-[2px]" data-check-bar>
        {barPieces(counts).map((kind, index) => <i className={`${PIECE} ${PIECES[kind]}`} data-check={kind} key={index} />)}
      </div>
      <div className="flex items-center gap-3 text-step--1 tabular-nums text-ink-2">
        {labels.map((kind) => (
          <span className={kind === "failed" && counts.failed > 0 ? "font-semibold text-needs-human" : ""} key={kind}>{counts[kind]} {kind}</span>
        ))}
      </div>
    </div>
  );
}

export function pullRequestContent(pullRequest: GitHubPullRequest): HoverContent {
  const lead = leadOf(pullRequest);
  const review = lead.about === "review" ? undefined : reviewLine(pullRequest);
  const details = [checkSummary(pullRequest, lead), review, lead.about === "state" ? undefined : STATES[pullRequest.state]]
    .filter((part) => part !== undefined)
    .join(" · ");
  const LeadIcon = lead.tone === "failure" ? CircleX : lead.tone === "changes" ? CircleAlert : CircleDot;
  return {
    badge: STATES[pullRequest.state],
    detailed: (
      <>
        <p className={`m-0 flex items-center gap-1.5 text-step-2 font-semibold leading-tight ${lead.tone === undefined ? "" : "text-needs-human"}`} data-hover-lead={lead.tone ?? "plain"}>
          {lead.tone === undefined ? null : <LeadIcon aria-hidden="true" className="size-[19px] shrink-0" />}
          <span className="min-w-0 truncate">{lead.text}</span>
        </p>
        <p className={`m-0 shrink-0 text-step-1 leading-[1.33] ${review === undefined ? "line-clamp-2" : "line-clamp-1"}`}>{pullRequest.title}</p>
        {review === undefined ? null : <p className="m-0 text-step--1 text-ink-2">{review}</p>}
        <Checks checks={pullRequest.checks} />
      </>
    ),
    compact: (
      <>
        <span className="line-clamp-2 text-step-0 leading-[18px]">{pullRequest.title}</span>
        <span className={`mt-1.5 flex items-center gap-1.5 text-step-0 font-semibold leading-[18px] ${lead.tone === "failure" ? "text-needs-human" : lead.tone === "changes" ? "text-caution" : ""}`} data-hover-lead={lead.tone ?? "plain"}>
          <LeadIcon aria-hidden="true" className="size-[14px] shrink-0" />
          <span className="min-w-0 truncate">{lead.text}</span>
        </span>
        <span className="mt-0.5 block truncate text-ink-2">{details}</span>
      </>
    ),
  };
}

export function pullRequestSubject(source: TicketFactsSource, { repository, number }: Readonly<{ repository: string; number: number }>): HoverSubject {
  return {
    kind: PULL_REQUEST,
    reference: `${repository}#${String(number)}`,
    read: async () => {
      const answer = await source.readPullRequest(repository, number);
      if (answer.outcome === "offline") return { outcome: "offline" };
      if (answer.outcome === "refused") return githubRefusal(answer.reason, "pull request");
      return { outcome: "read", readAt: answer.readAt, content: () => pullRequestContent(answer.pullRequest) };
    },
  };
}
