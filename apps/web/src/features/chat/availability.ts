import type { TranscriptReadMessage } from "@cairn/contract";

import type { AgentRow, MachineFeed } from "../../shared/fleet/model.js";
import type { FullOutputAvailability } from "./fullOutput.ts";

const TRANSCRIPT_READ_CAPABILITY = "transcript.read";
const TRANSCRIPT_ITEM_READ_CAPABILITY = "transcript.item.read";

type ChatAvailability =
  | {
    readonly kind: "available";
    readonly vendor: TranscriptReadMessage["vendor"];
    /** Null for a Codex pane that lists no thread yet, which reads as no conversation yet. */
    readonly sessionId: string | null;
  }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Whether the Chat side can open for this agent, and if not, why, naming the machine. */
export function chatAvailability(
  agent: Pick<AgentRow, "agentKind" | "machine" | "sessionId">,
  machineFeed: MachineFeed | undefined,
): ChatAvailability {
  const machine = agent.machine;
  if (machineFeed === undefined || machineFeed.feed !== "live") {
    return {
      kind: "unavailable",
      reason: `Chat unavailable: the feed from ${machine} is ${machineFeed?.feed ?? "not reporting"}.`,
    };
  }
  if (machineFeed.actionCapabilities?.includes(TRANSCRIPT_READ_CAPABILITY) !== true) {
    return {
      kind: "unavailable",
      reason: `Chat unavailable: the connector on ${machine} does not serve conversations yet. Use Terminal.`,
    };
  }
  if (agent.agentKind === undefined) {
    return {
      kind: "unavailable",
      reason: `Chat unavailable: ${machine} did not report which agent runs in this pane.`,
    };
  }
  if (agent.agentKind === "muse") {
    return {
      kind: "unavailable",
      reason: "Chat unavailable: muse conversations are not served yet. Use Terminal.",
    };
  }
  if (agent.sessionId === null && agent.agentKind !== "codex") {
    return {
      kind: "unavailable",
      reason: `Chat unavailable: herdr on ${machine} lists no session for this pane.`,
    };
  }
  return { kind: "available", vendor: agent.agentKind, sessionId: agent.sessionId };
}

/** Whether a clipped call's full output can be read from this machine, and if not, why, naming it. */
export function fullOutputAvailability(machine: string, machineFeed: MachineFeed | undefined): FullOutputAvailability {
  return machineFeed?.actionCapabilities?.includes(TRANSCRIPT_ITEM_READ_CAPABILITY) === true
    ? { kind: "available" }
    : { kind: "unavailable", reason: `the connector on ${machine} does not serve full output` };
}
