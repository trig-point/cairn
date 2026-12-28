import { GITHUB_WEB_ORIGIN, type GitHubApp } from "@cairn/contract";

/** One owner can have an app of each kind, so both are needed to name one. */
type GitHubAppName = Readonly<{ kind: GitHubApp["kind"]; owner: string }>;
/** What became of the return. */
type GitHubAppNote = Readonly<{ saved: boolean; reason?: string | undefined; app?: GitHubAppName | undefined }>;
/** GitHub's way back to Settings, kept in memory only. A sign-in that clears the page's cache must not send the code again. */
export type GitHubAppReturn = {
  readonly state: string; code: string | undefined; sent: boolean; note?: GitHubAppNote;
  /** Read on arrival: the next "Create GitHub app" overwrites what was remembered. */
  readonly started: StartedGitHubApp | undefined;
};
/** What a reloaded page still needs for a link; never the code. */
export type StartedGitHubApp = GitHubAppName & Readonly<{ settings: string }>;

const STARTED_KEY = "cairn.github-app.started";
let returned: GitHubAppReturn | undefined;

export const githubAppReturn = (): GitHubAppReturn | undefined => returned;

/** A removed app ends the note about it, and the code that made it. */
export function forgetGitHubAppReturn({ kind, owner }: GitHubAppName): void {
  const note = returned?.note;
  if (note?.app === undefined) return;
  if (note.app.kind === kind && note.app.owner === owner) returned = undefined;
}

if (typeof window !== "undefined" && window.location.pathname === "/settings") {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  if (code !== null) {
    returned = { code, state: url.searchParams.get("state") ?? "", sent: false, started: startedApp() };
    url.searchParams.delete("code");
    url.searchParams.delete("state");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
}

export function rememberStartedApp(kind: GitHubApp["kind"], owner: string, action: string): void {
  const started: StartedGitHubApp = { kind, owner: owner.trim().toLowerCase(), settings: action.split("?", 1)[0]!.replace(/\/new$/u, "") };
  try {
    window.sessionStorage.setItem(STARTED_KEY, JSON.stringify(started));
  } catch (error) {
    console.warn("The started GitHub app was not remembered", error);
  }
}

function startedApp(): StartedGitHubApp | undefined {
  try {
    const started = JSON.parse(window.sessionStorage.getItem(STARTED_KEY) ?? "null") as Partial<StartedGitHubApp> | null;
    const { kind, owner, settings } = started ?? {};
    if ((kind === "checks" || kind === "workflow-push") && typeof owner === "string" && settings?.startsWith(`${GITHUB_WEB_ORIGIN}/`)) return { kind, owner, settings };
  } catch (error) {
    console.warn("The started GitHub app could not be read", error);
  }
  return undefined;
}
