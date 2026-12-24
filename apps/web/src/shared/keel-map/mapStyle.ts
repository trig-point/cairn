import { KEEL_NOT_READ_WORDS, type KeelNotReadReason, type ProjectDetail } from "@cairn/contract/tracked-work-page";

import type { DiagramNode } from "../diagram/index.tsx";

type PageTask = NonNullable<ProjectDetail["keel"]>["tasks"][number];
export type MapTaskState = PageTask["state"];
export type UnreadTickets = NonNullable<PageTask["afterUnread"]>;
/** Why an in-flight task looks stalled: a prerequisite is not done, or no lane or open PR is on its ticket. */
export type MapTaskWarning = Readonly<{ reason: "open-prerequisite"; tasks: readonly string[] }> | Readonly<{ reason: "no-lane-or-pr" }>;
type ChipTone = NonNullable<DiagramNode["chips"]>[number]["tone"];

/** Every label, state color and gap the Map tab draws with. */
export const MAP_STYLE = {
  states: {
    done: { label: "Done", tone: "success" },
    "in-flight": { label: "In flight", tone: "info" },
    ready: { label: "Ready", tone: "warning" },
    waiting: { label: "Waiting", tone: "neutral" },
    "not-read": { label: "Not read", tone: "warning" },
    "not-found": { label: "Not found", tone: "critical" },
  } satisfies Record<MapTaskState, { label: string; tone: ChipTone }>,
  stalled: { label: "Stalled", tone: "warning" } satisfies { label: string; tone: ChipTone },
  stalledReason: (warning: MapTaskWarning): string => (warning.reason === "no-lane-or-pr" ? "No lane or PR" : `Waits on ${warning.tasks.join(", ")}`),
  noTicket: "No ticket",
  waitsFor: (event: string): string => `Waits for: ${event}`,
  notReadReason: (reason: KeelNotReadReason): string => KEEL_NOT_READ_WORDS[reason].replace(/^./u, (first) => first.toUpperCase()),
  afterUnread: (tickets: UnreadTickets): string => `After ${tickets.map(({ ticket, state }) => `${ticket} (${state.replace("-", " ")})`).join(", ")}`,
  allViews: "All sections and waves",
  sectionsHeading: "Sections",
  wavesHeading: "Waves",
  untitledSection: (section: number): string => `Section ${section}`,
  waveLabel: (wave: number, part?: string): string => `Wave ${wave}${part ?? ""}`,
  freeLanes: (count: number | null): string => (count === null ? "Free lanes unknown" : count === 0 ? "No lanes free" : count === 1 ? "1 lane free" : `${count} lanes free`),
  freeLanesHint: "Admission headroom for planning; each start still goes through placement",
  foldCount: (done: number, total: number): string => `${done} of ${total} done`,
  finishedBox: (done: number): string => `${done} done`,
  finishedBoxHint: (done: number): string => `${done} done, open to show the finished groups`,
  foldFinished: (done: number): string => `Fold ${done} done`,
  allDone: (total: number): string => (total === 1 ? "The one task is done" : `All ${total} tasks done`),
  moreTasks: (hidden: number): string => `+${hidden} more`,
  tasksPerBox: 4,
  reasonLineLength: 42,
  spacing: { betweenColumns: 72, betweenNodes: 20 },
};
