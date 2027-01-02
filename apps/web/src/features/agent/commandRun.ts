import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { GEMINI_MODEL_EFFORT_SUFFIX, MODEL_SWITCH_WAYS, agentKindAcceptsEffort, supportedAgentKindFor, type AgentEffortLevel, type ModelPair, type modelSwitchCommand } from "@cairn/contract";
import type { AgentRow, MachineFeed, SessionAgentRow } from "../../shared/fleet/model.ts";
import type { LeaseState } from "../lease/index.ts";
import type { SendTransportContextValue } from "../send/index.ts";
import { inputEpoch } from "../lease/index.ts";

export type CommandReply = Awaited<ReturnType<NonNullable<SendTransportContextValue["sendSessionCommand"]>>>;
type SessionCommand = "/clear" | ReturnType<typeof modelSwitchCommand>;
export type SendCommand = (command: SessionCommand) => Promise<CommandReply>;
export interface CommandActions {
  readonly send: SendCommand;
}

type CompactTransport = NonNullable<SendTransportContextValue["compact"]>;
export type CompactControl =
  | { kind: "unavailable"; reason: string }
  | { kind: "available"; request: (step: Parameters<CompactTransport["request"]>[1]) => ReturnType<CompactTransport["request"]> };

export function compactControl(
  agent: Pick<SessionAgentRow, "machine" | "sessionId">,
  machine: Pick<MachineFeed, "feed" | "actionCapabilities">,
  transport: CompactTransport | undefined,
): CompactControl {
  if (machine.feed !== "live") return { kind: "unavailable", reason: "Reconnect the machine" };
  if (transport?.available() !== true) return { kind: "unavailable", reason: "Connect to a host with Compact" };
  if (machine.actionCapabilities?.includes("agent.compact.proof") !== true) {
    return { kind: "unavailable", reason: `Update ${PRODUCT_NAME} on that machine` };
  }
  return { kind: "available", request: (step) => transport.request({ nodeId: agent.machine, sessionId: agent.sessionId }, step) };
}

/** Absent for another kind of agent, or where the machine does not offer session commands. */
export function commandSender(
  agent: Pick<SessionAgentRow, "agentKind" | "machine" | "sessionId" | "occurrenceId">,
  leaseState: LeaseState,
  sendTransport: Pick<SendTransportContextValue, "sessionCommandsAvailable" | "sendSessionCommand">,
): SendCommand | undefined {
  if (agent.agentKind !== "claude") return undefined;
  return sessionSender(agent, leaseState, sendTransport);
}

export function modelSwitchWay(kind: string | undefined): "menu" | "restart" | undefined {
  const supported = supportedAgentKindFor(kind ?? "");
  return supported === undefined ? undefined : MODEL_SWITCH_WAYS[supported];
}

/** Splits a Gemini model ID into the wire model slug and optional effort level. */
export function splitGeminiModelPair(chosen: string): ModelPair {
  const match = GEMINI_MODEL_EFFORT_SUFFIX.exec(chosen);
  if (match !== null) {
    const base = match[1]!;
    const suffix = match[2]!.toLowerCase();
    if (agentKindAcceptsEffort("gemini", suffix)) {
      return { model: base, effort: suffix as AgentEffortLevel };
    }
  }
  return { model: chosen, effort: null };
}

/** For a kind with a verified way to take another model; absent elsewhere. */
export function modelSwitchSender(...[agent, leaseState, sendTransport]: Parameters<typeof commandSender>): SendCommand | undefined {
  if (modelSwitchWay(agent.agentKind) !== "menu") return undefined;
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

function agentIsIdle(agent: Pick<AgentRow, "assignment" | "liveness" | "questionId" | "background">): boolean {
  return agent.assignment === "waiting" && agent.liveness === "idle" && agent.questionId === null && agent.background !== true;
}

export function commandDisabledReason(
  agent: Pick<AgentRow, "assignment" | "liveness" | "questionId" | "background">,
  canSend: boolean, asking: boolean, inputReason: string | null,
): string | undefined {
  if (asking || agent.questionId !== null) return "Question open";
  if (agent.background === true) return "Background work running";
  if (agent.assignment === "question") return "Question open";
  if (agent.assignment === "blocked") return "Agent blocked";
  if (agent.assignment === "unknown" || agent.liveness === "unknown") return "Agent status unknown";
  if (agent.liveness === "pending" || agent.liveness === "starting") return "Agent starting";
  if (agent.assignment === "working") return "Agent is working";
  if (!agentIsIdle(agent)) return "Agent not idle";
  return canSend ? undefined : inputReason ?? "Input unavailable";
}

interface CommandRunOptions {
  readonly send: SendCommand;
  /** Asked again right before the send. */
  readonly maySend: () => boolean;
  readonly onNotice: (notice: string, running: boolean) => void;
}

/** How long a delivered /clear waits for the agent to report its new session. */
const NEW_CONVERSATION_WAIT_MS = 10_000;

/** What to say for a send that did not reach the agent. */
function sendFailure(reply: CommandReply): string | undefined {
  if (reply.outcome === "delivered") return undefined;
  if (reply.outcome === "menu-open") return "New conversation opened a menu";
  if (reply.outcome === "unknown") return "New conversation delivery unknown";
  return `New conversation refused: ${reply.reason}`;
}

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
    const failure = sendFailure(reply);
    if (failure !== undefined) end(failure);
    else cancelWait = options.after(NEW_CONVERSATION_WAIT_MS, () => end("New conversation not confirmed"));
  });
  return stop;
}
