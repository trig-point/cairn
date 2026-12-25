/** A spawn failure whose message is the whole line a person reads. */
export const GEMINI_REFUSED_FAILURE = "gemini_refused";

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
  "muse-signed-out",
  "gemini-signed-out",
  "claude-home-folder",
  "codex-version-mismatch",
]);
