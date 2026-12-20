import type { Meta, StoryObj } from "@storybook/react-vite";

import { TerminalPaneContent } from "./view.ts";

const meta = {
  title: "Terminal/TerminalPane/Touch",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

/** Scrolled up into the scrollback, the pane offers Back to live over the terminal's corner. */
export const ScrolledUp: Story = {
  render: () => (
    <div className="h-screen w-full" data-terminal-shell>
      <TerminalPaneContent
        epochReason={undefined}
        frameState="attached"
        onBackToLive={() => undefined}
        scrollbackLabel="Scrolled back 120 lines"
        terminalHostRef={{ current: null }}
      />
    </div>
  ),
};
