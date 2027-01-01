import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { AgentActionConfirmation } from "../../../shared/components/AgentActionConfirmation.tsx";
import { Button, Popover, PopoverContent, PopoverTrigger } from "../../../shared/ui/index.ts";
import type { AgentCompactRequestMessage, AgentStateMessage } from "@cairn/contract";
import { startNewConversation, type CommandActions, type CompactControl } from "../commandRun.ts";

const after = (milliseconds: number, callback: () => void): (() => void) => {
  const timer = setTimeout(callback, milliseconds);
  return () => clearTimeout(timer);
};

type Press = NonNullable<AgentStateMessage["compactPress"]>;
type PressReading = Readonly<{ step: Press["step"] | undefined; reason: Press["reason"]; detail: Press["detail"] }>;
type RequestState =
  | { kind: "pending" }
  | { kind: "refused"; reason: string; reading: PressReading }
  | { kind: "unknown"; reading: PressReading };

const ENDINGS = {
  compacted: { text: "Compacted", retry: false },
  "already-compacted": { text: "Already compacted", retry: false },
  "not-confirmed": { text: "Handoff not confirmed", retry: true },
  "out-of-date": { text: "Handoff out of date", retry: true },
  "send-refused": { text: "Compact refused", retry: true },
  "agent-changed": { text: "Agent session changed", retry: true },
  cancelled: { text: "Compact cancelled", retry: true },
  "compaction-unconfirmed": { text: "Compaction not confirmed", retry: false },
  "compact-sent": { text: "Compact already sent", retry: false },
  "host-restarted": { text: "Host restarted", retry: true },
} as const satisfies Record<NonNullable<Press["reason"]>, { text: string; retry: boolean }>;

function compactStatus(press: PressReading): string | undefined {
  switch (press.step) {
    case "handoff": return "Updating handoff";
    case "compacting": return "Compacting";
    case "ended":
      return press.reason === undefined ? "Compact result unknown"
        : press.reason === "send-refused" && press.detail !== undefined ? press.detail : ENDINGS[press.reason].text;
    case undefined: return undefined;
  }
}

function compactRequestNotice(request: RequestState | undefined, reading: PressReading): string | undefined {
  if (request === undefined || request.kind === "pending" || request.reading !== reading) return undefined;
  return request.kind === "refused" ? request.reason : "Compact request unconfirmed";
}

function compactPresentation(press: PressReading, request: RequestState | undefined,
  compact: CompactControl | undefined, startingConversation: boolean, busy: boolean) {
  const compactPending = request?.kind === "pending";
  const requestNotice = compactRequestNotice(request, press);
  const compactRunning = press.step === "handoff" || press.step === "compacting";
  const unavailable = compact?.kind === "unavailable" ? compact.reason : undefined;
  const compactOff = compact?.kind !== "available" || compactPending || startingConversation || (!compactRunning && busy);
  const retry = press.step === "ended" && press.reason !== undefined && ENDINGS[press.reason].retry
    && (request?.kind !== "unknown" || request.reading.reason !== press.reason);
  const notice = [compactStatus(press), requestNotice].filter(Boolean).join(" · ");
  return { compactPending, compactRunning, unavailable, compactOff, retry, notice };
}

/** The command buttons of the agent header. Key them by the agent's session, so nothing carries over. */
export function CommandReason({ label, reason }: { label: string; reason: string | undefined }): React.JSX.Element | null {
  if (reason === undefined) return null;
  return <Popover>
    <PopoverTrigger aria-label="Why unavailable" aria-description={label} title={reason}
      className="absolute inset-0 cursor-help bg-transparent text-transparent focus-visible:outline-2 focus-visible:outline-accent" type="button">?</PopoverTrigger>
    <PopoverContent align="start" className="w-auto p-2 text-step--1">{reason}</PopoverContent>
  </Popover>;
}

function compactDisabledReason(off: boolean, unavailable: string | undefined, pending: boolean,
  starting: boolean, reason: string | undefined, asking: boolean): string | undefined {
  if (!off) return undefined;
  return unavailable ?? (pending ? "Compact pending" : starting ? "Starting" : reason ?? (asking ? "Question open" : "Compact unavailable"));
}

function conversationDisabledReason(blocked: boolean, compactRunning: boolean, compactPending: boolean,
  reason: string | undefined, starting: boolean): string | undefined {
  if (!blocked && !compactRunning && !compactPending) return undefined;
  return reason ?? (starting ? "Starting" : compactRunning || compactPending ? "Compact in progress" : "Feature unavailable");
}

