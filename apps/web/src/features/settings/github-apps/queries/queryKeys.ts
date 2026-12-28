export const githubAppKeys = {
  apps: () => ["settings", "github-apps"] as const,
  statuses: (appIds: readonly number[]) => ["settings", "github-app-statuses", appIds] as const,
  finish: (state: string) => ["settings", "github-app-return", state] as const,
};
