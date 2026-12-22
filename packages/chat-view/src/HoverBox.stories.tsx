import type { Meta, StoryObj } from "@storybook/react-vite";
import { Ticket } from "lucide-react";

import { CompactHoverBox, DetailedHoverBox, type HoverBoxProps, type HoverFacts, type HoverView } from "./HoverBox.tsx";

const facts: HoverFacts = {
  title: "Chat View shows a definition hover only on terms, and a web address in code text is a link",
  status: "In Review",
  rows: [["Project", "Web V1 fast follows"], ["Updated", "12 min ago"]],
  line: "Web V1 fast follows · updated 12 min ago",
  age: "20 sec",
};

const views: readonly HoverView[] = [
  { state: "fresh", facts },
  { state: "loading", notice: "Looking it up" },
  { state: "stale", facts: { ...facts, age: "9 min" } },
  { state: "refused", notice: "Linear does not have this ticket" },
  { state: "offline", notice: "The host is not answering" },
];

const boxProps = (view: HoverView): HoverBoxProps => ({
  kind: { noun: "Ticket", Icon: Ticket, detailedHeight: "h-[204px]" },
  reference: "CAI-6476",
  view,
});

const meta = {
  title: "Chat View/Ticket hover boxes",
  render: () => (
    <div className="flex flex-wrap items-start gap-4 bg-bg p-4">
      {views.map((view) => <DetailedHoverBox key={`detailed-${view.state}`} {...boxProps(view)} />)}
      {views.map((view) => <CompactHoverBox href="#link" key={`compact-${view.state}`} {...boxProps(view)} />)}
    </div>
  ),
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const EveryState: Story = {};
