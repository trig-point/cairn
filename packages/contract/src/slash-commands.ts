import type { AgentFeedStatusMessage, AgentStateMessage } from "./generated/types.ts";

export const MAX_SLASH_COMMANDS = 500;
export const SLASH_COMMAND_NAME_PATTERN = "^/[A-Za-z0-9_.:-]{1,128}$";
export const SLASH_COMMAND_DESCRIPTION_PATTERN = "^[^\\r\\n]{0,240}$";
export type SlashCommand = NonNullable<AgentStateMessage["slashCommands"]>[number];
export type MachineSlashCommands = NonNullable<AgentFeedStatusMessage["slashCommands"]>;
