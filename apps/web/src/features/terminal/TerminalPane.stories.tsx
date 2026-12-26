import type { Meta, StoryObj } from "@storybook/react-vite";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import {
  createTerminalAdapter,
  type TerminalAdapter,
  type TerminalGeometry,
} from "./adapter.ts";
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZES,
  type TerminalFontSize,
} from "./terminal-text-size.ts";
import { TerminalPaneContent } from "./view.ts";

const meta = {
  title: "Terminal/TerminalPane",
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta;

export default meta;

type Story = StoryObj<typeof meta>;

function LayoutFixture({ epochReason }: { readonly epochReason?: "overflow" }): React.JSX.Element {
  return (
    <div data-terminal-shell style={{ height: "900px", width: "1440px" }}>
      <TerminalPaneContent
        frameState="attached"
        epochReason={epochReason}
        terminalHostRef={{ current: null }}
      />
    </div>
  );
}

function MountedTerminalFixture({
  initialFontSize = DEFAULT_TERMINAL_FONT_SIZE,
  initialOutput,
}: {
  readonly initialFontSize?: TerminalFontSize;
  readonly initialOutput?: string;
}): React.JSX.Element {
  const terminalAdapterRef = useRef<TerminalAdapter | undefined>(undefined);
  const currentFontSizeRef = useRef(initialFontSize);
  const [measuredGeometry, setMeasuredGeometry] = useState<TerminalGeometry | undefined>(undefined);
  const attachTerminalHost = useCallback((terminalHost: HTMLDivElement | null): void => {
    terminalAdapterRef.current?.dispose();
    terminalAdapterRef.current = undefined;
    if (terminalHost === null) {
      return;
    }
    const rootStyles = getComputedStyle(document.documentElement);
    const terminalBackground = rootStyles.getPropertyValue("--color-term-bg").trim();
    const terminalForeground = rootStyles.getPropertyValue("--color-term-fg").trim();
    const terminalFont = rootStyles.getPropertyValue("--font-mono").trim();
    terminalAdapterRef.current = createTerminalAdapter(
      terminalHost,
      {
        createTerminal: () => new Terminal({
          fontSize: currentFontSizeRef.current,
          fontFamily: terminalFont,
          theme: {
            background: terminalBackground,
            foreground: terminalForeground,
            cursor: terminalForeground,
          },
        }),
        createFitAddon: () => new FitAddon(),
      },
      undefined,
      setMeasuredGeometry,
    );
    if (initialOutput !== undefined) terminalAdapterRef.current.write(new TextEncoder().encode(initialOutput));
  }, [initialOutput]);

  const paneContent = (
    <TerminalPaneContent
      frameState="attached"
      epochReason={undefined}
      terminalHostRef={attachTerminalHost}
    />
  );
  return (
    <div
      data-terminal-shell
      data-measured-columns={measuredGeometry?.width}
      data-measured-rows={measuredGeometry?.height}
      style={{ height: "900px", width: "1440px" }}
    >
      {paneContent}
    </div>
  );
}

export const NoResetReason: Story = {
  render: () => <LayoutFixture />,
};

export const WithResetReason: Story = {
  render: () => <LayoutFixture epochReason="overflow" />,
};

export const MeasuredTerminal: Story = {
  render: () => <MountedTerminalFixture initialOutput="Sample terminal output" />,
};

export const SmallestText: Story = {
  render: () => <MountedTerminalFixture initialFontSize={TERMINAL_FONT_SIZES[0]} />,
};

export const LargestText: Story = {
  render: () => <MountedTerminalFixture initialFontSize={TERMINAL_FONT_SIZES[9]} />,
};
