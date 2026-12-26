import { z } from "zod";
import { AGENT_EFFORT_LEVELS } from "./agent-effort.ts";
import { SUPPORTED_AGENT_KINDS } from "./agent-kinds.ts";

export const RECENT_LANES_PATH = "/api/lanes/recent";
export const RECENT_LANES_LIMIT = 10;
export const RECENT_FOLDERS_LIMIT = 5;

const recentClosedLaneSchema = z.strictObject({
  name: z.string().min(1), machine: z.string().min(1), kind: z.enum(SUPPORTED_AGENT_KINDS),
  endedAt: z.string().min(1).nullable(), workingDirectory: z.string().min(1).nullable(),
  sessionId: z.string().min(1).nullable(), model: z.string().min(1).nullable(),
  effort: z.enum(AGENT_EFFORT_LEVELS).nullable(),
});

export const recentClosedLanesResponseSchema = z.strictObject({
  lanes: z.array(recentClosedLaneSchema).max(RECENT_LANES_LIMIT),
  folders: z.record(z.string(), z.array(z.string().min(1)).max(RECENT_FOLDERS_LIMIT)).optional(),
});

export type RecentClosedLane = z.infer<typeof recentClosedLaneSchema>;

export type RecentLaneHistory = z.infer<typeof recentClosedLanesResponseSchema>;
type RecentLaneRequest = Readonly<{ accessToken: string | undefined; signal?: AbortSignal }>;

export function recentFolderKey(path: string): string {
  return /^(?:[A-Za-z]:[/\\]|\\\\|[/][/])/u.test(path)
    ? path.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase()
    : path;
}

export async function requestRecentLaneHistory({ accessToken, signal }: RecentLaneRequest): Promise<RecentLaneHistory> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  const response = await fetch(RECENT_LANES_PATH, { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
  if (!response.ok) throw new Error(`Recent lanes request failed (${response.status})`);
  return recentClosedLanesResponseSchema.parse(await response.json());
}
