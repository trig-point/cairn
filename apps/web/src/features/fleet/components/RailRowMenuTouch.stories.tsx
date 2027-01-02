import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { FLEET_RAIL_TOUCH_EXEMPT_REASON, TOUCH_EXEMPT_ATTRIBUTE } from "../../../shared/touchTargets.ts";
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
  { label: "Rename", onSelect: () => undefined, title: "Rename this agent" },
  { label: "Move to group", onSelect: () => undefined },
  { label: "Remove from group", onSelect: () => undefined, disabled: true, title: "The agent is in no group" },
];

/** The row menu open; its items portal to the document body, outside the story root. */
export const Open: Story = {
  args: {
    items,
    submenus: [
      { label: "Move", items: [{ label: "Group", disabled: true, title: "This group is unavailable", onSelect: () => undefined }] },
      { label: "More", disabled: true, title: "No other actions are available for this agent right now", items: [] },
    ],
    children: <button className="w-full text-left" data-rail-row="" type="button">invoice-retry</button>,
  },
  render: (args) => (
    <div className="w-72 p-3">
      <RailRowMenu {...args} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const touch = window.matchMedia("(pointer: coarse)").matches;
    if (touch) {
      const button = canvasElement.querySelector("[data-rail-row-menu-button]");
      await expect(button?.getAttribute(TOUCH_EXEMPT_ATTRIBUTE)).toBe(FLEET_RAIL_TOUCH_EXEMPT_REASON);
    }
    const row = canvasElement.querySelector("[data-rail-row]");
    if (row === null) {
      throw new Error("the story draws no rail row");
    }
    const box = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.bottom }));
    await waitFor(() => expect(document.querySelector("[data-rail-row-menu] [role=menuitem]")).not.toBeNull());
    const menu = within(document.body);
    const disabled = menu.getByRole("menuitem", { name: touch ? "Remove from group The agent is in no group" : "Remove from group" });
    const submenu = menu.getByRole("menuitem", { name: touch ? "More No other actions are available for this agent right now" : "More" });
    await expect(disabled.getAttribute("title")).toBe(touch ? null : "The agent is in no group");
    await expect(submenu.getAttribute("title")).toBe(touch ? null : "No other actions are available for this agent right now");
    await expect(menu.getByRole("menuitem", { name: "Rename" }).getAttribute("title")).toBe("Rename this agent");
    await userEvent.hover(menu.getByRole("menuitem", { name: "Move" }));
    const child = await menu.findByRole("menuitem", { name: touch ? "Group This group is unavailable" : "Group" });
    await expect(child.getAttribute("title")).toBe(touch ? null : "This group is unavailable");
  },
};
