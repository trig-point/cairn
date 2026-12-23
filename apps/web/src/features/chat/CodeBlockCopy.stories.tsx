import type { Meta, StoryObj } from "@storybook/react-vite";

import { AgentMarkdown } from "@cairn/chat-view/AgentMarkdown";

const reply = [
  "Run `pnpm build` once, then the suite:",
  "",
  "```sh",
  "cd apps/web",
  "pnpm test test/chat-code-copy.test.mts",
  "```",
  "",
  "A long line scrolls inside its block:",
  "",
  "```",
  `echo ${"x".repeat(240)}`,
  "```",
].join("\n");

const meta = {
  title: "Chat/Code block copy",
  component: AgentMarkdown,
  args: { text: reply },
  decorators: [
    (Story) => (
      <div className="max-w-[640px] bg-surface p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AgentMarkdown>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Reply: Story = {};
