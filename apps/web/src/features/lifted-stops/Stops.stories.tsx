import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LiftedStops } from "@cairn/contract/lifted-stops";

import { Stops } from "./index.tsx";
import { liftKeys } from "./requests.ts";

const meta = {
  title: "OperatorAsks/Stops",
  parameters: {
    layout: "padded",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

const SAMPLE_STOPS: LiftedStops = {
  starts: "read",
  liftsState: "read",
  startStops: { state: "on", by: "operator@cairn.invalid", at: "2026-12-29T18:15:00.000Z" },
  waiting: [
    {
      ticket: "CAI-7888",
      outcome: "not-sent",
      reasons: ["Blocked by CAI-7526"],
      liftedSince: false,
      refused: true,
      workBegan: false,
    },
    {
      ticket: "CAI-7889",
      outcome: "started",
      reasons: ["Waits for task 3.3 in the plan readiness-ledger"],
      liftedSince: false,
      refused: false,
      workBegan: true,
    },
    {
      ticket: "CAI-7890",
      outcome: "started",
      reasons: ["Waits for: the earlier rollout"],
      liftedSince: false,
      refused: false,
      workBegan: false,
    },
  ],
  waitingPullRequests: [
    {
      repository: "trig-point/cairn",
      number: 1564,
      targetBranch: "main",
      commit: "5a6cc68900a6a829e9fde9be45036bb79aecbf88",
      reasons: ["ci-result failed"],
      factsAt: "2026-12-29T18:10:00.000Z",
    },
  ],
  lifts: [
    {
      id: "lift-merge-1",
      subject: {
        kind: "merge",
        repository: "trig-point/cairn",
        number: 1521,
        targetBranch: "main",
        commit: "4bf02a5840000000000000000000000000000000",
      },
      reasons: [{
        reason: { kind: "required-check", name: "guardrails", app: 17, checkRun: 94, workflowRun: 500, answer: "failed" },
        text: "guardrails failed",
      }],
      why: "Flake verified on rerun",
      by: "operator@cairn.invalid",
      at: "2026-12-29T18:12:00.000Z",
      agentStarted: null,
    },
  ],
};

function renderStops(data: LiftedStops): React.JSX.Element {
  const client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Infinity, gcTime: Infinity, refetchOnMount: false, refetchOnWindowFocus: false, retry: false },
    },
  });
  client.setQueryData(liftKeys.all(), data);
  return (
    <QueryClientProvider client={client}>
      <div className="bg-bg p-4 text-ink">
        <Stops />
      </div>
    </QueryClientProvider>
  );
}

export const SwitchOn: Story = {
  render: () => renderStops(SAMPLE_STOPS),
};

export const SwitchOff: Story = {
  render: () => renderStops({ ...SAMPLE_STOPS, startStops: { state: "off", by: null, at: null } }),
};

export const SwitchNotRead: Story = {
  render: () => renderStops({ ...SAMPLE_STOPS, startStops: { state: "not-read", by: null, at: null } }),
};

export const NarrowWidth: Story = {
  render: () => (
    <div className="w-[360px]">
      {renderStops(SAMPLE_STOPS)}
    </div>
  ),
};
