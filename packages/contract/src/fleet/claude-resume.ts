export const CLAUDE_RESUME_PROFILE_STATUSES = ["pinned", "unpinned", "unavailable"] as const;
export type ClaudeResumeProfileStatus = (typeof CLAUDE_RESUME_PROFILE_STATUSES)[number];
