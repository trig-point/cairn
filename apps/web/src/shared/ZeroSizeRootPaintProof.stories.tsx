import type { Meta, StoryObj } from "@storybook/react-vite";

const meta = {
  title: "Shared/ZeroSizeRootPaintProof",
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <div style={{ position: "relative", width: 0, height: 0 }}>
      <div
        style={{
          position: "absolute",
          width: "12rem",
          height: "4rem",
          background: "var(--color-accent)",
        }}
      />
    </div>
  ),
};
