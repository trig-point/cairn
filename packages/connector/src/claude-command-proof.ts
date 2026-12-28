import { AGENT_COMMANDS, type AgentCommandName } from "@cairn/contract";
import type { AgentCommandProof, AgentCompactProof } from "@cairn/contract/fleet";
import { readCompactProof } from "./claude-compact-proof.ts";
import { ClaudeFileReaderError, readClaudeSessionBackwards } from "./transcript/claude/file-reader.ts";

/** Reads the raw transcript: the chat's reader drops a local command and its output. */
export type CommandProofReader = Readonly<{
  /** Byte after the last complete line: 0 before the session wrote any. */
  mark(sessionId: string): Promise<number>;
  /** undefined while nothing from `from` on settles it. */
  read(sessionId: string, command: AgentCommandName, from: number): Promise<AgentCommandProof | undefined>;
  compact(sessionId: string, from: number, pressId?: string): Promise<AgentCompactProof>;
}>;

const COMMAND = /^<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/u;
const OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/u;

/** Whether a user record's content is this command, and the output it holds. */
export function isCommandRecord(content: string, command: AgentCommandName): boolean {
  const { name, args } = AGENT_COMMANDS[command];
  const match = COMMAND.exec(content);
  return match?.[1] === name && match[2] === args;
}

export const commandOutput = (content: string): string | undefined => OUTPUT.exec(content)?.[1];

type Entry = Readonly<{ uuid?: unknown; parentUuid?: unknown; isSidechain?: unknown; type?: unknown; message?: { content?: unknown } }>;

type Page = Awaited<ReturnType<typeof readClaudeSessionBackwards>>;

/** undefined before the session wrote anything, which is when a fresh session has no file yet. */
async function readPage(claudeHome: string, sessionId: string, cursor?: Page["beforeCursor"]): Promise<Page | undefined> {
  try {
    return await readClaudeSessionBackwards({ claudeHome, sessionId, ...(cursor === undefined ? {} : { cursor }) });
  } catch (error: unknown) {
    if (error instanceof ClaudeFileReaderError && error.code === "not-found") return undefined;
    throw error;
  }
}

async function entriesAfter(claudeHome: string, sessionId: string, from: number): Promise<Entry[]> {
  const entries: Entry[] = [];
  let cursor: Page["beforeCursor"] | undefined;
  for (;;) {
    const page = await readPage(claudeHome, sessionId, cursor);
    if (page === undefined) return entries;
    for (const { raw, startOffset } of page.records) {
      if (startOffset < from) continue;
      try {
        entries.push(JSON.parse(raw) as Entry);
      } catch (error: unknown) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    if (page.reachedStart || page.records.some(({ startOffset }) => startOffset < from)) return entries;
    cursor = page.beforeCursor;
  }
}

export function createCommandProofReader(claudeHome: string): CommandProofReader {
  return {
    async mark(sessionId) {
      return (await readPage(claudeHome, sessionId))?.followCursor.offset ?? 0;
    },
    compact: (sessionId, from, pressId) => readCompactProof(claudeHome, sessionId, from, pressId),
    async read(sessionId, command, from) {
      const { success } = AGENT_COMMANDS[command];
      const entries = (await entriesAfter(claudeHome, sessionId, from)).filter((entry) => entry.isSidechain !== true);
      const content = (entry: Entry): string => typeof entry.message?.content === "string" ? entry.message.content : "";
      const sent = entries.filter((entry) => entry.type === "user" && isCommandRecord(content(entry), command));
      // A second one is the operator's own, and nothing tells which output is whose.
      if (sent.length > 1) return { state: "not-confirmed", reason: "the command appears twice" };
      const id = sent[0]?.uuid;
      if (typeof id !== "string") return undefined;
      const output = entries.filter((entry) => entry.parentUuid === id)
        .map((entry) => commandOutput(content(entry))).find((text) => text !== undefined);
      if (output === undefined) return undefined;
      if (output === success) return { state: "done", entryId: id };
      const reason = output.split("\n").find((line) => line.trim() !== "");
      return { state: "not-confirmed", entryId: id, ...(reason === undefined ? {} : { reason }) };
    },
  };
}
