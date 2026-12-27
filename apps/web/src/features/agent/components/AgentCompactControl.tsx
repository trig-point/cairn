import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../../shared/ui/index.ts";
import { startCompact, type CompactActions } from "../compactRun.ts";

/** One command button of the agent header. Key it by the agent's session, so nothing carries over. */
export function AgentCompactControl({ actions, disabled, idle, asking, noticeTarget }: {
  /** Absent where the agent takes no session command; a run and its notice outlast that. */
  actions: CompactActions | undefined;
  disabled: boolean;
  idle: boolean;
  asking: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);
  const off = disabled || actions === undefined;
  const latest = useRef({ actions, off, idle, asking });
  latest.current = { actions: actions ?? latest.current.actions, off, idle, asking };
  const cancel = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancel.current?.(), []);
  const compact = (): void => {
    const { follow } = latest.current.actions!;
    cancel.current?.();
    cancel.current = startCompact({
      follow,
      now: Date.now,
      send: () => latest.current.actions!.send(),
      maySend: () => !latest.current.off,
      idle: () => latest.current.idle,
      asking: () => latest.current.asking,
      onNotice: (notice, running) => setState({ notice, running }),
    });
  };

  if (actions === undefined && state === null) return null;
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      <Button data-touch-exempt="agent-header" disabled={off || state?.running === true} onClick={compact} type="button" variant="outline">
        Compact
      </Button>
      {noticeTarget === null || state === null ? null : createPortal(
        <span role="status" data-compact-state="" data-outcome="" title={state.notice}>{state.notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
