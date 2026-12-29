import { AGENT_COMMANDS, type AgentCommandName } from "@cairn/contract";

const COMMAND = /^<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/u;
const OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/u;

/** Whether a user record's content is this command, and the output it holds. */
export function isCommandRecord(content: string, command: AgentCommandName): boolean {
  const { name, args } = AGENT_COMMANDS[command];
  const match = COMMAND.exec(content);
  return match?.[1] === name && match[2] === args;
}

export const commandOutput = (content: string): string | undefined => OUTPUT.exec(content)?.[1];
