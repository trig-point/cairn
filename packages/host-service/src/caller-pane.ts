type CallerPane = Readonly<{ paneId: string }> | Readonly<{ refusal: "no-pane-id" | "background-session" }>;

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
