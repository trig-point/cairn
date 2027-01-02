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
  tool_calls?: { id: string; function?: { name: string } }[];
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
    || name === `${server}__${tool}`
    || name === tool;
}

/** Flattens a string or content-part list from Claude, Codex, Gemini or Muse tool results. */
export function readToolContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => typeof part?.text === "string" ? part.text : "").join("\n");
  }
  if (content !== null && typeof content === "object") {
    const output = (content as { output?: unknown }).output;
    return typeof output === "string" ? output : JSON.stringify(content);
  }
  return String(content ?? "");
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
  let toolResult: string | undefined;
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.[0] !== undefined) {
      callId = message.tool_calls[0].id;
      callName = message.tool_calls[0].function?.name;
      toolResult = undefined;
    } else if (message.role === "tool" && callId !== undefined && message.tool_call_id === callId) {
      // Only a result from the target tool or agy's MCP wrapper counts; other tools cannot pass.
      if (callName !== CLAUDE_TOOL_LOADER && (isTargetToolName(callName, tool, server) || callName === AGY_MCP_TOOL)) {
        toolResult = readToolContent(message.content);
      }
    }
  }
  const isTarget = (name: string | undefined) => name !== undefined && name !== CLAUDE_TOOL_LOADER && (isTargetToolName(name, tool, server) || name === AGY_MCP_TOOL);
  const state: AgentTestCheckState = { called: callName, result: toolResult };
  // An unapproved or missing tool leaves the latest call without a result; stop instead of looping forever.
  if (state.result === undefined && isTarget(callName)) return { content: "The tool did not answer." };
  if (kind === "muse" && state.result === undefined) {
    const codexGroup = `mcp__${server.replaceAll("-", "_")}`;
    const hasDotted = tools.some(({ namespace, function: offer }) =>
      offer?.name === `${codexGroup}.${tool}` || (offer?.name === tool && namespace === codexGroup));
    if (hasDotted) return { toolCalls: [{ name: `${codexGroup}.${tool}`, arguments: "{}" }] };
  }
  return checkToolAnswer({ server, tool, marker: passWord }, state, tools);
}
