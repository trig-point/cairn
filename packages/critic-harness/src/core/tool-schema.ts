export interface ToolSchema {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

export const CAIRN_TOOL_NAMES = new Set(["cairn_search", "cairn_get"]);

export const isEvalContamination = (
  evalMode: boolean,
  toolName: string,
): boolean => evalMode && toolName.startsWith("cairn_");
