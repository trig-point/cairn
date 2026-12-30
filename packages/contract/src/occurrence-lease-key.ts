export interface LeaseKey {
  readonly nodeId: string;
  readonly sessionId: string;
}

export const OCCURRENCE_LEASE_KEY_PREFIX = "occurrence/";

export function occurrenceLeaseKey(nodeId: string, occurrenceId: string): LeaseKey {
  return { nodeId, sessionId: `${OCCURRENCE_LEASE_KEY_PREFIX}${occurrenceId}` };
}

export function occurrenceIdFromLeaseKey(key: LeaseKey): string | undefined {
  return key.sessionId.startsWith(OCCURRENCE_LEASE_KEY_PREFIX)
    ? key.sessionId.slice(OCCURRENCE_LEASE_KEY_PREFIX.length)
    : undefined;
}
