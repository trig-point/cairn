import { z } from "zod";

export const LINEAR_TEAM_KEYS_PATH = "/api/linear/team-keys";
/** Where a workspace's tickets and projects open in the browser; the workspace name follows it. */
export const LINEAR_WEB_ORIGIN = "https://linear.app";

const linearTeamKeySchema = z.strictObject({
  key: z.string().min(1),
  /** The workspace segment of its Linear addresses. */
  workspace: z.string().min(1),
  /** More than one connected workspace has a team with this key. */
  shared: z.boolean(),
});

export const linearTeamKeysResponseSchema = z.strictObject({
  teams: z.array(linearTeamKeySchema),
  /**
   * Null when every connection has been read. Otherwise a key may belong to a workspace the list does not show:
   * `loading` while the Settings vault has not answered, `unread` while a connection has never been read, and
   * `unavailable` when the host cannot read any.
   */
  incomplete: z.enum(["loading", "unread", "unavailable"]).nullable(),
});

export type LinearTeamKey = z.infer<typeof linearTeamKeySchema>;
export type LinearTeamKeysResponse = z.infer<typeof linearTeamKeysResponseSchema>;

export async function requestLinearTeamKeys({ accessToken, signal }: Readonly<{
  accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<LinearTeamKeysResponse> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  const response = await fetch(LINEAR_TEAM_KEYS_PATH, { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
  if (!response.ok) throw new Error(`Linear team keys request failed (${response.status})`);
  return linearTeamKeysResponseSchema.parse(await response.json());
}
