import type { AgentSpawnReleaseMessage, AgentSpawnReleaseResultMessage, AgentSpawnStuckListedMessage, AgentSpawnStuckListMessage } from "@cairn/contract";

type Command = Omit<AgentSpawnStuckListMessage, "requestId"> | Omit<AgentSpawnReleaseMessage, "requestId" | "checkPane">;
export type StuckStartsReply = AgentSpawnStuckListedMessage | AgentSpawnReleaseResultMessage;
export type StuckStartsClient = (command: Command) => Promise<StuckStartsReply>;
