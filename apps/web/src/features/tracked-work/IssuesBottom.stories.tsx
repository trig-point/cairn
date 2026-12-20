import type { Meta, StoryObj } from "@storybook/react-vite";
import type { TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import { Shell } from "../../app/layout/Shell.tsx";
import { IssuesView } from "./index.ts";
import { BlockedBy, CompletedIssues, OtherOpenIssues, PullRequests } from "./IssuesBottom.tsx";

const meta = { title: "Tracked work/Issues bottom", parameters: { layout: "fullscreen" } } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function Slot({ label }: { label: string }): React.JSX.Element {
  return <div className="border border-dashed border-border-strong bg-bg-sunk px-4 py-3 text-step--1 text-ink-2">{label}</div>;
}

/** The Issues view with this part filling its lower slots, inside the page frame. */
function IssuesPage({ page }: { page: TrackedWorkPage }): React.JSX.Element {
  if (page.selection.kind !== "project") return <Slot label="no project selected" />;
  const { detail } = page.selection;
  const openTask = () => undefined;
  return (
    <Shell rail={<Slot label="project rail (CAI-5411)" />} center={(
      <div className="w-full min-w-0 px-5 py-6">
        <IssuesView
          detail={detail}
          fleetAgents={null}
          onOpenTask={openTask}
          otherOpen={<OtherOpenIssues detail={detail} onOpenTask={openTask} />}
          completed={<CompletedIssues detail={detail} onOpenTask={openTask} />}
          blockedBy={<BlockedBy detail={detail} onOpenTask={openTask} />}
          pullRequests={<PullRequests detail={detail} />}
        />
      </div>
    )} />
  );
}

export const WebV1WorstCase: Story = { render: () => <IssuesPage page={webV1WorstCasePage} /> };
export const SmallSampleInProgress: Story = { render: () => <IssuesPage page={trackedWorkSamplePage("tracker")} /> };
export const NotReadYet: Story = { render: () => <IssuesPage page={trackedWorkSamplePage("muse")} /> };
