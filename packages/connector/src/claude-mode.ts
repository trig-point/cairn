import type { RawAgentSnapshot } from "@cairn/contract/fleet";

/** Claude's own names for its permission modes, as its records and `--permission-mode` spell them. */
export const CLAUDE_PERMISSION_MODES = {
  bypassPermissions: "bypass",
  default: "default",
  plan: "plan",
  acceptEdits: "accept-edits",
  auto: "auto",
  dontAsk: "dont-ask",
} as const satisfies Readonly<Record<string, NonNullable<RawAgentSnapshot["live_permission_mode"]>>>;

export type KeptClaudeMode = Exclude<NonNullable<RawAgentSnapshot["live_permission_mode"]>, "bypass">;

export function isKeptClaudeMode(value: unknown): value is KeptClaudeMode {
  return value !== "bypass" && Object.values<unknown>(CLAUDE_PERMISSION_MODES).includes(value);
}

export function claudeModeArgument(mode: KeptClaudeMode): string {
  return Object.entries(CLAUDE_PERMISSION_MODES).find(([, kept]) => kept === mode)![0];
}
