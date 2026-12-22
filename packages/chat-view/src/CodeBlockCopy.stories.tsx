import type { Meta, StoryObj } from "@storybook/react-vite";

import { CodeBlockWithCopy } from "./CodeBlockCopy.tsx";

const meta = {
  title: "Chat View/Code block copy button",
  component: CodeBlockWithCopy,
  args: { children: "pnpm install --frozen-lockfile" },
  decorators: [
    (Story) => (
      <div className="max-w-[640px] bg-surface p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof CodeBlockWithCopy>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Alone: Story = {};
