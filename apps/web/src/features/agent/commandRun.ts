import { MODEL_SWITCH_WAYS, supportedAgentKindFor, type modelSwitchCommand } from "@cairn/contract";
import type { ChatTranscriptHold, TranscriptItem } from "../chat/index.ts";
import type { AgentRow, SessionAgentRow } from "../../shared/fleet/model.ts";
import type { LeaseState } from "../lease/index.ts";
import type { SendTransportContextValue } from "../send/index.ts";
import { inputEpoch } from "./sendKeysForAgent.ts";

export type CommandReply = Awaited<ReturnType<NonNullable<SendTransportContextValue["sendSessionCommand"]>>>;
type SessionCommand = "/compact" | "/clear" | ReturnType<typeof modelSwitchCommand>;
export type SendCommand = (command: SessionCommand) => Promise<CommandReply>;
/** What the page gives the buttons: the send, and a hold on the chat's transcript of the same session. */
export interface CommandActions {
  readonly send: SendCommand;
  readonly follow: () => ChatTranscriptHold;
}

/** How long an idle agent with no new compaction, or a record that cannot be read, is waited for. */
export const COMPACT_QUIET_WAIT_MS = 10_000;
/** How long after the send an agent that goes on working is waited for. */
export const COMPACT_LIMIT_MS = 10 * 60_000;

/** Absent for another kind of agent, or where the machine does not offer session commands. */
export function commandSender(
  agent: Pick<SessionAgentRow, "agentKind" | "machine" | "sessionId" | "occurrenceId">,
  leaseState: LeaseState,
  sendTransport: Pick<SendTransportContextValue, "sessionCommandsAvailable" | "sendSessionCommand">,
): SendCommand | undefined {
  if (agent.agentKind !== "claude") return undefined;
  return sessionSender(agent, leaseState, sendTransport);
}

/** For a kind with a verified way to take another model; absent elsewhere. */
export function modelSwitchSender(...[agent, leaseState, sendTransport]: Parameters<typeof commandSender>): SendCommand | undefined {
  const kind = supportedAgentKindFor(agent.agentKind ?? "");
  if (kind === undefined || MODEL_SWITCH_WAYS[kind] === undefined) return undefined;
  return sessionSender(agent, leaseState, sendTransport);
}

function sessionSender(...[agent, leaseState, sendTransport]: Parameters<typeof commandSender>): SendCommand | undefined {
  const send = sendTransport.sendSessionCommand;
  if (send === undefined || sendTransport.sessionCommandsAvailable?.(agent.machine) !== true) return undefined;
  const key = {
    nodeId: agent.machine,
    sessionId: agent.sessionId,
    ...(agent.occurrenceId === undefined ? {} : { targetOccurrenceId: agent.occurrenceId }),
  };
  return (command) => send(key, inputEpoch(leaseState), command);
}

export function agentIsIdle(agent: Pick<AgentRow, "assignment" | "liveness" | "questionId" | "background">): boolean {
  return agent.assignment === "waiting" && agent.liveness === "idle" && agent.questionId === null && agent.background !== true;
}

interface CommandRunOptions {
  readonly send: SendCommand;
  /** Asked again right before the send. */
  readonly maySend: () => boolean;
  readonly onNotice: (notice: string, running: boolean) => void;
}

export interface CompactRunOptions extends CommandRunOptions {
  /** The chat's own cached transcript of the session, read for as long as the hold lasts. */
  readonly follow: () => ChatTranscriptHold;
  readonly now: () => number;
  readonly idle: () => boolean;
  /** A question or approval is open. */
  readonly asking: () => boolean;
}

/** What to say for a send that did not reach the agent; nothing for one that did. */
function sendFailure(name: "Compact" | "New conversation", reply: CommandReply): string | undefined {
  if (reply.outcome === "delivered") return undefined;
  if (reply.outcome === "menu-open") return `${name} opened a menu`;
  if (reply.outcome === "unknown") return `${name} delivery unknown`;
  return `${name} refused: ${reply.reason}`;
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
    void options.send("/compact").then((reply) => {
      if (done) return;
      const failure = sendFailure("Compact", reply);
      if (failure === undefined) phase = "watching";
      else end(failure);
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

/** How long a delivered /clear waits for the agent to report its new session. */
const NEW_CONVERSATION_WAIT_MS = 10_000;

export interface NewConversationOptions extends CommandRunOptions {
  /** Runs the callback once after the delay; the result cancels it. */
  readonly after: (milliseconds: number, callback: () => void) => () => void;
}

/**
 * Sends one /clear. The new session remounts the buttons, so success is never claimed here:
 * the run is cancelled then, and one still going after the wait says so. Returns the cancel.
 */
export function startNewConversation(options: NewConversationOptions): () => void {
  let done = false;
  let cancelWait = (): void => undefined;
  const stop = (): void => {
    done = true;
    cancelWait();
  };
  const end = (notice: string): void => {
    stop();
    options.onNotice(notice, false);
  };
  if (!options.maySend()) {
    end("New conversation not sent");
    return stop;
  }
  options.onNotice("Starting", true);
  void options.send("/clear").then((reply) => {
    if (done) return;
    const failure = sendFailure("New conversation", reply);
    if (failure !== undefined) end(failure);
    else cancelWait = options.after(NEW_CONVERSATION_WAIT_MS, () => end("New conversation not confirmed"));
  });
  return stop;
}
