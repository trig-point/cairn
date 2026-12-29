import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronUp } from "lucide-react";

import { useLayoutRange } from "../../../shared/layoutRange.ts";
import { Button } from "../../../shared/ui/index.ts";
import { RenameCommandTarget } from "../../rename/index.tsx";
import { readHeaderCollapsed, saveHeaderCollapsed } from "../state/agentViewPreferences.ts";
import type { LeaseState } from "../../lease/index.ts";
import { RoleMark } from "../../../shared/ui/RoleMark.tsx";
import type { MarkedRole } from "../../../shared/fleet/roleMarks.ts";

export interface AgentTopBarProps {
  /** Leaves the agent; absent, the bar has no back control. */
  readonly onBack?: (() => void) | undefined;
  /** How many other agents need the operator, shown on the back control when above zero. */
  readonly backCount?: number | undefined;
  /** The agent's name heading. */
  readonly name: ReactNode;
  /** The full name, for the hover text when the heading is cut short. */
  readonly nameTitle: string;
  /** Liveness, any question or block, and how long. */
  readonly status: ReactNode;
  /** Machine, harness, model and effort, in that order. */
  readonly launch: string;
  /** The full launch values, for the hover text. */
  readonly launchTitle?: string | undefined;
  /** Marked before the name. */
  readonly role: MarkedRole | undefined;
  /** The orchestrator line, such as "under atlas-orch"; empty draws none. */
  readonly lineage: string;
  readonly leaseState: LeaseState["kind"];
  readonly commands: ReactNode;
  readonly kill: ReactNode;
  /** The page's notices, to the right of Kill, or of the arrow while the bar is collapsed. */
  readonly notices?: ReactNode;
  /** The inner screen and desktop draw the bar inside the page's padding, with a larger name and no rule under it. */
  readonly wide?: boolean | undefined;
}

function backLabel(backCount: number): string {
  if (backCount === 0) {
    return "Back to the fleet";
  }
  return backCount === 1 ? "Back to the fleet, 1 other agent needs you" : `Back to the fleet, ${String(backCount)} other agents need you`;
}

function BackControl({ onBack, backCount }: { onBack: (() => void) | undefined; backCount: number }): React.JSX.Element | null {
  if (onBack === undefined) {
    return null;
  }
  return (
    <Button
      aria-label={backLabel(backCount)}
      className="relative size-7 min-h-0! min-w-0! shrink-0 px-1 text-ink in-data-[agent-header-compact]:h-[var(--spacing-5)]"
      data-agent-back=""
      data-touch-exempt="agent-header"
      onClick={onBack}
      size="icon"
      type="button"
      variant="ghost"
    >
      <ChevronLeft aria-hidden className="size-5!" />
      {backCount === 0 ? null : (
        <span
          aria-hidden
          className="absolute top-0 right-0 flex min-w-4 items-center justify-center rounded-full bg-needs-human px-1 text-step--1 leading-tight font-semibold text-surface"
          data-agent-back-count={backCount}
        >
          {backCount}
        </span>
      )}
    </Button>
  );
}

/** While the bar is collapsed only a notice's button can show here, and it has to fit the bar's height. */
const COLLAPSED_COMMANDS = "min-w-0 flex-1 [&_button]:h-5! [&_button]:min-w-0! in-data-[agent-surface-layout=phone]:[&_[data-walk=agent-stop]]:h-[44px]!";

