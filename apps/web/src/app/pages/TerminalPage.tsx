import { useNavigate, useParams } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import {
  applyFeeds,
  dropUnreachable,
  preSessionNavigator,
  useFleetSnapshot,
  useFleetUiStore,
  useNewGroupClosesWithPage,
  useRailGroups,
  useRailWidthControls,
} from "../../features/fleet/index.ts";
import { TerminalPanel, type TerminalFrameProps } from "../../features/terminal/index.ts";
import { usePaneHeightHold } from "../../shared/usePaneHeightHold.ts";
import { fleetForDisplay, needsYouForDisplay } from "../../shared/fleet/derive.ts";
import { terminalName } from "../../shared/fleet/terminals.ts";
import { Shell } from "../layout/Shell.tsx";
import { agentNavigator, fleetShellChrome } from "./AgentPage.tsx";

export function TerminalPage(): React.JSX.Element {
  const { terminalId } = useParams({ strict: false });
  return (
    <TerminalPanel
      id={terminalId}
      frame={TerminalPageFrame}
      waiting={<Shell center={<p className="p-5 text-ink-2" role="status">Loading</p>} />}
    />
  );
}

function TerminalBody({ pane, notice, pageRef, onArea }: Readonly<{
  pageRef: React.RefObject<HTMLElement | null>;
  pane: React.ReactNode;
  notice: React.ReactNode;
  onArea: (area: CSSProperties | undefined) => void;
}>): React.JSX.Element {
  const regionRef = useRef<HTMLDivElement>(null);
  const paneBoxRef = useRef<HTMLDivElement>(null);
  const area = usePaneHeightHold(regionRef, paneBoxRef, false, pageRef);
  useLayoutEffect(() => onArea(area), [area, onArea]);
  return (
    // Laid over the terminal: a line that took height would resize the shell.
    <div className="relative min-h-0 flex-1" ref={regionRef}>
      <div className="absolute inset-0 overflow-y-auto overscroll-contain">
        <div className="h-full" ref={paneBoxRef}>{pane}</div>
      </div>
      {notice}
    </div>
  );
}

function TerminalPageFrame({ row, pane, notice, keyRow }: TerminalFrameProps): React.JSX.Element {
  const navigate = useNavigate();
  const fleet = useFleetSnapshot().data;
  const railGroups = useRailGroups();
  useNewGroupClosesWithPage();
  const railWidthControls = useRailWidthControls();
  const expandedGroupIds = useFleetUiStore((state) => state.expandedGroupIds);
  const toggleGroup = useFleetUiStore((state) => state.toggleGroup);

  const [name, setName] = useState<string | undefined>(undefined);
  const shownName = row === undefined ? name : terminalName(row);
  if (shownName !== name) setName(shownName);

  const pageRef = useRef<HTMLElement>(null);
  const [visibleArea, setVisibleArea] = useState<CSSProperties | undefined>(undefined);

  const center = (
    <section className="flex h-full min-h-0 flex-col gap-2 bg-bg p-2 has-[[data-terminal-key-row]]:pb-0" style={visibleArea} aria-label="Terminal" ref={pageRef}>
      <div className="flex items-center gap-2">
        <button type="button" className="button-quiet pointer-coarse:min-h-[44px] sm:hidden"
          onClick={() => void navigate({ to: "/" })}>Back</button>
        <h1 className="m-0 min-w-0 flex-1 truncate text-step-0 font-semibold text-ink">{shownName ?? "Terminal"}</h1>
      </div>
      <TerminalBody
        pageRef={pageRef}
        pane={pane}
        notice={notice}
        onArea={setVisibleArea}
      />
      {/* From the first frame: a bar that arrived later would leave the held box its height too tall. */}
      {keyRow}
    </section>
  );

  if (fleet === undefined) return <Shell phoneFullScreen backToAgents center={center} />;
  const snapshot = dropUnreachable(applyFeeds(fleetForDisplay(fleet)));
  return (
    <Shell
      {...fleetShellChrome({
        snapshot,
        attentionItems: needsYouForDisplay(fleet),
        selection: null,
        expandedGroupIds,
        railWidthControls,
        onAgentSelect: agentNavigator(navigate),
        onPreSessionSelect: preSessionNavigator((target) => void navigate(target)),
        onGroupToggle: toggleGroup,
        railGroups,
      })}
      phoneFullScreen
      backToAgents
      center={center}
    />
  );
}
