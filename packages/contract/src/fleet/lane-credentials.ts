import { z } from "zod";
import { isHarnessVersion } from "./harness.ts";

export const LANE_LOGIN_TTL_MS = 90_000;

const localSignIn = z.strictObject({
  state: z.enum(["signed-in", "signed-out", "unknown"]),
  source: z.enum(["launch-preflight", "local-status"]),
  ageMs: z.number().int().min(0).max(LANE_LOGIN_TTL_MS),
});

const laneCredential = z.strictObject({
  setup: z.enum(["present", "missing", "unknown"]),
  qualification: z.enum(["allowed", "unavailable", "unknown"]),
  authMode: z.enum(["own-login", "gateway", "configured-route", "pane-key", "unknown"]),
  cliVersion: z.string().refine(isHarnessVersion).optional(),
  login: localSignIn.optional(),
});

const laneCredentials = z.strictObject({
  gatewayBinding: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  claude: laneCredential.optional(),
  codex: laneCredential.optional(),
});

export type LaneCredential = z.infer<typeof laneCredential>;
export type LaneCredentials = z.infer<typeof laneCredentials>;

export function parseLaneCredentials(value: unknown): LaneCredentials | undefined {
  const result = laneCredentials.safeParse(value);
  return result.success ? result.data : undefined;
}
