import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../../shared/ui/index.ts";
import { startCompact, type CompactActions } from "../compactRun.ts";

/** One command button of the agent header. Key it by the agent's session, so nothing carries over. */
export function AgentCompactControl({ actions, disabled, idle, noticeTarget }: {
  actions: CompactActions;
  disabled: boolean;
  idle: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element {
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);
  const latest = useRef({ actions, disabled, idle });
  latest.current = { actions, disabled, idle };
  const cancel = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancel.current?.(), []);
  const compact = (): void => {
    cancel.current?.();
    cancel.current = startCompact({
      follow: latest.current.actions.follow,
      now: Date.now,
      send: () => latest.current.actions.send(),
      maySend: () => !latest.current.disabled,
      idle: () => latest.current.idle,
      onNotice: (notice, running) => setState({ notice, running }),
    });
  };

  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden">
      <Button data-touch-exempt="agent-header" disabled={disabled || state?.running === true} onClick={compact} type="button" variant="outline">
        Compact
      </Button>
      {noticeTarget === null || state === null ? null : createPortal(
        <span role="status" data-compact-state="" data-outcome="" title={state.notice}>{state.notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
