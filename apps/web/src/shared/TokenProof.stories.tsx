import type { Meta, StoryObj } from "@storybook/react-vite";

import { TokenProof } from "./tokens/index.ts";

const meta = {
  title: "Shared/TokenProof",
  component: TokenProof,
} satisfies Meta<typeof TokenProof>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};
