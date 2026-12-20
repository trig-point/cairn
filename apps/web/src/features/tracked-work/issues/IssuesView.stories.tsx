import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ProjectDetail, TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import { Shell } from "../../../app/layout/Shell.tsx";
import { IssuesView } from "./IssuesView.tsx";
import type { FleetAgent } from "./issuesModel.ts";

function selected(page: TrackedWorkPage): ProjectDetail {
  if (page.selection.kind !== "project") throw new Error("the sample page selects a project");
  return page.selection.detail;
}

// Lanes a to c have sessions, lane d is still starting, and lane e is not in the fleet, so its chips stay plain.
const webV1Fleet: readonly FleetAgent[] = [
  { machine: "m5", id: "sample-lane-a", sessionId: "session-lane-a", occurrenceId: "occurrence-lane-a" },
  { machine: "m1", id: "sample-lane-b", sessionId: "session-lane-b", occurrenceId: "occurrence-lane-b" },
  { machine: "linux-host", id: "sample-lane-c", sessionId: "session-lane-c", occurrenceId: "occurrence-lane-c" },
  { machine: "mini-host", id: "sample-lane-d", sessionId: null, occurrenceId: "occurrence-lane-d" },
];

const trackerFleet: readonly FleetAgent[] = [
  { machine: "m5", id: "sample-build-cai-5410", sessionId: "session-5410", occurrenceId: "occurrence-5410" },
];

function IssuesInFrame({ detail, fleetAgents }: { readonly detail: ProjectDetail; readonly fleetAgents: readonly FleetAgent[] | null }): React.JSX.Element {
  return (
    <Shell railless center={(
      <div className="mx-auto w-full min-w-0 max-w-6xl px-5 py-6">
        <IssuesView detail={detail} fleetAgents={fleetAgents} onOpenTask={() => undefined} />
      </div>
    )} />
  );
}

const meta = {
  title: "TrackedWork/IssuesView",
  component: IssuesInFrame,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof IssuesInFrame>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The Web V1 worst case: 16 rows across five lanes, two tickets outside the keel and two tasks with no ticket. */
export const WebV1WorstCase: Story = {
  args: { detail: selected(webV1WorstCasePage), fleetAgents: webV1Fleet },
};

/** The small sample: an in-review ticket with its review link and a needs-you ticket with its ask. */
export const SmallSample: Story = {
  args: { detail: selected(trackedWorkSamplePage()), fleetAgents: trackerFleet },
};
