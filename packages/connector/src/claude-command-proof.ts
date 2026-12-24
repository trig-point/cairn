import { AGENT_COMMANDS, type AgentCommandName } from "@cairn/contract";
import type { AgentCommandProof } from "@cairn/contract/fleet";
import { ClaudeFileReaderError, readClaudeSessionBackwards } from "./transcript/claude/file-reader.ts";

/** Reads the raw transcript: the chat's reader drops a local command and its output. */
export type CommandProofReader = Readonly<{
  /** Byte where the next record will start: 0 before the session wrote any. */
  mark(sessionId: string): Promise<number>;
  /** undefined while nothing from `from` on settles it. */
  read(sessionId: string, command: AgentCommandName, from: number): Promise<AgentCommandProof | undefined>;
}>;

const COMMAND = /^<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/u;
const OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/u;

type Entry = Readonly<{ uuid?: unknown; parentUuid?: unknown; isSidechain?: unknown; type?: unknown; message?: { content?: unknown } }>;

async function entriesAfter(claudeHome: string, sessionId: string, from: number): Promise<Entry[]> {
  const entries: Entry[] = [];
  let cursor: Parameters<typeof readClaudeSessionBackwards>[0]["cursor"];
  for (;;) {
    const page = await readClaudeSessionBackwards({ claudeHome, sessionId, ...(cursor === undefined ? {} : { cursor }) });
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
      try {
        const page = await readClaudeSessionBackwards({ claudeHome, sessionId });
        return Math.max(0, ...page.records.map(({ raw, startOffset }) => startOffset + Buffer.byteLength(raw) + 1));
      } catch (error: unknown) {
        if (error instanceof ClaudeFileReaderError && error.code === "not-found") return 0;
        throw error;
      }
    },
    async read(sessionId, command, from) {
      const { name, args, success } = AGENT_COMMANDS[command];
      const entries = (await entriesAfter(claudeHome, sessionId, from)).filter((entry) => entry.isSidechain !== true);
      const content = (entry: Entry): string => typeof entry.message?.content === "string" ? entry.message.content : "";
      const sent = entries.filter((entry) => {
        const match = entry.type === "user" ? COMMAND.exec(content(entry)) : null;
        return match?.[1] === name && match[2] === args;
      });
      // A second one is the operator's own, and nothing tells which output is whose.
      if (sent.length > 1) return { state: "not-confirmed", reason: "the command appears twice" };
      const id = sent[0]?.uuid;
      if (typeof id !== "string") return undefined;
      const output = entries.filter((entry) => entry.parentUuid === id)
        .map((entry) => OUTPUT.exec(content(entry))?.[1]).find((text) => text !== undefined);
      if (output === undefined) return undefined;
      return output === success ? { state: "done", entryId: id }
        : { state: "not-confirmed", entryId: id, reason: output.split("\n", 1)[0]! };
    },
  };
}