export function AgentCommandControls({ actions, compact, press, reason, asking, noticeTarget }: {
  /** Absent where the agent takes no session command; a run and its notice outlast that. */
  actions: CommandActions | undefined;
  reason: string | undefined;
  compact: CompactControl | undefined;
  press: Press | undefined;
  asking: boolean;
  noticeTarget: HTMLElement | null;
}): React.JSX.Element | null {
  const [state, setState] = useState<{ notice: string; running: boolean } | null>(null);
  const off = reason !== undefined || actions === undefined;
  const [request, setRequest] = useState<RequestState>();
  const { step, reason: pressReason, detail } = press ?? {};
  const reading = useMemo(() => ({ step, reason: pressReason, detail }), [step, pressReason, detail]);
  const { compactPending, compactRunning, unavailable, compactOff, retry, notice } =
    compactPresentation(reading, request, compact, state?.running === true, reason !== undefined || asking);
  const [confirming, setConfirming] = useState(false);
  const latest = useRef({ actions, off });
  latest.current = { actions: actions ?? latest.current.actions, off };
  const cancel = useRef<(() => void) | undefined>(undefined);
  const row = useRef<HTMLDivElement>(null);
  // The question ends with the actions it asked about, so their return does not reopen it.
  if (confirming && actions === undefined) setConfirming(false);
  useEffect(() => () => cancel.current?.(), []);
  const requestCompact = async (step: AgentCompactRequestMessage["step"]): Promise<void> => {
    if (compactOff || compact?.kind !== "available") return;
    setRequest({ kind: "pending" });
    const reply = await compact.request(step);
    switch (reply.outcome) {
      case "accepted": setRequest(undefined); break;
      case "refused": setRequest({ kind: "refused", reason: reply.reason, reading }); break;
      case "unknown": setRequest({ kind: "unknown", reading }); break;
    }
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

  if (actions === undefined && compact === undefined && state === null) return null;
  const blocked = off || state?.running === true;
  const compactReason = compactDisabledReason(compactOff, unavailable, compactPending, state?.running === true, reason, asking);
  const conversationReason = conversationDisabledReason(blocked, compactRunning, compactPending, reason, state?.running === true);
  return (
    <div className="ms-1 flex shrink-0 items-center gap-1 in-data-[agent-header-compact]:hidden" ref={row} tabIndex={-1}>
      {compact === undefined ? null : (
        <div className="relative"><Button data-touch-exempt="agent-header" disabled={compactReason !== undefined} title={compactReason} aria-description={compactReason}
          className="disabled:pointer-events-auto"
          onClick={() => { void requestCompact(compactRunning ? "cancel" : "start"); }} type="button" variant="outline">
          {compactRunning ? "Cancel Compact" : "Compact"}
        </Button><CommandReason label="Compact" reason={compactReason} /></div>
      )}
      {retry && compact?.kind === "available" ? (
        <Button data-touch-exempt="agent-header" disabled={compactOff}
          onClick={() => { void requestCompact("anyway"); }} type="button" variant="outline">
          Compact anyway
        </Button>
      ) : null}
      {actions === undefined && state === null ? null : (
        <div className="relative"><Button data-touch-exempt="agent-header" disabled={conversationReason !== undefined} title={conversationReason} aria-description={conversationReason} onClick={() => setConfirming(true)} type="button" variant="outline">
          New conversation
        </Button><CommandReason label="New conversation" reason={conversationReason} /></div>
      )}
      {!confirming ? null : (
        <AgentActionConfirmation title="Start a new conversation?" label="New conversation confirmation" modal confirmText="Start"
          onCancel={() => setConfirming(false)} onConfirm={blocked || compactRunning || compactPending ? undefined : newConversation} fallbackFocus={() => row.current}>
          <p className="m-0">This one stays in the resume list of its folder.</p>
        </AgentActionConfirmation>
      )}
      {noticeTarget === null || notice === "" ? null : createPortal(
        <span role="status" data-command-state="" data-outcome="" title={notice}>
          {notice}
        </span>,
        noticeTarget,
      )}
      {noticeTarget === null || state === null ? null : createPortal(
        <span role="status" data-command-state="" data-outcome="" title={state.notice}>{state.notice}</span>,
        noticeTarget,
      )}
    </div>
  );
}
