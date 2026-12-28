import { useContext, useState } from "react";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import { keepsSize, PaneSizeContext } from "../../terminal/fixedSize.ts";
import { Tabs, TabsList, TabsTrigger } from "../../../shared/ui/index.ts";

export type AgentView = "terminal" | "chat";

export interface AgentViewRowProps {
  readonly agent?: AgentRow | undefined;
  /** Prefixes the tab and panel ids, so each tab names the panel it controls. */
  readonly switcherId: string;
  readonly view: AgentView;
  readonly onSelect: (view: AgentView) => void;
  readonly chatTabLabel: string;
  readonly toolCalls: boolean;
  readonly onToolCallsChange: (checked: boolean) => void;
}

function isAgentView(value: string): value is AgentView {
  return value === "terminal" || value === "chat";
}

export function AgentViewRow({
  switcherId,
  view,
  onSelect,
  chatTabLabel,
  toolCalls,
  onToolCallsChange,
  agent,
}: AgentViewRowProps): React.JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-2 in-data-[agent-header-compact]:max-w-full in-data-[agent-header-compact]:flex-wrap" data-agent-view-row="">
      <Tabs
        className="in-data-[agent-header-compact]:max-w-full"
        onValueChange={(value) => {
          if (isAgentView(value)) onSelect(value);
        }}
        value={view}
      >
        <TabsList aria-label="Agent view" data-touch-exempt="agent-header" className="flex h-auto! gap-0.5 rounded border border-border-strong bg-surface p-0.5 in-data-[agent-header-compact]:min-h-[calc(var(--spacing-5)+2px)] in-data-[agent-header-compact]:max-w-full in-data-[agent-header-compact]:flex-wrap in-data-[agent-header-compact]:justify-start in-data-[agent-header-compact]:py-0">
          {(["chat", "terminal"] as const).map((tab) => (
            // The panels sit outside the tab list, so each tab names its own panel by id.
            <TabsTrigger
              aria-controls={`${switcherId}-${tab}-view`}
              className="h-6! px-2 font-mono text-step--1 in-data-[agent-header-compact]:h-[var(--spacing-5)]! in-data-[agent-header-compact]:min-w-[44px] in-data-[agent-header-compact]:flex-[1_0_auto] data-[state=active]:bg-accent data-[state=active]:text-surface after:hidden"
              data-touch-exempt="agent-header"
              data-view-tab={tab}
              id={`${switcherId}-${tab}-tab`}
              key={tab}
              // Radix switches on mousedown; a screen reader's activation sends only a click.
              onClick={() => onSelect(tab)}
              value={tab}
            >
              {tab === "terminal" ? "Terminal" : chatTabLabel}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <label className="flex h-7 shrink-0 items-center gap-1 text-step--1 text-ink in-data-[agent-header-compact]:h-[var(--spacing-5)]">
        <input
          checked={toolCalls}
          className="size-4"
          data-touch-exempt="agent-header"
          data-tool-calls-toggle
          onChange={(event) => onToolCallsChange(event.currentTarget.checked)}
          type="checkbox"
        />
        Tool calls
      </label>
      {agent === undefined ? null : <FixedSizeSwitch agent={agent} />}
    </div>
  );
}

/** Keeps the agent's terminal at one size for every device; the host stores it. */
function FixedSizeSwitch({ agent }: { agent: AgentRow }): React.JSX.Element | null {
  const send = useContext(PaneSizeContext);
  const { paneSize, cairnAgentId } = agent;
  const [notSaved, setNotSaved] = useState(false);
  if (send === null || paneSize === undefined || cairnAgentId === undefined) return null;
  const unavailable = paneSize === "unavailable";
  return (
    <>
      <label
        className="flex h-7 shrink-0 items-center gap-1 text-step--1 text-ink in-data-[agent-header-compact]:h-[var(--spacing-5)]"
        title={unavailable ? "Not available on the host" : "120x40 on every device"}
      >
        <input
          checked={keepsSize(paneSize)}
          className="size-4"
          data-fixed-size-toggle
          data-touch-exempt="agent-header"
          disabled={unavailable}
          onChange={(event) => {
            setNotSaved(false);
            void send({ nodeId: agent.machine, paneId: agent.paneId, cairnAgentId }, event.currentTarget.checked)
              .then((saved) => setNotSaved(!saved));
          }}
          type="checkbox"
        />
        Fixed size
      </label>
      {notSaved
        ? <span className="whitespace-nowrap text-step--1 text-ink" role="status">Not saved</span>
        : paneSize === "cannot-keep"
          ? <span className="whitespace-nowrap text-step--1 text-ink" role="status" title="A Herdr window on that machine sets its own size">Can't keep the size.</span>
          : null}
    </>
  );
}
