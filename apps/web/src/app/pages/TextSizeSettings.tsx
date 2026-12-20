import { useId } from "react";

import {
  browserChatTextSizeStore,
  CHAT_TEXT_SIZES,
  DEFAULT_CHAT_TEXT_SIZE,
  useChatTextSize,
  type ChatTextSize,
  type ChatTextSizeStore,
} from "../../features/chat/index.ts";
import {
  browserTerminalFontSizeStore,
  DEFAULT_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZES,
  useTerminalFontSize,
  type TerminalFontSize,
  type TerminalFontSizeStore,
} from "../../features/terminal/index.ts";

interface SizeSelectProps<Size extends number> {
  readonly label: string;
  readonly sizes: readonly Size[];
  readonly defaultSize: Size;
  readonly value: Size;
  readonly onChange: (size: Size) => void;
}

function SizeSelect<Size extends number>({ label, sizes, defaultSize, value, onChange }: SizeSelectProps<Size>): React.JSX.Element {
  const selectId = useId();
  return (
    <div className="grid gap-2">
      <label className="text-step--1 text-ink" htmlFor={selectId}>{label}</label>
      <select
        className="min-h-12 border border-border-strong bg-bg px-3 text-step-0 text-ink pointer-coarse:min-h-[max(44px,3rem)]"
        id={selectId}
        value={String(value)}
        onChange={(changeEvent) => {
          const chosen = sizes.find((size) => String(size) === changeEvent.currentTarget.value);
          if (chosen !== undefined) {
            onChange(chosen);
          }
        }}
      >
        {sizes.map((size) => (
          <option key={size} value={String(size)}>
            {size === defaultSize ? `${String(size)} px (default)` : `${String(size)} px`}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The agent page's chat and terminal text sizes, kept under the keys the agent page reads. */
export function TextSizeSettings({
  chatStore = browserChatTextSizeStore(),
  terminalStore = browserTerminalFontSizeStore(),
}: {
  readonly chatStore?: ChatTextSizeStore | undefined;
  readonly terminalStore?: TerminalFontSizeStore | undefined;
}): React.JSX.Element {
  const chatSize = useChatTextSize(chatStore);
  const terminalSize = useTerminalFontSize(terminalStore);
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-6 border border-border-strong p-5 sm:p-7">
      <div className="grid gap-2">
        <h2 className="m-0 text-step-1 font-semibold">Text size</h2>
        <p className="m-0 text-step--1 text-ink-2">
          Sets the agent page&apos;s chat and terminal text.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <SizeSelect<ChatTextSize>
          defaultSize={DEFAULT_CHAT_TEXT_SIZE}
          label="Chat text size"
          sizes={CHAT_TEXT_SIZES}
          value={chatSize}
          onChange={chatStore.setSize}
        />
        <SizeSelect<TerminalFontSize>
          defaultSize={DEFAULT_TERMINAL_FONT_SIZE}
          label="Terminal text size"
          sizes={TERMINAL_FONT_SIZES}
          value={terminalSize}
          onChange={terminalStore.setSize}
        />
      </div>
    </section>
  );
}
