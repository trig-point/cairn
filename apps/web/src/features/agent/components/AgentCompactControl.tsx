import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../../shared/ui/index.ts";
import { browserChatClock, chatTranscriptCacheFor, useChatTranscriptTransport } from "../../chat/index.ts";
import { useChatRefreshInterval } from "../../settings/index.ts";
import { startCompact, type SendCompact } from "../compactRun.ts";

/** One command button of the agent header. Key it by the agent's session, so nothing carries over. */
export function AgentCompactControl({ nodeId, sessionId, send, disabled, idle, noticeTarget }: {
  nodeId: string;
  sessionId: string;
  send: SendCompact;
  disabled: boolean;
  idle: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element {
  const transport = useChatTranscriptTransport();
  const { interval } = useChatRefreshInterval();
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);
  const latest = useRef({ send, disabled, idle });
  latest.current = { send, disabled, idle };
  const cancel = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancel.current?.(), []);
  const compact = (): void => {
    cancel.current?.();
    cancel.current = startCompact({
      follow: () => chatTranscriptCacheFor(transport, browserChatClock, interval).follow({ nodeId, vendor: "claude", sessionId }),
      now: browserChatClock.now,
      send: () => latest.current.send(),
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
