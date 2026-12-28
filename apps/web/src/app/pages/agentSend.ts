import { isSlashPrompt, resolvePromptDelivery, type EncodedPromptAttachment, type PromptDeliveryWay } from "@cairn/contract";
import type { CancelReply } from "../../features/send/index.ts";
import type { SessionAgentRow } from "../../shared/fleet/model.js";
import { STARTING_ATTACHMENT_TEXT } from "../../features/send/index.ts";
import { occurrenceLeaseKey, type LeaseState } from "../../features/lease/state.ts";
import type { ClearLineReply, SendKey, SendTransportContextValue } from "../../features/send/hooks/useSendState.js";
import type { KillRecord, KillTarget } from "../../features/kill/state.js";
import { inputEpoch } from "../../features/agent/sendKeysForAgent.ts";
import {
  canSendToAgent,
  formatTerminalAge,
  type KillEvidence,
  type PromptSubmit,
  type SendSubmissionResult,
} from "../../features/agent/surfaceState.ts";
import type { AnswerTransportContextValue } from "../../features/answer/hooks/useAnswerState.ts";
import type { ForgetTransportContextValue } from "../../features/forget/hooks/useForgetState.js";
import type { TerminalDataSource } from "../../features/send/index.ts";
import { realAgentName, type AgentRow, type FeedState, type MachineFeed } from "../../shared/fleet/model.ts";

function sendKeyForAgent(agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId">): SendKey {
  return {
    nodeId: agent.machine,
    sessionId: agent.sessionId,
    ...(agent.occurrenceId === undefined ? {} : { targetOccurrenceId: agent.occurrenceId }),
  };
}

export function sendInputForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId">,
  feedState: FeedState,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  input: string,
): boolean {
  if (!canSendToAgent(feedState, leaseState, sendTransport.takeoverAvailable?.() === true)) {
    return false;
  }
  return sendTransport.sendInput(sendKeyForAgent(agent), inputEpoch(leaseState), input);
}

export { sendKeysForAgent } from "../../features/agent/sendKeysForAgent.ts";

/** Answers the agent's question; like every input, it carries the epoch rule that takeover needs. */
export function sendAnswerForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "id">,
  leaseState: LeaseState,
  answerTransport: Pick<AnswerTransportContextValue, "sendAnswer">,
  questionId: string,
  answer: string,
  freeText?: boolean,
  open?: boolean,
): string | null {
  return answerTransport.sendAnswer(
    { nodeId: agent.machine, sessionId: agent.sessionId },
    agent.id,
    questionId,
    inputEpoch(leaseState),
    answer,
    freeText,
    open,
  );
}

/** A starting agent takes everything as occurrence keys; the sidecar and the bridge decide the rest. */
export function sendKeysForStartingAgent(
  leaseKey: SendKey,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  data: string,
  source: TerminalDataSource,
): boolean {
  if (source === "reply") {
    return sendTransport.sendTerminalReply?.(leaseKey, leaseState.epoch, data) === true;
  }
  return sendTransport.sendKeys(leaseKey, inputEpoch(leaseState), data);
}

/** Undefined while this agent's line cannot be cleared from the page. */
export function clearLineForAgent(
  agent: Readonly<{ machine: string; sessionId: string | null; occurrenceId?: string | undefined }>,
  machineFeed: Readonly<{ clearLine?: boolean }> | undefined,
  leaseState: LeaseState,
  sendTransport: Pick<SendTransportContextValue, "clearInputLine">,
): ((rows: readonly string[]) => Promise<ClearLineReply>) | undefined {
  const { clearInputLine } = sendTransport;
  const { machine, sessionId, occurrenceId } = agent;
  if (clearInputLine === undefined || machineFeed?.clearLine !== true || sessionId === null || occurrenceId === undefined) return undefined;
  return (rows) => clearInputLine({ nodeId: machine, sessionId, targetOccurrenceId: occurrenceId }, inputEpoch(leaseState), rows);
}

/** Undefined while this agent's waiting messages cannot be taken back from the page. */
export function cancelWaitingForAgent(
  agent: Readonly<{ machine: string; sessionId: string | null; occurrenceId?: string | undefined }>,
  leaseState: LeaseState,
  sendTransport: Pick<SendTransportContextValue, "cancelWaiting">,
): ((sendIds: readonly string[]) => Promise<CancelReply>) | undefined {
  const { cancelWaiting } = sendTransport;
  const { machine, sessionId, occurrenceId } = agent;
  if (cancelWaiting === undefined || sessionId === null || occurrenceId === undefined) return undefined;
  return (sendIds) => cancelWaiting({ nodeId: machine, sessionId, targetOccurrenceId: occurrenceId }, inputEpoch(leaseState), sendIds);
}

