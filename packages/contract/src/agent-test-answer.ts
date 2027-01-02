import { SETUP_CHECK_CORPUS_TOOL } from "./corpus-mcp-tools.ts";

const ENGINE_LINE = /^engine: \S/mu;
const DOCS_LINE = /^docs: \d+$/mu;
const CLAUDE_TOOL_LOADER = "ToolSearch";
const AGY_MCP_TOOL = "call_mcp_tool";

export function hasCorpusStatusLines(text: string): boolean {
  return ENGINE_LINE.test(text) && DOCS_LINE.test(text);
}

/** Claude names the tool `mcp__server__tool`; Codex, Gemini and Muse use dot or underscore forms. */
export function isCorpusCheckToolName(toolName: string): boolean {
  return new RegExp(`(?:^|__)cairn-corpus(?:__|[._])${SETUP_CHECK_CORPUS_TOOL}$`, "u").test(toolName);
}

export type AgentTestMessage = {
  role: string;
  content: unknown;
  tool_calls?: { id: string; namespace?: string; function?: { name: string; arguments?: string } }[];
  tool_call_id?: string;
};
export type AgentTestTool = { namespace?: string; function?: { name?: string } };
export type AgentTestAnswer =
  | { content: string }
  | { toolCalls: { name: string; arguments: string; namespace?: string }[] };
export type AgentTestToolCheck = { tool: string; server: string; marker: string };
export type AgentTestCheckState = { called?: string | undefined; result?: string | undefined };

function isTargetToolName(name: string | undefined, tool: string, server: string): boolean {
  if (name === undefined) return false;
  const underscored = server.replaceAll("-", "_");
  return name === `mcp__${server}__${tool}`
    || name === `mcp__${underscored}.${tool}`
    || name === `mcp__${underscored}__${tool}`
    || name === `${server}.${tool}`
    || name === `${server}__${tool}`;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : undefined;
  } catch (error) {
    console.error(`agent-test-answer bad json: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function isTargetAgyCall(rawArgs: string | undefined, tool: string, server: string): boolean {
  if (rawArgs === undefined) return false;
  const rec = parseJsonObject(rawArgs);
  return rec?.ServerName === server && rec?.ToolName === tool;
}

/** Flattens a string or content-part list from Claude, Codex, Gemini or Muse tool results. */
export function readToolContent(content: unknown): string {
  if (typeof content === "string") {
    // aimock's Gemini adapter JSON-stringifies `{ output: "..." }` functionResponse objects.
    const parsed = content.startsWith("{") ? parseJsonObject(content) : undefined;
    return typeof parsed?.output === "string" ? parsed.output : content;
  }
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join("\n");
  }
  if (content !== null && typeof content === "object") {
    const output = (content as { output?: unknown }).output;
    return typeof output === "string" ? output : JSON.stringify(content);
  }
  if (typeof content === "number" || typeof content === "boolean") return String(content);
  return "";
}

/** Picks the next reply for a tool check; emits `marker` only after status lines come back. */
export function checkToolAnswer(
  check: AgentTestToolCheck,
  state: AgentTestCheckState,
  tools: readonly AgentTestTool[],
): AgentTestAnswer {
  const { tool, server, marker } = check;
  const claudeName = `mcp__${server}__${tool}`;
  const codexGroup = `mcp__${server.replaceAll("-", "_")}`;
  const museDotted = `${codexGroup}.${tool}`;
  if (state.result !== undefined && state.called !== CLAUDE_TOOL_LOADER) {
    return { content: hasCorpusStatusLines(state.result) ? marker : "The tool did not answer." };
  }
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
  const dotted = tools.find(({ function: offer }) => offer?.name === museDotted);
  if (dotted?.function?.name !== undefined) return { toolCalls: [{ name: dotted.function.name, arguments: "{}" }] };
  if (tools.some(({ function: offer }) => offer?.name === AGY_MCP_TOOL)) {
    return {
      toolCalls: [{
        name: AGY_MCP_TOOL,
        arguments: JSON.stringify({ ServerName: server, ToolName: tool, Arguments: {} }),
      }],
    };
  }
  if (state.called === CLAUDE_TOOL_LOADER || !tools.some(({ function: offer }) => offer?.name === CLAUDE_TOOL_LOADER)) {
    return { content: "The tool is not offered." };
  }
  return { toolCalls: [{ name: CLAUDE_TOOL_LOADER, arguments: JSON.stringify({ query: `select:${claudeName}`, max_results: 1 }) }] };
}

/** Picks the next reply for a standalone fake-model run whose pass word is never in the prompt. */
export function fakeModelTestAnswer(
  messages: readonly AgentTestMessage[],
  tools: readonly AgentTestTool[],
  server: string,
  tool: string,
  passWord: string,
  kind: "claude" | "codex" | "gemini" | "muse",
): AgentTestAnswer {
  if (tools.length === 0) return { content: "READY" };
  let callId: string | undefined;
  let callName: string | undefined;
  let callTarget = false;
  let toolResult: string | undefined;
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.[0] !== undefined) {
      const first = message.tool_calls[0];
      callId = first.id;
      const rawName = first.function?.name;
      callName = first.namespace !== undefined && rawName !== undefined && !rawName.includes(".")
        ? `${first.namespace}.${rawName}` : rawName;
      callTarget = isTargetToolName(callName, tool, server)
        || (callName === AGY_MCP_TOOL && isTargetAgyCall(first.function?.arguments, tool, server));
      toolResult = undefined;
    } else if (message.role === "tool" && callId !== undefined && message.tool_call_id === callId && callTarget) {
      toolResult = readToolContent(message.content);
    }
  }
  // An unapproved or missing target tool leaves no result; stop instead of looping forever.
  if (toolResult === undefined && callTarget) return { content: "The tool did not answer." };
  if (kind === "muse" && toolResult === undefined) {
    const codexGroup = `mcp__${server.replaceAll("-", "_")}`;
    const hasDotted = tools.some(({ namespace, function: offer }) =>
      offer?.name === `${codexGroup}.${tool}` || (offer?.name === tool && namespace === codexGroup));
    if (hasDotted) return { toolCalls: [{ name: `${codexGroup}.${tool}`, arguments: "{}" }] };
  }
  return checkToolAnswer({ server, tool, marker: passWord }, { called: callName, result: toolResult }, tools);
}
