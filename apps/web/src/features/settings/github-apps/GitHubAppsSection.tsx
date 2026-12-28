import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import {
  GITHUB_APP_STATUS_PATH, GITHUB_APPS_PATH, GITHUB_WEB_ORIGIN, githubAppBeginSchema, githubAppListSchema, githubAppSavedSchema, githubAppStatusListSchema,
  type GitHubApp, type GitHubAppChange, type GitHubAppStatus,
} from "@cairn/contract";
import { Button } from "../../../shared/ui/button.tsx";
import {
  ChangeNotice, CredentialSection, HttpsOnlySection, inputClass, RowActions, throwKnownRefusal, useCredentialChanges,
} from "../github-access/credentialSection.tsx";
import { githubAppReturn, rememberStartedApp, startedApp } from "./githubAppReturn.ts";
import { githubAppKeys } from "./queries/queryKeys.ts";

const SECTION_ID = "github-apps";
const TITLE = "GitHub apps";
/** Refusals after which the code from GitHub cannot be used again. Any other failure offers Try again. */
const usedUpReturns = new Set([
  "Start the GitHub app again", "GitHub refused the code. Start again", "GitHub made this app for another account",
  "An app for this account is already saved", "GitHub's answer could not be read. Start again", "Invalid GitHub app request",
]);
const knownErrors = new Set([
  ...usedUpReturns, "Operator sign-in required", "GitHub app credential store unavailable", "GitHub app settings request refused",
  "Another GitHub app save is in progress", "GitHub did not answer. Try again", "No GitHub account has this name", "GitHub app limit reached",
  "This computer could not store a GitHub app key", "Reload GitHub apps", "GitHub app not removed",
]);
const kindText: Readonly<Record<GitHubApp["kind"], string>> = { checks: "Sends checks that a GitHub rule can require" };
const statusText: Readonly<Record<GitHubAppStatus["status"], string>> = {
  "not-installed": "Not installed", all: "Installed on all repositories", selected: "Installed on chosen repositories",
  suspended: "Suspended on GitHub", unverified: "Status not confirmed",
};

class ReturnFailure extends Error {
  readonly usable: boolean;
  constructor(usable: boolean, cause: unknown) {
    super("The app may already exist on GitHub", { cause });
    this.usable = usable;
  }
}

async function read(response: Response): Promise<unknown> {
  await throwKnownRefusal(response, knownErrors);
  if (!response.ok) throw new Error("Could not load GitHub apps");
  return response.json();
}

/** GitHub takes its form only as a page's own POST. */
function sendToGitHub(action: string, manifest: object): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = JSON.stringify(manifest);
  form.append(field);
  document.body.append(form);
  form.submit();
  form.remove();
}

export function GitHubAppsSection({ accessToken }: { readonly accessToken?: string | undefined }): React.JSX.Element {
  return window.location.protocol === "https:" ? <GitHubAppsEditor accessToken={accessToken} /> : <HttpsOnlySection id={SECTION_ID} title={TITLE} />;
}

