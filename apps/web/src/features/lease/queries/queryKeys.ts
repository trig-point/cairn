import type { LeaseKey } from "../state.js";

export const leaseQueryKeys = {
  all: ["leases"] as const,
  session: ({ nodeId, sessionId }: LeaseKey) => ["leases", "session", nodeId, sessionId] as const,
};
