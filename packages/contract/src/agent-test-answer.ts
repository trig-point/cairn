import { SETUP_CHECK_CORPUS_TOOL } from "./corpus-mcp-tools.ts";

const ENGINE_LINE = /^engine: \S/mu;
const DOCS_LINE = /^docs: \d+$/mu;
const CLAUDE_TOOL_LOADER = "ToolSearch";
// Same stripping rule as packages/journeys/support/stand-in-model.mts.
const CLAUDE_NOTES = /<system-reminder>.*?<\/system-reminder>|\[Request interrupted by user(?: for tool use)?\]|^Tool loaded\.$/gmsu;

export function hasCorpusStatusLines(text: string): boolean {
  return ENGINE_LINE.test(text) && DOCS_LINE.test(text);
}

/** Accepted tool names for one MCP server and tool across Claude and Codex forms. */
function targetToolNames(server: string, tool: string): readonly string[] {
  const underscored = server.replaceAll("-", "_");
  return [
    `mcp__${server}__${tool}`,
    `mcp__${underscored}.${tool}`,
    `mcp__${underscored}__${tool}`,
    `${server}.${tool}`,
    `${server}__${tool}`,
  ];
}

export function isCorpusCheckToolName(toolName: string): boolean {
  return targetToolNames("cairn-corpus", SETUP_CHECK_CORPUS_TOOL).includes(toolName);
}

type AgentTestMessage = {
  role: string;
  content: unknown;
  tool_calls?: { id: string; namespace?: string; function?: { name: string; arguments?: string } }[];
  tool_call_id?: string;
};
type AgentTestTool = { namespace?: string; function?: { name?: string } };
type AgentTestAnswer =
  | { content: string }
  | { toolCalls: { name: string; arguments: string; namespace?: string }[] };

function isTargetToolName(name: string | undefined, tool: string, server: string): boolean {
  return name !== undefined && targetToolNames(server, tool).includes(name);
}

function userText(content: unknown): string {
  const parts = typeof content === "string" ? [content]
    : Array.isArray(content) ? content.flatMap((part: { text?: unknown }) => typeof part?.text === "string" ? [part.text] : []) : [];
  return parts.map(text => text.replaceAll(CLAUDE_NOTES, "").trim()).filter(Boolean).join("\n");
}

function readToolContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join("\n");
  }
  if (content !== null && typeof content === "object") return JSON.stringify(content);
  if (typeof content === "number" || typeof content === "boolean") return String(content);
  return "";
}

function pickToolReply(
  tools: readonly AgentTestTool[],
  server: string,
  tool: string,
  callName: string | undefined,
): AgentTestAnswer {
  const claudeName = `mcp__${server}__${tool}`;
  const codexGroup = `mcp__${server.replaceAll("-", "_")}`;
  const direct = tools.find(({ namespace, function: offer }) =>
    offer?.name === claudeName || (offer?.name === tool && namespace === codexGroup));
  if (direct?.function?.name !== undefined) {
    return {
      toolCalls: [{
        name: direct.function.name,
        arguments: "{}",
        ...(direct.namespace === undefined ? {} : { namespace: direct.namespace }),
      }],
    };
  }
  if (callName === CLAUDE_TOOL_LOADER || !tools.some(({ function: offer }) => offer?.name === CLAUDE_TOOL_LOADER)) {
    return { content: "The tool is not offered." };
  }
  return { toolCalls: [{ name: CLAUDE_TOOL_LOADER, arguments: JSON.stringify({ query: `select:${claudeName}`, max_results: 1 }) }] };
}

/** Picks the next reply for a standalone fake-model run; a result counts only for the newest question's call. */
export function fakeModelTestAnswer(
  messages: readonly AgentTestMessage[],
  tools: readonly AgentTestTool[],
  server: string,
  tool: string,
  passWord: string,
): AgentTestAnswer {
  if (tools.length === 0) return { content: "READY" };
  let callId: string | undefined;
  let callName: string | undefined;
  let callTarget = false;
  let toolResult: string | undefined;
  for (const message of messages) {
    if (message.role === "user" && userText(message.content).length > 0) {
      callId = undefined;
      callName = undefined;
      callTarget = false;
      toolResult = undefined;
    } else if (message.role === "assistant" && message.tool_calls?.[0] !== undefined) {
      const first = message.tool_calls[0];
      callId = first.id;
      const rawName = first.function?.name;
      callName = first.namespace !== undefined && rawName !== undefined && !rawName.includes(".")
        ? `${first.namespace}.${rawName}` : rawName;
      callTarget = isTargetToolName(callName, tool, server);
      toolResult = undefined;
    } else if (message.role === "tool" && callId !== undefined && message.tool_call_id === callId && callTarget) {
      toolResult = readToolContent(message.content);
    }
  }
  // An unapproved or missing target tool leaves no result; stop instead of looping forever.
  if (toolResult === undefined && callTarget) return { content: "The tool did not answer." };
  if (toolResult !== undefined && callName !== CLAUDE_TOOL_LOADER) {
    return { content: hasCorpusStatusLines(toolResult) ? passWord : "The tool did not answer." };
  }
  return pickToolReply(tools, server, tool, callName);
}