/** The agent page's top bar: back, who the agent is and what it is doing, and its controls. */
export function AgentTopBar({
  onBack,
  backCount = 0,
  name,
  nameTitle,
  status,
  launch,
  launchTitle,
  role,
  lineage,
  leaseState,
  commands,
  kill,
  notices,
  wide = false,
}: AgentTopBarProps): React.JSX.Element {
  const compact = useLayoutRange() !== "desktop";
  // Phones and tablets are tapped, so their control row uses full touch targets.
  const commandSize = compact
    ? "[&_button]:h-[44px]! [&_button]:min-w-[44px]! [&_button]:px-2! [&_label]:h-[44px]!"
    : "py-0.5 [&_button]:h-7! [&_button:not([data-view-tab])]:min-w-0! [&_button]:px-2! [&_button[data-slot=tabs-trigger]]:h-6!";
  const [collapsed, setCollapsed] = useState(readHeaderCollapsed);
  const [renameTarget, setRenameTarget] = useState<HTMLDivElement | null>(null);
  const toggle = (): void => {
    saveHeaderCollapsed(!collapsed);
    setCollapsed(!collapsed);
  };
  return (
    <div className="min-w-0 @container/agent-header" data-agent-header-compact={compact ? "" : undefined}>
      {/* Button sizes snap instead of animating, since the terminal below refits to the header's final height. */}
      <header
        className={`flex min-w-0 border-b border-border [&_button]:transition-colors! ${collapsed ? "h-7 items-center in-data-[agent-surface-layout=phone]:has-[[data-walk=agent-stop]]:h-[45px]" : "flex-col gap-0.5 py-0.5"} ${wide ? "" : "px-2"}`}
        data-agent-top-bar=""
        data-agent-header-collapsed={collapsed ? "" : undefined}
        data-walk="agent-identity"
        data-lease-state={leaseState}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5" data-agent-identity="">
          <BackControl onBack={onBack} backCount={backCount} />
          <Button
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand agent header" : "Collapse agent header"}
            className="size-7 h-6 min-h-0! min-w-0! p-0 in-data-[agent-header-compact]:h-[var(--spacing-5)]"
            data-touch-exempt="agent-header"
            onClick={toggle}
            size="icon"
            type="button"
            variant="ghost"
          >
            {collapsed ? <ChevronDown aria-hidden /> : <ChevronUp aria-hidden />}
          </Button>
          <div className={collapsed ? "hidden" : "contents"}>
            <div
              className="flex min-w-0 max-w-full items-center gap-1 [&>span]:flex [&>*]:min-w-0 [&_h1]:min-w-0 [&_h1]:text-step-1! [&_h1]:[overflow-wrap:anywhere] [&:has(input)]:min-w-[5rem]"
              data-agent-heading=""
              title={nameTitle}
            >
              <RenameCommandTarget.Provider value={renameTarget}>{name}</RenameCommandTarget.Provider>
              {/* Read after the name, drawn before it. */}
              {role === undefined ? null : <span className="order-first flex-none"><RoleMark role={role} /></span>}
            </div>
            {/* A fixed basis and one line, so a status change never moves this group to another line and refits the terminal. */}
            <div className="flex min-w-0 flex-1 basis-48 items-baseline gap-x-1.5 text-step--1">
              <div className="flex min-w-0 max-w-fit grow basis-0 items-baseline gap-1.5" data-agent-details="">
                <p className="m-0 truncate font-mono text-ink-2" data-agent-launch="" title={launchTitle}>
                  {launch}
                </p>
                {lineage === "" ? null : (
                  <p className="m-0 shrink-[4] truncate text-ink-3" data-agent-lineage="" title={lineage}>
                    {lineage}
                  </p>
                )}
              </div>
              <div className="contents" data-agent-readings="">
                {status}
              </div>
            </div>
          </div>
        </div>
        <div
          className={`flex items-center gap-1 whitespace-nowrap [&_button]:min-h-0! [&_button]:py-0! [&_button]:text-step--1 ${collapsed ? COLLAPSED_COMMANDS : commandSize}`}
          data-agent-controls=""
          tabIndex={-1}
        >
          {/* Stop stays when the header collapses: it has no other place while the message box is out of sight. */}
          <div className={collapsed ? "flex shrink-0 items-center [&>:not([data-walk=agent-stop])]:hidden" : "flex min-w-0 flex-wrap items-center gap-1"}>
            {commands}
            <div className="contents" ref={setRenameTarget} />
            {kill}
          </div>
          {notices}
        </div>
      </header>
    </div>
  );
}
