/** Why no pane can be trusted, in the words that every caller of `callerPane` shows. */
export const CALLER_PANE_REFUSALS = Object.freeze({
  "no-pane-id": "This session has no Herdr pane ID; start or resume it through Cairn.",
  "background-session": "This session has a Claude background session's environment, so its pane is not certain; start or resume it through Cairn.",
});

type CallerPane = Readonly<{ paneId: string }> | Readonly<{ refusal: keyof typeof CALLER_PANE_REFUSALS }>;

/**
 * The pane of the session that this environment belongs to, or why no pane can be trusted.
 * Claude's background sessions, and every program started from their shells, have CLAUDE_JOB_DIR set.
 * Their pane can be the one that started Claude's background process, which can be another agent's.
 */
export function callerPane(environment: NodeJS.ProcessEnv): CallerPane {
  if (environment.CLAUDE_JOB_DIR?.trim()) return { refusal: "background-session" };
  const paneId = environment.HERDR_PANE_ID?.trim();
  return paneId ? { paneId } : { refusal: "no-pane-id" };
}
