import type { AgentRow } from "./model.ts";

export const CLAUDE_MODE_LABELS = {
  bypass: "Bypass",
  default: null,
  plan: "Plan",
  "accept-edits": "Accept edits",
  auto: "Auto",
  "dont-ask": "Don't ask",
} as const;

export function livePermissionLabel(row: Pick<AgentRow, "agentKind" | "livePermissionMode">): string | null {
  if (row.livePermissionMode === undefined) return null;
  if (row.agentKind === "claude") return CLAUDE_MODE_LABELS[row.livePermissionMode];
  return row.agentKind === "codex" && row.livePermissionMode === "bypass" ? "Bypass" : null;
}
