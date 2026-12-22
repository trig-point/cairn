import type { GitHubCommit } from "@cairn/contract";
import { GitCommitHorizontal, User } from "lucide-react";

import { githubRefusal } from "./githubRefusals.ts";
import type { HoverContent, HoverKind } from "./HoverBox.tsx";
import type { HoverSubject } from "./hoverSubject.ts";
import type { TicketFactsSource } from "./ticketFactsSource.ts";

const COMMIT: HoverKind = { slug: "commit", noun: "Commit", Icon: GitCommitHorizontal, detailedHeight: "h-[max(187px,calc(187px*var(--ui-zoom,1)))]" };

export function commitContent({ firstLine, author, authoredAt }: GitHubCommit, formatTime: (timestamp: string) => string): HoverContent {
  const message = firstLine === "" ? "No message" : firstLine;
  const date = formatTime(authoredAt);
  const rows = [...(author === null ? [] : [["Author", author] as const]), ["Date", date] as const];
  return {
    detailed: (
      <>
        <p className="m-0 line-clamp-2 shrink-0 text-step-1 font-semibold leading-[1.33]">{message}</p>
        <dl className="m-0 mt-auto grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-[3px] text-step--1">
          {rows.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-ink-2">{label}</dt>
              <dd className="m-0 min-w-0 truncate font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </>
    ),
    compact: (
      <>
        <span className="line-clamp-2 text-step-0 font-semibold leading-[calc(18px*var(--ui-zoom,1))]">{message}</span>
        {author === null ? null : (
          <span className="mt-1.5 flex items-center gap-1.5 text-step-0 leading-[calc(18px*var(--ui-zoom,1))]">
            <User aria-hidden="true" className="size-[14px] shrink-0" />
            <span className="min-w-0 truncate">{author}</span>
          </span>
        )}
        <span className="mt-0.5 block truncate text-ink-2">{date}</span>
      </>
    ),
  };
}

export function commitSubject(source: TicketFactsSource, { repository, hash }: Readonly<{ repository: string; hash: string }>): HoverSubject {
  return {
    kind: COMMIT,
    reference: hash.slice(0, 7),
    read: async () => {
      const answer = await source.readCommit(repository, hash);
      if (answer.outcome === "offline") return { outcome: "offline" };
      if (answer.outcome === "refused") return githubRefusal(answer.reason, "commit");
      return { outcome: "read", readAt: answer.readAt, content: () => commitContent(answer.commit, source.formatTime) };
    },
  };
}
