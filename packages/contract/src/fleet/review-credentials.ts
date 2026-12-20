import { z } from "zod";
import { isHarnessVersion } from "./harness.ts";

export const REVIEW_CREDENTIAL_TTL_MS = 90_000;
export const REVIEW_CREDENTIAL_SEATS = ["codex-gpt-6.2-sol", "sonnet", "conventions", "musewonder-1.0"] as const;
const seat = z.enum(REVIEW_CREDENTIAL_SEATS);

const observation = z.strictObject({
  seat,
  platform: z.enum(["supported", "process-containment-unavailable", "isolation-unqualified"]),
  policy: z.enum(["allowed", "unavailable", "unknown"]),
  version: z.enum(["qualified", "unsupported", "unknown"]),
  cliVersion: z.string().refine(isHarnessVersion).optional(),
  login: z.enum(["signed-in", "unqualified", "unknown"]),
  ageMs: z.number().int().min(0).max(REVIEW_CREDENTIAL_TTL_MS),
});

const observations = z.array(observation).max(4).refine(rows => new Set(rows.map(row => row.seat)).size === rows.length);
export type ReviewCredentials = z.infer<typeof observations>;

export function parseReviewCredentials(value: unknown): ReviewCredentials | undefined {
  const result = observations.safeParse(value);
  return result.success ? result.data : undefined;
}
