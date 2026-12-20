import type { Meta, StoryObj } from "@storybook/react-vite";

import { BuildRevisionNotice } from "./BuildRevisionNotice.tsx";

const meta = {
  title: "App/BuildRevisionNotice",
  component: BuildRevisionNotice,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof BuildRevisionNotice>;

export default meta;

type Story = StoryObj<typeof meta>;

export const NewerBuildAvailable: Story = {
  args: {
    onDismiss: () => undefined,
    onReload: () => undefined,
  },
  render: () => (
    <div className="min-h-screen bg-bg pt-12">
      <BuildRevisionNotice
        onDismiss={() => undefined}
        onReload={() => undefined}
      />
    </div>
  ),
};
