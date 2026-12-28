/**
 * How a switch of an agent's permission mode ended (CAI-2354). Each failure names the step that
 * stopped it: a refusal or a wrap-up timeout stopped nothing, a stop timeout started nothing, and
 * the two start outcomes mean the agent was stopped and its relaunch failed or was not seen.
 */
export const AGENT_RESTART_OUTCOMES = [
  "restarted",
  "switching",
  "unsent-text",
  "same-mode",
  "no-conversation",
  "conversation-unreadable",
  "conversation-saved-twice",
  "bypass-not-allowed",
  "unsupported",
  "no-name",
  "not-read-yet",
  "profile-pinned",
  "home-folder",
  "exit-not-entered",
  "in-progress",
  "wrap-up-timeout",
  "stop-timeout",
  "start-failed",
  "start-unconfirmed",
] as const;

export type AgentRestartOutcome = (typeof AGENT_RESTART_OUTCOMES)[number];

/** The one entry a dropped-flag list carries for every token that is not one of the CLI's own flags. */
export const OTHER_ARGUMENTS_ENTRY = "other arguments";

/**
 * One entry of a dropped-flag list: a flag's name, never its value, or OTHER_ARGUMENTS_ENTRY. Both
 * wires check it, so a value copied by mistake is refused rather than shown (a value can be a key).
 */
export const DROPPED_FLAG_PATTERN = "^(?:-[A-Za-z]|--[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*|other arguments)$";
export const DROPPED_FLAG_MAX_LENGTH = 64;
export const DROPPED_FLAGS_MAX = 16;

/** How long a caller waits for the not-back list. Longer than the host waits for a machine by default, so a silent one is still named. */
export const AGENT_RESTARTS_REQUEST_MILLISECONDS = 30_000;

/** How long a caller waits for the list of lane copies; each machine reads its copies' files for it. */
export const LANE_COPIES_REQUEST_MILLISECONDS = 30_000;

/** A not-back entry with one of these reasons is still being worked on, so a later read can differ. */
export const RESTARTING_REASON = "restarting";
export const WAITING_REASON = "waiting";
/** The row of an open switch whose agent is not missing. */
export const SWITCH_OPEN_REASON = "switch open";
export const GATEWAY_UNREACHABLE_REASON = "gateway unreachable";
/** A Gemini start that is tried again says why it waits. */
export const GEMINI_WAITING_REASONS = [GATEWAY_UNREACHABLE_REASON, "gateway port not ready", "mode change pending",
  "Herdr config unchecked", "agy reader unavailable", "lock unreadable",
  "agy processes unreadable", "another Gemini agent runs here"] as const;
export type GeminiWaitingReason = (typeof GEMINI_WAITING_REASONS)[number];
export const RESTART_UNFINISHED_REASONS: readonly string[] = [RESTARTING_REASON, WAITING_REASON, ...GEMINI_WAITING_REASONS];
