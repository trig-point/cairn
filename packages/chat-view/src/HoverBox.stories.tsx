import type { Meta, StoryObj } from "@storybook/react-vite";
import { GitCommitHorizontal, GitPullRequest, Ticket } from "lucide-react";

import { CompactHoverBox, DetailedHoverBox, type HoverBoxProps, type HoverFacts, type HoverView } from "./HoverBox.tsx";
import { commitContent } from "./commitHover.tsx";
import { pullRequestContent } from "./pullRequestHover.tsx";
import { ticketContent } from "./ticketHover.tsx";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const ticket: HoverFacts = {
  ...ticketContent({
    key: "CAI-6476",
    title: "Chat View shows a definition hover only on terms, and a web address in code text is a link",
    status: { name: "In Review", category: "started" },
    project: "Web V1 fast follows",
    updatedAt: new Date(NOW - 12 * 60_000).toISOString(),
  }, NOW),
  age: "20 sec",
};

const pullRequest: HoverFacts = {
  ...pullRequestContent({
    title: "Show definitions only on terms, and make web addresses in code links",
    state: "open",
    checks: { state: "running", counts: { passed: 11, failed: 0, skipped: 0, running: 1 } },
    reviewDecision: "changes-requested",
  }),
  age: "20 sec",
};
const failedDraft: HoverFacts = {
  ...pullRequestContent({
    title: "Refuse a shift log with no merges",
    state: "draft",
    checks: { state: "failed", counts: { passed: 4, failed: 2, skipped: 1, running: 0 } },
    reviewDecision: "none",
  }),
  age: "1 min",
};
const commit: HoverFacts = {
  ...commitContent(
    { firstLine: "Leave a short hash without a definition", author: "Sam Rivera", authoredAt: "2026-12-22T04:14:00Z" },
    () => "Dec 21, 11:14 PM ET",
  ),
  age: "2 min",
};

const views = (facts: HoverFacts, refusal: string): readonly HoverView[] => [
  { state: "fresh", facts },
  { state: "loading", notice: "Looking it up" },
  { state: "stale", facts: { ...facts, age: "9 min" } },
  { state: "refused", notice: refusal },
  { state: "offline", notice: "The lookup failed" },
];

type Kind = HoverBoxProps["kind"];
const TICKET: Kind = { slug: "ticket", noun: "Ticket", Icon: Ticket, detailedHeight: "min-h-[204px]" };
const PULL_REQUEST: Kind = { slug: "pull-request", noun: "Pull request", Icon: GitPullRequest, detailedHeight: "min-h-[208px]" };
const COMMIT: Kind = { slug: "commit", noun: "Commit", Icon: GitCommitHorizontal, detailedHeight: "min-h-[187px]" };

function everyState(kind: Kind, reference: string, facts: HoverFacts, refusal: string): React.JSX.Element {
  const boxes = views(facts, refusal).map((view): HoverBoxProps => ({ kind, reference, view }));
  return (
    <div className="flex flex-wrap items-start gap-4 bg-bg p-4">
      {boxes.map((props) => <DetailedHoverBox key={`detailed-${props.view.state}`} {...props} />)}
      {boxes.map((props) => <CompactHoverBox href="#link" key={`compact-${props.view.state}`} {...props} />)}
    </div>
  );
}

const meta = {
  title: "Chat View/Hover boxes",
  render: () => everyState(TICKET, "CAI-6476", ticket, "Linear does not have this ticket"),
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const EveryState: Story = {};
export const PullRequest: Story = { render: () => everyState(PULL_REQUEST, `trig-point/cairn#${157}`, pullRequest, "GitHub does not have this pull request") };
export const FailedChecks: Story = { render: () => everyState(PULL_REQUEST, `trig-point/agent-config#${629}`, failedDraft, "GitHub does not have this pull request") };
export const Commit: Story = { render: () => everyState(COMMIT, "f373c26", commit, "GitHub does not have this commit") };
