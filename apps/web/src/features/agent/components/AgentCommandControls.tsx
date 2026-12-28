import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { AgentActionConfirmation } from "../../../shared/components/AgentActionConfirmation.tsx";
import { Button } from "../../../shared/ui/index.ts";
import { startCompact, startNewConversation, type CommandActions } from "../commandRun.ts";

const after = (milliseconds: number, callback: () => void): (() => void) => {
  const timer = setTimeout(callback, milliseconds);
  return () => clearTimeout(timer);
};

/** The command buttons of the agent header. Key them by the agent's session, so nothing carries over. */
export function AgentCommandControls({ actions, disabled, idle, asking, noticeTarget }: {
  /** Absent where the agent takes no session command; a run and its notice outlast that. */
  actions: CommandActions | undefined;
  disabled: boolean;
  idle: boolean;
  asking: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);
  const off = disabled || actions === undefined;
  const [confirming, setConfirming] = useState(false);
  const latest = useRef({ actions, off, idle, asking });
  latest.current = { actions: actions ?? latest.current.actions, off, idle, asking };
  const cancel = useRef<(() => void) | undefined>(undefined);
  const row = useRef<HTMLDivElement>(null);
  // The question ends with the actions it asked about, so their return does not reopen it.
  if (confirming && actions === undefined) setConfirming(false);
  useEffect(() => () => cancel.current?.(), []);
  const compact = (): void => {
    const { follow } = latest.current.actions!;
    cancel.current?.();
    cancel.current = startCompact({
      follow,
      now: Date.now,
      send: (command) => latest.current.actions!.send(command),
      maySend: () => !latest.current.off,
      idle: () => latest.current.idle,
      asking: () => latest.current.asking,
      onNotice: (notice, running) => setState({ notice, running }),
    });
  };

  const newConversation = (): void => {
    setConfirming(false);
    cancel.current?.();
    cancel.current = startNewConversation({
      after,
      send: (command) => latest.current.actions!.send(command),
      maySend: () => !latest.current.off,
      onNotice: (notice, running) => setState({ notice, running }),
    });
  };

  if (actions === undefined && state === null) return null;
  const blocked = off || state?.running === true;
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden" ref={row} tabIndex={-1}>
      <Button data-touch-exempt="agent-header" disabled={blocked} onClick={compact} type="button" variant="outline">
        Compact
      </Button>
      <Button data-touch-exempt="agent-header" disabled={blocked} onClick={() => setConfirming(true)} type="button" variant="outline">
        New conversation
      </Button>
      {!confirming ? null : (
        <AgentActionConfirmation title="Start a new conversation?" label="New conversation confirmation" modal confirmText="Start"
          onCancel={() => setConfirming(false)} onConfirm={blocked ? undefined : newConversation} fallbackFocus={() => row.current}>
          <p className="m-0">This one stays in the resume list of its folder.</p>
        </AgentActionConfirmation>
      )}
      {noticeTarget === null || state === null ? null : createPortal(
        <span role="status" data-command-state="" data-outcome="" title={state.notice}>{state.notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
