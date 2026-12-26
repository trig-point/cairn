import type { AgentRestartsResultMessage } from "@cairn/contract";

export type MachineRestarts = AgentRestartsResultMessage["machines"][number];
export type SwitchAct = Readonly<{ switchId: string; switchStep: "start" | "cancel" }>;
/** Reads one machine's not-back list, after dropping the named entry or acting on the named switch. */
export type AgentRestartsClient = (nodeId: string, dismiss?: string, act?: SwitchAct) => Promise<MachineRestarts>;
