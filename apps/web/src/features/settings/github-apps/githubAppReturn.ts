import { GITHUB_WEB_ORIGIN } from "@cairn/contract";

/** GitHub's way back to Settings, kept in memory only. */
export type GitHubAppReturn = Readonly<{ state: string; code: string }>;
/** What a reloaded page still needs for a link; never the code. */
export type StartedGitHubApp = Readonly<{ owner: string; settings: string }>;

const STARTED_KEY = "cairn.github-app.started";
let returned: GitHubAppReturn | undefined;

export const githubAppReturn = (): GitHubAppReturn | undefined => returned;

if (typeof window !== "undefined" && window.location.pathname === "/settings") {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  if (code !== null) {
    returned = { code, state: url.searchParams.get("state") ?? "" };
    url.searchParams.delete("code");
    url.searchParams.delete("state");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
}

export function rememberStartedApp(owner: string, action: string): void {
  const started: StartedGitHubApp = { owner: owner.trim().toLowerCase(), settings: action.split("?", 1)[0]!.replace(/\/new$/u, "") };
  try {
    window.sessionStorage.setItem(STARTED_KEY, JSON.stringify(started));
  } catch (error) {
    console.warn("The started GitHub app was not remembered", error);
  }
}

export function startedApp(): StartedGitHubApp | undefined {
  try {
    const started = JSON.parse(window.sessionStorage.getItem(STARTED_KEY) ?? "null") as Partial<StartedGitHubApp> | null;
    if (typeof started?.owner === "string" && started.settings?.startsWith(`${GITHUB_WEB_ORIGIN}/`)) return { owner: started.owner, settings: started.settings };
  } catch (error) {
    console.warn("The started GitHub app could not be read", error);
  }
  return undefined;
}