function GitHubAppsEditor({ accessToken }: { readonly accessToken?: string | undefined }): React.JSX.Element {
  const headers = accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` };
  const request = { cache: "no-store", mode: "same-origin", redirect: "error" } as const;
  const get = async (path: string, signal: AbortSignal) => read(await fetch(path, { ...request, ...(headers === undefined ? {} : { headers }), signal }));
  const post = async (change: GitHubAppChange) => read(await fetch(GITHUB_APPS_PATH, {
    ...request, method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(change),
  }));
  const queryClient = useQueryClient();
  const queryKey = githubAppKeys.apps();
  const list = useQuery({ queryKey, queryFn: async ({ signal }) => githubAppListSchema.parse(await get(GITHUB_APPS_PATH, signal)), retry: false, gcTime: 0 });
  const apps = list.isError ? undefined : list.data?.apps;
  const statuses = useQuery({
    queryKey: githubAppKeys.statuses(apps?.map(app => app.appId) ?? []),
    queryFn: async ({ signal }) => githubAppStatusListSchema.parse(await get(GITHUB_APP_STATUS_PATH, signal)).statuses,
    enabled: (apps?.length ?? 0) > 0, retry: false, gcTime: 0,
  });
  const returned = githubAppReturn();
  // Kept for the page's life, so the one code is sent once and only Try again sends it again.
  const finishing = useQuery({
    queryKey: githubAppKeys.finish(returned?.state ?? ""),
    queryFn: async () => {
      try {
        const { app } = githubAppSavedSchema.parse(await post({ operation: "finish", ...returned! }));
        await queryClient.invalidateQueries({ queryKey });
        return app;
      } catch (error) {
        // A save whose answer was lost shows up in the list.
        await queryClient.refetchQueries({ queryKey });
        throw new ReturnFailure(!usedUpReturns.has(error instanceof Error ? error.message : ""), error);
      }
    },
    enabled: returned !== undefined, retry: false, retryOnMount: false, staleTime: Infinity, gcTime: Infinity,
    refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const { removing, setRemoving, pending, locked, notice: saveNotice, setNotice, save, reloadListing } = useCredentialChanges<
    Readonly<{ apps: GitHubApp[] }>, never, number
  >({
    queryKey, known: knownErrors, fallback: "Could not change GitHub apps", reload: "Reload GitHub apps",
    outcomes: { refused: "GitHub app not saved", unconfirmed: "GitHub app save unconfirmed" },
  });
  const [starting, setStarting] = useState(false);
  const notice = list.isError ? knownErrors.has(list.error.message) ? list.error.message : "Could not load GitHub apps" : saveNotice;

  async function create(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const owner = new FormData(event.currentTarget).get("owner");
    if (typeof owner !== "string") return;
    setStarting(true);
    setNotice(undefined);
    try {
      const { action, manifest } = githubAppBeginSchema.parse(await post({ operation: "begin", kind: "checks", owner }));
      rememberStartedApp(owner, action);
      sendToGitHub(action, manifest);
    } catch (error) {
      console.warn("GitHub app not started", error);
      setNotice(error instanceof Error && knownErrors.has(error.message) ? error.message : "Could not start the GitHub app");
    } finally {
      setStarting(false);
    }
  }

  const failure = finishing.error instanceof ReturnFailure ? finishing.error : undefined;
  const started = failure === undefined ? undefined : startedApp();
  const savedId = apps?.find(app => app.owner === started?.owner)?.appId;
  const savedPage = statuses.data?.find(status => status.appId === savedId)?.url;

  return (
    <CredentialSection id={SECTION_ID} title={TITLE}>
      {finishing.isFetching ? <p className="m-0 text-ink-2" role="status">Saving the GitHub app</p> : null}
      {finishing.isSuccess ? <p className="m-0 text-ink-2" role="status">GitHub app saved</p> : null}
      {failure === undefined || finishing.isFetching ? null : (
        <div className="grid justify-items-start gap-2">
          <p className="m-0 text-ink-2" role="alert">{failure.message}</p>
          <a className="underline" href={savedPage ?? started?.settings ?? `${GITHUB_WEB_ORIGIN}/settings/apps`} rel="noreferrer" target="_blank">
            {savedPage === undefined ? "Open GitHub app settings" : "Open the app on GitHub"}
          </a>
          {failure.usable && savedId === undefined ? <Button type="button" variant="outline" onClick={() => { void finishing.refetch(); }}>Try again</Button> : null}
        </div>
      )}
      {list.isPending ? <p className="m-0 text-ink-2">Loading GitHub apps</p> : null}
      {apps?.length === 0 ? <p className="m-0 text-ink-2">No GitHub apps</p> : null}
      <ul className="m-0 grid list-none p-0">
        {apps?.map(app => {
          const status = statuses.data?.find(row => row.appId === app.appId);
          return (
            <li key={app.appId} className="grid gap-3 border-t border-border py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="min-w-0">
                <p className="m-0 break-words font-medium">{app.name}</p>
                <p className="m-0 text-step--1 text-ink-2">{app.owner}</p>
                <p className="m-0 text-step--1 text-ink-2">{kindText[app.kind]}</p>
                <p className="m-0 text-step--1 text-ink-2" role="status">
                  {statuses.isFetching ? "Checking status" : statusText[status?.status ?? "unverified"]}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  {status?.url === undefined ? null : <a className="underline" href={`${status.url}/installations/new`} rel="noreferrer" target="_blank">Install on GitHub</a>}
                  <Button type="button" variant="outline" disabled={statuses.isFetching} onClick={() => { void statuses.refetch(); }}>Check again</Button>
                </div>
              </div>
              <div className="grid content-start gap-2">
                <RowActions
                  confirming={removing === app.appId} pending={locked} replaceLabel=""
                  onRemove={() => setRemoving(app.appId)} onCancel={() => setRemoving(undefined)}
                  onConfirm={() => { void save(true, async () => githubAppListSchema.parse(await post({ operation: "remove", appId: app.appId }))); }}
                />
                {removing !== app.appId ? null : (
                  <div className="text-step--1 text-ink-2">
                    <p className="m-0">The app stays on GitHub</p>
                    <p className="m-0">New commits wait where a rule requires its check</p>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <form onSubmit={(event) => { void create(event); }} className="grid gap-3 border-t border-border pt-4">
        <label className="grid gap-1 text-step--1">Owner <input className={inputClass} name="owner" required maxLength={39} spellCheck={false} autoCapitalize="none" /></label>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={starting || locked}>Create GitHub app</Button>
          <p className="m-0 text-step--1 text-ink-2">Sign in to GitHub with an account that may add apps there</p>
        </div>
      </form>
      <ChangeNotice notice={notice} pending={pending} onReload={() => { void reloadListing(() => list.refetch()); }} />
    </CredentialSection>
  );
}
