import type { AgentRow } from "./model.ts";

export const CLAUDE_MODE_LABELS = {
  bypass: "Bypass",
  default: null,
  plan: "Plan",
  "accept-edits": "Accept edits",
  auto: "Auto",
  "dont-ask": "Don't ask",
} as const;

// Between a switch or restart and the next turn there is no live mode, only the launch mode.
export function permissionLabel(row: Pick<AgentRow, "agentKind" | "livePermissionMode" | "permissionMode">): string | null {
  const mode = row.livePermissionMode ?? row.permissionMode;
  if (mode === undefined) return null;
  if (row.agentKind === "claude") return CLAUDE_MODE_LABELS[mode];
  return mode === "bypass" ? "Bypass" : null;
}
