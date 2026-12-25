import type { AgentRestartsResultMessage } from "@cairn/contract";

export type MachineRestarts = AgentRestartsResultMessage["machines"][number];
/** Reads one machine's not-back list, dropping the named entry first. */
export type AgentRestartsClient = (nodeId: string, dismiss?: string) => Promise<MachineRestarts>;