export function sendPromptForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId"> & Partial<Pick<AgentRow, "agentKind" | "assignment" | "background">>,
  feedState: FeedState,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  prompt: string,
  attachments?: readonly EncodedPromptAttachment[],
  delivery?: PromptDeliveryWay,
  machineOs?: string,
): SendSubmissionResult {
  if (!canSendToAgent(feedState, leaseState, sendTransport.takeoverAvailable?.() === true)) {
    return false;
  }
  const hasAttachments = attachments !== undefined;
  const effectiveDelivery = !isSlashPrompt(prompt)
    && delivery !== undefined
    && agent.assignment === "working"
    && agent.background !== true
    && machineOs !== undefined
    && resolvePromptDelivery(agent.agentKind, delivery, machineOs, hasAttachments).kind === "ok"
    ? delivery
    : undefined;
  if (isSlashPrompt(prompt)) {
    if (prompt.includes("\n") || prompt.includes("\r")) {
      return "slash commands must contain one line";
    }
    if (attachments !== undefined) {
      return "Slash commands can't carry images.";
    }
    return sendTransport.sendPrompt(sendKeyForAgent(agent), inputEpoch(leaseState), prompt);
  }
  return sendTransport.sendPrompt(sendKeyForAgent(agent), inputEpoch(leaseState), prompt, attachments, effectiveDelivery);
}

export function promptSubmitForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "occurrenceId"> & Partial<Pick<AgentRow, "agentKind" | "assignment" | "background">>,
  feedState: FeedState,
  machineOs: MachineFeed["os"],
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
): PromptSubmit {
  return (prompt, attachments, delivery) =>
    namedSend(sendTransport.store, { nodeId: agent.machine, sessionId: agent.sessionId }, () =>
      sendPromptForAgent(agent, feedState, leaseState, sendTransport, prompt, attachments, delivery, machineOs));
}

/** Runs one send and names the record it began, so a refusal is matched to this message alone. */
export function namedSend(
  store: Pick<SendTransportContextValue["store"], "list">,
  key: Readonly<{ nodeId: string; sessionId: string }>,
  send: () => SendSubmissionResult,
): SendSubmissionResult {
  const earlier = new Set(store.list(key.nodeId, key.sessionId).map((record) => record.requestId));
  const result = send();
  if (result !== true) return result;
  const begun = store.list(key.nodeId, key.sessionId).find((record) => !earlier.has(record.requestId));
  return begun === undefined ? result : { requestId: begun.requestId };
}

export function sendPromptForStartingAgent(
  agent: Pick<AgentRow, "machine" | "id" | "occurrenceId" | "inputReady">,
  feedState: FeedState,
  leaseState: LeaseState,
  sendTransport: SendTransportContextValue,
  prompt: string,
  attachments?: readonly EncodedPromptAttachment[],
): SendSubmissionResult {
  // A starting agent is typed to over occurrence keys, which carry text only.
  if (attachments !== undefined) {
    return STARTING_ATTACHMENT_TEXT;
  }
  if (
    !canSendToAgent(feedState, leaseState, sendTransport.takeoverAvailable?.() === true)
    || agent.occurrenceId === undefined
    || agent.inputReady !== true
  ) {
    return false;
  }
  const occurrenceKey = occurrenceLeaseKey(agent.machine, agent.occurrenceId, agent.id);
  return sendTransport.sendKeys(occurrenceKey, inputEpoch(leaseState), `${prompt}\r`);
}

export function killTargetForAgent(
  agent: Pick<SessionAgentRow, "machine" | "sessionId" | "id" | "paneId" | "occurrenceId">,
): KillTarget | null {
  // Only the live feed names a launch, so a row without one has nothing a kill can close.
  if (agent.occurrenceId === undefined) {
    return null;
  }
  return {
    nodeId: agent.machine,
    sessionId: agent.sessionId,
    agentId: agent.id,
    occurrenceId: agent.occurrenceId,
    paneId: agent.paneId,
  };
}

export function killEvidenceForAgent(
  agent: Pick<AgentRow, "quietSeconds" | "feed" | "asOf" | "quietSecondsUnavailableReason" | "parentId">,
  killRecord: KillRecord | undefined,
): KillEvidence {
  const waitedMs = killRecord?.waitedMs;
  const previousAttempt = waitedMs === undefined || killRecord?.stalledEvidence === undefined
    ? undefined
    : `the last attempt did not take after ${String(Math.round(waitedMs / 1_000))}s: ${killRecord.stalledEvidence}`;
  return {
    ...(previousAttempt === undefined ? {} : { previousAttempt }),
    lastOutputAge: formatTerminalAge(
      agent.quietSeconds,
      agent.feed,
      agent.asOf,
      agent.quietSecondsUnavailableReason,
    ),
    parent: agent.parentId ?? "unparented",
    // The sidecar owns the deadline, so the wait shown is the one it reported.
    boundedWaitSeconds: killRecord?.waitedMs === undefined
      ? 0
      : Math.round(killRecord.waitedMs / 1_000),
  };
}

export function forgetStuckAgent(
  agent: Pick<AgentRow, "id" | "name" | "agentName" | "occurrenceId" | "paneId"> | undefined,
  nodeId: string,
  canForget: boolean,
  forgetTransport: Pick<ForgetTransportContextValue, "sendForget">,
): void {
  if (agent === undefined || agent.occurrenceId === undefined || !canForget) {
    return;
  }
  const agentName = realAgentName(agent);
  forgetTransport.sendForget({
    nodeId,
    agentId: agent.id,
    occurrenceId: agent.occurrenceId,
    paneId: agent.paneId,
    ...(agentName === undefined ? {} : { agentName }),
  });
}
