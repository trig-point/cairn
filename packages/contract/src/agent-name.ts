/** Herdr's agent name rule: a lowercase letter, then lowercase letters, digits, - or _, 32 at most. */
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

export function isValidAgentName(name: string): boolean {
  return AGENT_NAME_PATTERN.test(name);
}
