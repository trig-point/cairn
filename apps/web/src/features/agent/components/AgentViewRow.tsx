import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import { PINNED_PANE_SIZE } from "@cairn/contract";
import type { AgentRow } from "../../../shared/fleet/model.ts";
import { fixedSizeNotice, keepsSize, PaneSizeContext } from "../../../shared/paneSize.ts";
import { cn, Popover, PopoverContent, PopoverTrigger, Tabs, TabsList, TabsTrigger } from "../../../shared/ui/index.ts";

export type AgentView = "terminal" | "chat";

export interface AgentViewRowProps {
  readonly agent?: AgentRow | undefined;
  readonly noticeTarget?: HTMLElement | null;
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
  noticeTarget = null,
}: AgentViewRowProps): React.JSX.Element {
  const [chatTitle, ...chatDetails] = chatTabLabel.split(" · ");
  return (
    <div className={cn("flex shrink-0 items-center gap-2 in-data-[agent-header-compact]:max-w-full in-data-[agent-header-compact]:flex-wrap",
      view === "terminal" && "in-data-[agent-surface-layout=phone]:min-w-0 in-data-[agent-surface-layout=phone]:shrink in-data-[agent-surface-layout=phone]:flex-nowrap!")} data-agent-view-row="">
      <Tabs
        className={cn("in-data-[agent-header-compact]:max-w-full", view === "terminal" && "in-data-[agent-surface-layout=phone]:min-w-0")}
        onValueChange={(value) => {
          if (isAgentView(value)) onSelect(value);
        }}
        value={view}
      >
        <TabsList aria-label="Agent view" data-touch-exempt="agent-header" className={cn("flex h-auto! gap-0.5 rounded border border-border-strong bg-surface p-0.5 in-data-[agent-header-compact]:min-h-[calc(var(--spacing-5)+2px)] in-data-[agent-header-compact]:max-w-full in-data-[agent-header-compact]:flex-wrap in-data-[agent-header-compact]:justify-start in-data-[agent-header-compact]:py-0",
          view === "terminal" && "in-data-[agent-surface-layout=phone]:flex-nowrap!")}>
          {(["chat", "terminal"] as const).map((tab) => (
            // The panels sit outside the tab list, so each tab names its own panel by id.
            <TabsTrigger
              aria-controls={`${switcherId}-${tab}-view`}
              aria-label={tab === "terminal" ? "Terminal" : chatTabLabel}
              className={cn("h-6! px-2 font-mono text-step--1 in-data-[agent-header-compact]:h-[var(--spacing-5)]! in-data-[agent-header-compact]:min-w-[44px] in-data-[agent-header-compact]:flex-[1_0_auto] data-[state=active]:bg-accent data-[state=active]:text-surface after:hidden",
                view === "terminal" && (tab === "terminal" ? "in-data-[agent-surface-layout=phone]:shrink-0!" : "in-data-[agent-surface-layout=phone]:shrink!"))}
              data-touch-exempt="agent-header"
              data-view-tab={tab}
              id={`${switcherId}-${tab}-tab`}
              key={tab}
              // Radix switches on mousedown; a screen reader's activation sends only a click.
              onClick={() => onSelect(tab)}
              value={tab}
            >
              {tab === "terminal" ? "Terminal" : (
                <span className="flex min-w-0">
                  <span className="shrink-0">{chatTitle}</span>
                  {chatDetails.length === 0 ? null : <span className="min-w-0 truncate whitespace-pre">{` · ${chatDetails.join(" · ")}`}</span>}
                </span>
              )}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <label className={`flex h-7 shrink-0 items-center gap-1 text-step--1 text-ink in-data-[agent-header-compact]:h-[var(--spacing-5)] ${view === "terminal" ? "in-data-[agent-surface-layout=phone]:hidden" : ""}`}>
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
      {agent === undefined ? null : <FixedSizeSwitch agent={agent} noticeTarget={noticeTarget} />}
    </div>
  );
}

/** Keeps the agent's terminal at one size for every device; the host stores it. */
function FixedSizeSwitch({ agent, noticeTarget }: { agent: AgentRow; noticeTarget: HTMLElement | null }): React.JSX.Element | null {
  const send = useContext(PaneSizeContext);
  const { paneSize, cairnAgentId } = agent;
  const [notSavedFor, setNotSavedFor] = useState<string>();
  if (send === null || paneSize === undefined) return null;
  const key = JSON.stringify([agent.machine, cairnAgentId ?? agent.id]);
  const notice = fixedSizeNotice(paneSize, notSavedFor, key);
  const description = `Keeps this terminal ${PINNED_PANE_SIZE.columns}x${PINNED_PANE_SIZE.rows} on every device`;
  return (
    <>
      <div className="relative flex shrink-0 items-center gap-2 in-data-[agent-surface-layout=phone]:gap-0"><label
        className="flex h-7 shrink-0 items-center gap-0.5 text-step--1 text-ink in-data-[agent-header-compact]:h-[var(--spacing-5)]"
        title={description}
      >
        <span className="relative z-10 flex size-4 shrink-0 items-center justify-center in-data-[agent-surface-layout=phone]:before:absolute in-data-[agent-surface-layout=phone]:before:-left-1 in-data-[agent-surface-layout=phone]:before:-right-1 in-data-[agent-surface-layout=phone]:before:top-1/2 in-data-[agent-surface-layout=phone]:before:h-11 in-data-[agent-surface-layout=phone]:before:-translate-y-1/2 in-data-[agent-surface-layout=phone]:before:content-['']">
        <input
          aria-label="Fixed size"
          aria-description={description}
          checked={keepsSize(paneSize)}
          className="relative z-10 size-4 shrink-0"
          data-fixed-size-toggle
          data-touch-exempt="agent-header"
          // With no readable ID there is nothing to store a press under.
          disabled={paneSize === "unavailable" || cairnAgentId === undefined}
          onChange={(event) => {
            if (cairnAgentId === undefined) return;
            setNotSavedFor(undefined);
            void send({ nodeId: agent.machine, paneId: agent.paneId, cairnAgentId }, event.currentTarget.checked)
              .then((saved) => setNotSavedFor(saved ? undefined : key));
          }}
          type="checkbox"
        />
        </span>
        <span className="in-data-[agent-surface-layout=phone]:invisible">Fixed size</span>
      </label>
      <Popover>
        <PopoverTrigger aria-label="About fixed size" title={description} className="size-4 shrink-0 cursor-pointer underline text-step--1 pointer-coarse:size-11 in-data-[agent-surface-layout=phone]:absolute in-data-[agent-surface-layout=phone]:right-[-2px] in-data-[agent-surface-layout=phone]:left-[20px] in-data-[agent-surface-layout=phone]:top-1/2 in-data-[agent-surface-layout=phone]:h-11 in-data-[agent-surface-layout=phone]:w-auto! in-data-[agent-surface-layout=phone]:min-w-11 in-data-[agent-surface-layout=phone]:border-0! in-data-[agent-surface-layout=phone]:bg-transparent! in-data-[agent-surface-layout=phone]:p-0! in-data-[agent-surface-layout=phone]:[&&]:px-0! in-data-[agent-surface-layout=phone]:-translate-y-1/2" type="button"><span className="in-data-[agent-surface-layout=phone]:hidden">?</span><span className="hidden in-data-[agent-surface-layout=phone]:inline">Fixed size</span></PopoverTrigger>
        <PopoverContent align="start" className="w-auto p-2 text-step--1">{description}</PopoverContent>
      </Popover></div>
      {notice === undefined || noticeTarget === null ? null : createPortal(
        <span
          className="whitespace-nowrap text-step--1 text-ink"
          role="status"
          data-outcome=""
          title={paneSize === "cannot-keep" ? "A Herdr window on that machine sets its own size" : undefined}
        >
          {notice}
        </span>,
        noticeTarget,
      )}
    </>
  );
}
