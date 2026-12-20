import { useEffect, useRef } from "react";

import type { SupportedAgentKind } from "@cairn/contract";

export interface SlashCommandPickerProps {
  agentKind: SupportedAgentKind;
  commands: readonly string[];
  descriptions?: ReadonlyMap<string, string> | undefined;
  activeIndex: number;
  onSelect: (command: string) => void;
}

export function filterSlashCommands(
  commands: readonly string[],
  query: string,
): readonly string[] {
  const normalizedQuery = query.toLocaleLowerCase();
  return commands.filter((command) => command.slice(1).toLocaleLowerCase().startsWith(normalizedQuery));
}

export function slashCommandOptionId(command: string): string {
  return `agent-slash-option-${command.slice(1)}`;
}

export function SlashCommandPicker({
  agentKind,
  commands,
  descriptions,
  activeIndex,
  onSelect,
}: SlashCommandPickerProps): React.JSX.Element {
  const scrollContainer = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const activeOption = scrollContainer.current?.querySelector<HTMLButtonElement>(
      '[aria-selected="true"]',
    );
    activeOption?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div
      id="agent-slash-picker"
      aria-label={`${agentKind} commands`}
      className="overflow-hidden rounded border border-border-strong bg-surface shadow-xl"
      data-agent-slash-picker
      role="listbox"
    >
      <div className="flex items-baseline justify-between gap-3 border-b border-border px-3 py-2 font-mono text-step--1 text-ink-2">
        <span>{agentKind} commands</span>
        <span aria-hidden="true" className="text-ink-3">↑↓ · Enter · Esc</span>
      </div>
      <div ref={scrollContainer} className="max-h-32 overflow-y-auto p-1">
        {commands.length === 0 ? (
          <p className="m-0 px-2 py-2 font-mono text-step--1 text-ink-3">No matching commands</p>
        ) : commands.map((command, commandIndex) => (
          <button
            id={slashCommandOptionId(command)}
            key={command}
            aria-selected={commandIndex === activeIndex}
            className={commandIndex === activeIndex
              ? "flex w-full items-baseline gap-3 rounded border-l-2 border-accent bg-bg-sunk px-2 py-2 text-left font-mono text-step--1 text-accent outline-accent"
              : "flex w-full items-baseline gap-3 rounded border-l-2 border-transparent px-2 py-2 text-left font-mono text-step--1 text-ink hover:bg-bg-sunk hover:text-accent outline-accent"}
            data-agent-slash-option={command}
            role="option"
            type="button"
            onClick={() => onSelect(command)}
            onMouseDown={(mouseEvent) => mouseEvent.preventDefault()}
          >
            <span className="shrink-0">{command}</span>
            {descriptions?.get(command) ? <> <span className="truncate text-ink-3">{descriptions.get(command)}</span></> : null}
          </button>
        ))}
      </div>
    </div>
  );
}
