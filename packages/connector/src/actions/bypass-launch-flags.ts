import { SUPPORTED_AGENT_KINDS, type AgentPermissionMode, type SupportedAgentKind } from "@cairn/contract";

/**
 * How each CLI is started with every permission prompt off: bypass permissions, or Codex's yolo mode.
 * Claude takes the skip flag because a resume can stay in auto mode under `--permission-mode` (CAI-2536).
 */
const BYPASS_FLAGS: Readonly<Partial<Record<SupportedAgentKind, readonly string[]>>> = {
  claude: ["--dangerously-skip-permissions"],
  codex: ["--dangerously-bypass-approvals-and-sandbox"],
  // Approval off alone leaves the shell sandbox on, which blocks a lane's git push and package
  // installs (writes outside the workspace); yolo is the one flag that lifts both (CAI-2674).
  muse: ["--yolo"],
  gemini: ["--dangerously-skip-permissions"],
};

/** Codex's "Default" choice for an explicit switch back to asking; never used for role or speed restarts. */
const CODEX_DEFAULT_SWITCH_FLAGS: readonly string[] = ["--ask-for-approval", "on-request", "--sandbox", "workspace-write"];

/** Undefined for a harness this connector cannot start in bypass. */
export function bypassLaunchFlags(kind: string): readonly string[] | undefined {
  const agentKind = SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
  return agentKind === undefined ? undefined : BYPASS_FLAGS[agentKind];
}

/** Permission flags for a Codex switch check, automatic start, or row Start. */
export function codexSwitchPermissionFlags(permissionMode: AgentPermissionMode, sayDefaultMode: boolean): readonly string[] {
  if (permissionMode === "bypass") return bypassLaunchFlags("codex") ?? [];
  return sayDefaultMode ? CODEX_DEFAULT_SWITCH_FLAGS : [];
}
