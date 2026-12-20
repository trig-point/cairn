import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";

import { RailRowMenu } from "./RailRowMenu.tsx";

const meta = {
  title: "Fleet/RailRowMenu/Touch",
  component: RailRowMenu,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof RailRowMenu>;

export default meta;

type Story = StoryObj<typeof meta>;

const items = [
  { label: "Rename", onSelect: () => undefined },
  { label: "Move to group", onSelect: () => undefined },
  { label: "Remove from group", onSelect: () => undefined, disabled: true, title: "The agent is in no group" },
];

/** The row menu open; its items portal to the document body, outside the story root. */
export const Open: Story = {
  args: {
    items,
    children: <button className="w-full text-left" data-rail-row="" type="button">invoice-retry</button>,
  },
  render: (args) => (
    <div className="w-72 p-3">
      <RailRowMenu {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const row = canvasElement.querySelector("[data-rail-row]");
    if (row === null) {
      throw new Error("the story draws no rail row");
    }
    const box = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.bottom }));
    await waitFor(() => expect(document.querySelector("[data-rail-row-menu] [role=menuitem]")).not.toBeNull());
  },
};
