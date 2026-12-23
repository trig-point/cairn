import type { DiagramNode } from "../diagram/index.tsx";

export type MapTaskState = "done" | "in-flight" | "ready" | "waiting";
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
  } satisfies Record<MapTaskState, { label: string; tone: ChipTone }>,
  stalled: { label: "Stalled", tone: "warning" } satisfies { label: string; tone: ChipTone },
  stalledReason: (warning: MapTaskWarning): string => (warning.reason === "no-lane-or-pr" ? "No lane or PR" : `Waits on ${warning.tasks.join(", ")}`),
  noTicket: "No ticket",
  waitsFor: (event: string): string => `Waits for: ${event}`,
  allViews: "All sections and waves",
  sectionsHeading: "Sections",
  wavesHeading: "Waves",
  untitledSection: (section: number): string => `Section ${section}`,
  waveLabel: (wave: number, part?: string): string => `Wave ${wave}${part ?? ""}`,
  freeLanes: (count: number | null): string => (count === null ? "Free lanes unknown" : count === 0 ? "No lanes free" : count === 1 ? "1 lane free" : `${count} lanes free`),
  freeLanesHint: "Admission headroom for planning; each start still goes through placement",
  foldCount: (done: number, total: number): string => `${done} of ${total} done`,
  spacing: { betweenColumns: 72, betweenNodes: 20 },
};
