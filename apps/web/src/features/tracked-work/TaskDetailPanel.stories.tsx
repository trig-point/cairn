import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PageClassChanges, ProjectDetail } from "@cairn/contract/tracked-work-page";
import { webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import { Shell } from "../../app/layout/Shell.tsx";
import { IssuesView, TaskDetailPanel, type TaskOpenRequest } from "./index.ts";

const selection = webV1WorstCasePage.selection;
if (selection.kind !== "project") throw new Error("the Web V1 sample selects a project");
const detail = selection.detail;

/** Every class change record state, on task 9.8's ticket. */
const classChanges: PageClassChanges = { earlier: 3, unreadableComments: 1, records: [
  { record: "none", changedAt: "2026-12-07T01:44:33.544Z", from: "standard", to: "judgment" },
  { record: "matched", changedAt: "2026-12-07T18:21:02.011Z", from: "judgment", to: "standard", actor: "tracker-orch", reason: "raise trigger 2: one fault family in review rounds 1 and 2 (a connection is used before the pasted workspace is checked)" },
  { record: "not-read", changedAt: "2026-12-08T01:00:00.000Z", from: "standard", to: "mechanical" },
  { record: "truncated", changedAt: "2026-12-08T02:00:00.000Z", from: "mechanical", to: "judgment" },
  { record: "unreadable", changedAt: "2026-12-08T03:00:00.000Z" },
] };
const historyRef = detail.taskMapping.find((entry) => entry.task === "9.8")?.issueRef;
const withHistory: ProjectDetail = { ...detail, members: detail.members?.map((member) => member.issueRef.externalId === historyRef?.externalId ? { ...member, classChanges } : member) ?? null };

/** The Issues view with the panel in its task slot, opened from its task-open callback. */
function IssuesWithPanel({ initial, history = false }: { initial: TaskOpenRequest | null; history?: boolean }): React.JSX.Element {
  const [request, setRequest] = useState(initial);
  const shown = history ? withHistory : detail;
  return (
    <Shell railless center={(
      <div className="mx-auto w-full min-w-0 max-w-6xl px-5 py-6">
        <IssuesView
          detail={shown}
          fleetAgents={null}
          onOpenTask={setRequest}
          taskPanel={<TaskDetailPanel detail={shown} request={request} onClose={() => setRequest(null)} onOpen={setRequest} />}
        />
      </div>
    )} />
  );
}

const meta = {
  title: "TrackedWork/TaskDetailPanel",
  component: IssuesWithPanel,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof IssuesWithPanel>;

export default meta;

type Story = StoryObj<typeof meta>;

const task = (number: string): TaskOpenRequest => ({ kind: "task", task: number });

export const OpsTaskWithParts: Story = { args: { initial: task("11.11") } };
export const LongestLine: Story = { args: { initial: task("7.0") } };
export const ShortLine: Story = { args: { initial: task("1.1") } };
export const TaskWithoutTicket: Story = { args: { initial: task("9.12") } };
export const TicketOutsideKeel: Story = { args: { initial: { kind: "ticket", issueRef: { connectionId: "linear-personal", externalId: "CAI-3931" } } } };
export const ClassHistory: Story = { args: { initial: task("9.8"), history: true } };
