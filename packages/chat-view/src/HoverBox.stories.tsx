import type { Meta, StoryObj } from "@storybook/react-vite";
import { Ticket } from "lucide-react";

import { CompactHoverBox, DetailedHoverBox, type HoverBoxProps, type HoverFacts, type HoverView } from "./HoverBox.tsx";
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

const views = (facts: HoverFacts, refusal: string): readonly HoverView[] => [
  { state: "fresh", facts },
  { state: "loading", notice: "Looking it up" },
  { state: "stale", facts: { ...facts, age: "9 min" } },
  { state: "refused", notice: refusal },
  { state: "offline", notice: "The lookup failed" },
];

const boxProps = (view: HoverView): HoverBoxProps => ({
  kind: { slug: "ticket", noun: "Ticket", Icon: Ticket, detailedHeight: "h-[204px]" },
  reference: "CAI-6476",
  view,
});

const meta = {
  title: "Chat View/Ticket hover boxes",
  render: () => (
    <div className="flex flex-wrap items-start gap-4 bg-bg p-4">
      {views(ticket, "Linear does not have this ticket").map((view) => <DetailedHoverBox key={`detailed-${view.state}`} {...boxProps(view)} />)}
      {views(ticket, "Linear does not have this ticket").map((view) => <CompactHoverBox href="#link" key={`compact-${view.state}`} {...boxProps(view)} />)}
    </div>
  ),
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const EveryState: Story = {};
