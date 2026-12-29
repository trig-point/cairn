import type { ManagedStartSettlement } from "@cairn/contract/fleet";

/** A spawn failure whose message is the whole line a person reads. */
export const GEMINI_REFUSED_FAILURE = "gemini_refused";
/** The host's own refusal of a Gemini route its machine reports as unusable, before any pane. */
export const GEMINI_ROUTE_UNUSABLE_FAILURE = "gemini_route_unusable";
/** A Gemini start whose delivery or outcome could not be proved empty. */
export const GEMINI_UNCONFIRMED_FAILURE = "gemini_unconfirmed";
/** A Gemini start where agy reported running another model than requested. */
export const GEMINI_MODEL_MISMATCH_FAILURE = "gemini-model-mismatch";
/** A gateway refusal before any start write whose pane was closed. */
export const GATEWAY_UNREACHABLE_FAILURE = "gateway_unreachable";

/** Whether a settlement proves the launched agent is gone and its pane or reservation slot may be released. */
export function settlementProvesAgentGone(
  settlement: ManagedStartSettlement | undefined,
  attemptId: string,
): boolean {
  return settlement !== undefined && settlement.attemptId === attemptId && (
    settlement.kind === "no-write"
    || (settlement.kind === "ready" && settlement.process === "exited")
    || (settlement.kind === "model-mismatch" && settlement.agentEnded)
  );
}

export const AGENT_CLI_START_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "codex-path-not-set",
  "codex-app-server-start-timeout",
  "mcp-list-unavailable",
  "muse-cli-missing",
  "gemini-cli-missing",
  "claude-cli-missing",
  "codex-cli-missing",
  "agent-cli-resolved-to-script",
  "agent-presence-unavailable",
  "claude-never-opened",
  "gemini-never-opened",
  "claude-signed-out",
  "codex-signed-out",
  "gemini-signed-out",
  "claude-home-folder",
  "codex-version-mismatch",
]);
