import type { ChatTranscriptHold, TranscriptItem } from "../chat/index.ts";
import type { AgentRow, SessionAgentRow } from "../../shared/fleet/model.ts";
import type { LeaseState } from "../lease/index.ts";
import type { SendTransportContextValue } from "../send/index.ts";
import { inputEpoch } from "./sendKeysForAgent.ts";

export type CompactReply = Awaited<ReturnType<NonNullable<SendTransportContextValue["sendSessionCommand"]>>>;
export type SendCompact = () => Promise<CompactReply>;
/** What the page gives the button: the send, and a hold on the chat's transcript of the same session. */
export interface CompactActions {
  readonly send: SendCompact;
  readonly follow: () => ChatTranscriptHold;
}

/** How long an idle agent with no new compaction, or a record that cannot be read, is waited for. */
export const COMPACT_QUIET_WAIT_MS = 10_000;
/** How long after the send an agent that goes on working is waited for. */
export const COMPACT_LIMIT_MS = 10 * 60_000;

/** Absent for another kind of agent, or where the machine does not offer session commands. */
export function compactSender(
  agent: Pick<SessionAgentRow, "agentKind" | "machine" | "sessionId" | "occurrenceId">,
  leaseState: LeaseState,
  sendTransport: Pick<SendTransportContextValue, "sessionCommandsAvailable" | "sendSessionCommand">,
): SendCompact | undefined {
  const send = sendTransport.sendSessionCommand;
  if (agent.agentKind !== "claude" || send === undefined || sendTransport.sessionCommandsAvailable?.(agent.machine) !== true) return undefined;
  const key = {
    nodeId: agent.machine,
    sessionId: agent.sessionId,
    ...(agent.occurrenceId === undefined ? {} : { targetOccurrenceId: agent.occurrenceId }),
  };
  return () => send(key, inputEpoch(leaseState), "/compact");
}

export function agentIsIdle(agent: Pick<AgentRow, "assignment" | "liveness" | "questionId" | "background">): boolean {
  return agent.assignment === "waiting" && agent.liveness === "idle" && agent.questionId === null && agent.background !== true;
}

export interface CompactRunOptions {
  /** The chat's own cached transcript of the session, read for as long as the hold lasts. */
  readonly follow: () => ChatTranscriptHold;
  readonly now: () => number;
  readonly send: SendCompact;
  /** Asked again right before the send, which follows a read. */
  readonly maySend: () => boolean;
  readonly idle: () => boolean;
  /** A question or approval is open. */
  readonly asking: () => boolean;
  readonly onNotice: (notice: string, running: boolean) => void;
}

const compactions = (items: readonly TranscriptItem[]) => items.filter((item) => item.kind === "divider" && item.reason === "compaction");

/** Sends one Compact and waits for the agent's own record to show it. Returns the cancel. */
export function startCompact(options: CompactRunOptions): () => void {
  const { controller, release } = options.follow();
  let phase: "reading" | "sending" | "watching" = "reading";
  let newestBefore = "";
  let sentAt = 0;
  let known: ReadonlySet<string> = new Set();
  let failingSince: number | undefined;
  let idleSince: number | undefined;
  let done = false;
  let stopListening = (): void => undefined;

  const stop = (): void => {
    if (done) return;
    done = true;
    stopListening();
    release();
  };
  const end = (notice: string): void => {
    stop();
    options.onNotice(notice, false);
  };
  const unread = (): void => end(phase === "reading" ? "Compact not sent" : "Compaction not confirmed");

  const send = (items: readonly TranscriptItem[]): void => {
    if (!options.maySend()) {
      end("Compact not sent");
      return;
    }
    // Both times are the agent's own record's, so this browser's clock does not matter.
    newestBefore = items.reduce((newest, item) => (item.recordedAt ?? "") > newest ? item.recordedAt! : newest, "");
    known = new Set(compactions(items).map((item) => item.itemId));
    phase = "sending";
    sentAt = options.now();
    void options.send().then((reply) => {
      if (done) return;
      if (reply.outcome === "delivered") phase = "watching";
      else if (reply.outcome === "menu-open") end("Compact opened a menu");
      else if (reply.outcome === "unknown") end("Compact delivery unknown");
      else end(`Compact refused: ${reply.reason}`);
    });
  };

  options.onNotice("Compacting", true);
  /** A reader that is down is still read, so only another failure ends the run at once. */
  const failedForGood = (): boolean => {
    const { status, failure } = controller.getState();
    return status === "failed" && failure?.transcriptRefusal !== "reader-unavailable";
  };
  // A transcript that already failed for good is never read again.
  if (failedForGood()) {
    unread();
    return stop;
  }
  stopListening = controller.onRead((read) => {
    const { items, status } = controller.getState();
    if (!read || status === "failed") {
      failingSince ??= options.now();
      if (failedForGood() || options.now() - failingSince >= COMPACT_QUIET_WAIT_MS) unread();
      return;
    }
    failingSince = undefined;
    if (phase === "reading") {
      send(items);
    } else if (phase === "watching") {
      if (compactions(items).some((item) => !known.has(item.itemId) && (item.recordedAt ?? "") > newestBefore)) {
        end("Compacted");
        return;
      }
      if (options.asking() || options.now() - sentAt >= COMPACT_LIMIT_MS) {
        end("Compaction not confirmed");
        return;
      }
      idleSince = options.idle() ? idleSince ?? options.now() : undefined;
      if (idleSince !== undefined && options.now() - idleSince >= COMPACT_QUIET_WAIT_MS) end("Not compacted");
    }
  });
  return stop;
}
