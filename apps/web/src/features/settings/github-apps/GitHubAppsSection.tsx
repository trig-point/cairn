import { isPersonContext, personNeeded, useOptionalAuth } from "../../../app/auth.ts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import {
  CHANGE_GITHUB_APP, PERSON_CHECK_UNCHANGED, githubAppChangeSchema, GITHUB_APP_STATUS_PATH, GITHUB_APPS_PATH, GITHUB_WEB_ORIGIN, githubAppBeginSchema, githubAppListSchema, githubAppSavedSchema, githubAppStatusListSchema,
  type GitHubApp, type GitHubAppChange, type GitHubAppStatus,
} from "@cairn/contract";
import { confirmPersonHeaders, PersonConfirmationCancelled } from "../../person-check/index.ts";
import { Button } from "../../../shared/ui/button.tsx";
import {
  ChangeNotice, CredentialSection, CredentialSignIn, inputClass, RowActions, throwKnownRefusal, useCredentialChanges,
} from "../github-access/credentialSection.tsx";
import { forgetGitHubAppReturn, githubAppReturn, rememberStartedApp, type GitHubAppReturn } from "./githubAppReturn.ts";
import { githubAppKeys } from "./queries/queryKeys.ts";

const SECTION_ID = "github-apps";
const TITLE = "GitHub apps";
/** Refusals after which the code from GitHub cannot be used again. Any other failure offers Try again. */
const usedUpReturns = new Set([
  "Start the GitHub app again", "GitHub refused the code. Start again", "GitHub made this app for another account",
  "An app for this account is already saved", "GitHub's answer could not be read. Start again", "Invalid GitHub app request",
  "GitHub did not answer. Start again",
]);
const knownErrors = new Set([
  PERSON_CHECK_UNCHANGED, ...usedUpReturns, "Operator sign-in required", "GitHub app credential store unavailable", "GitHub app settings request refused",
  "Another GitHub app save is in progress", "GitHub did not answer. Try again", "No GitHub account has this name", "GitHub app limit reached",
  "This computer could not store a GitHub app key", "Reload GitHub apps", "GitHub app not removed", "GitHub app not saved. Try again",
]);
const kindText: Readonly<Record<GitHubApp["kind"], string>> = {
  checks: "Sends checks that a GitHub rule can require", "workflow-push": "Sends changes to workflow files",
};
const INSTALL_HINT = "Install it on GitHub, only on the repositories it is for";
const statusText: Readonly<Record<GitHubAppStatus["status"], string>> = {
  "not-installed": "Not installed", all: "Installed on all repositories", selected: "Installed on chosen repositories",
  suspended: "Suspended on GitHub", unverified: "Status not confirmed",
};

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

/** What became of GitHub's way back, and the way on after a failure. */
function ReturnNote({ sending, returned, apps, statuses, onRetry }: Readonly<{
  sending: boolean; returned: GitHubAppReturn | undefined; apps: readonly GitHubApp[] | undefined; statuses: readonly GitHubAppStatus[] | undefined; onRetry: () => void;
}>): React.JSX.Element | null {
  if (sending) return <p className="m-0 text-ink-2" role="status">Saving the GitHub app</p>;
  const note = returned?.note;
  if (note === undefined) return null;
  const kindLine = note.app === undefined ? null : <p className="m-0 text-step--1 text-ink-2">{kindText[note.app.kind]}</p>;
  if (note.saved) return <div><p className="m-0 text-ink-2" role="status">GitHub app saved</p>{kindLine}</div>;
  const started = returned?.started;
  const savedId = apps?.find(app => app.kind === started?.kind && app.owner === started?.owner)?.appId;
  const savedPage = statuses?.find(status => status.appId === savedId)?.url;
  return (
    <div className="grid justify-items-start gap-2">
      <p className="m-0 text-ink-2" role="alert">The app may already exist on GitHub</p>
      {kindLine}
      {note.reason === undefined ? null : <p className="m-0 text-step--1 text-ink-2">{note.reason}</p>}
      <a className="underline" href={savedPage ?? started?.settings ?? `${GITHUB_WEB_ORIGIN}/settings/apps`} rel="noreferrer" target="_blank">
        {savedPage === undefined ? "Open GitHub app settings" : "Open the app on GitHub"}
      </a>
      {returned?.code !== undefined && savedId === undefined ? <Button type="button" variant="outline" onClick={onRetry}>Try again</Button> : null}
    </div>
  );
}

function CreateForm({ kind, disabled, onSubmit, onCancel }: Readonly<{
  kind: GitHubApp["kind"]; disabled: boolean; onSubmit: (event: FormEvent<HTMLFormElement>) => void; onCancel: () => void;
}>): React.JSX.Element {
  return (
    <form aria-label={kindText[kind]} onSubmit={onSubmit} className="grid gap-3 border-t border-border pt-4">
      <div>
        <p className="m-0 font-medium">{kindText[kind]}</p>
        {kind === "workflow-push" ? <p className="m-0 text-step--1 text-ink-2">{INSTALL_HINT}</p> : null}
      </div>
      <label className="grid gap-1 text-step--1">Owner <input className={inputClass} name="owner" required maxLength={39} spellCheck={false} autoCapitalize="none" /></label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={disabled}>Create GitHub app</Button>
        <Button type="button" variant="outline" disabled={disabled} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

export function GitHubAppsSection(): React.JSX.Element {
  const auth = useOptionalAuth();
  return isPersonContext(auth) ? <GitHubAppsEditor /> : <CredentialSignIn id={SECTION_ID} title={TITLE} notice={personNeeded(auth)} />;
}

function GitHubAppsEditor(): React.JSX.Element {
  const request = { cache: "no-store", mode: "same-origin", redirect: "error" } as const;
  const get = async (path: string, signal: AbortSignal) => read(await fetch(path, { ...request, signal }));
  const post = async (change: GitHubAppChange) => {
    const parsed = githubAppChangeSchema.safeParse(change);
    const fields = parsed.data;
    const proof = fields === undefined || fields.operation === "finish" ? {} : await confirmPersonHeaders(
      fields.operation === "begin" ? `Confirm connecting the GitHub app for ${fields.owner}.` : "Confirm removing this GitHub app.",
      CHANGE_GITHUB_APP, fields);
    return read(await fetch(GITHUB_APPS_PATH, {
      ...request, method: "POST", headers: { "content-type": "application/json", ...proof }, body: JSON.stringify(change),
    }));
  };
  const queryClient = useQueryClient();
  const queryKey = githubAppKeys.apps();
  const list = useQuery({ queryKey, queryFn: async ({ signal }) => githubAppListSchema.parse(await get(GITHUB_APPS_PATH, signal)), retry: false, gcTime: 0 });
  const apps = list.isError ? undefined : list.data?.apps;
  // An app of an unreadable vault is missing from the list, so an empty list says nothing.
  const unreadable = list.data?.unreadable ?? [];
  const statuses = useQuery({
    queryKey: githubAppKeys.statuses(apps?.map(app => app.appId) ?? []),
    queryFn: async ({ signal }) => githubAppStatusListSchema.parse(await get(GITHUB_APP_STATUS_PATH, signal)).statuses,
    enabled: (apps?.length ?? 0) > 0, retry: false, gcTime: 0,
  });
  const returned = githubAppReturn();
  // A first read still running would be reused, and it may predate the save.
  const readListAgain = async () => {
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey });
  };
  // Sends the code by itself only once; after that, only Try again does.
  const finishing = useQuery({
    queryKey: githubAppKeys.finish(returned?.state ?? ""),
    queryFn: async () => {
      const held = returned!;
      held.sent = true;
      try {
        const { app } = githubAppSavedSchema.parse(await post({ operation: "finish", state: held.state, code: held.code! }));
        held.code = undefined;
        held.note = { saved: true, app };
        await readListAgain();
      } catch (error) {
        console.warn("GitHub app not saved", error);
        const reason = error instanceof Error && knownErrors.has(error.message) ? error.message : undefined;
        if (usedUpReturns.has(reason ?? "")) held.code = undefined;
        held.note = { saved: false, reason, app: held.started };
        // A save whose answer was lost shows up in the list.
        await readListAgain();
      }
      return null;
    },
    enabled: returned !== undefined && !returned.sent, retry: false, gcTime: Infinity,
  });
  const { removing, setRemoving, pending, locked, notice: saveNotice, setNotice, save, reloadListing } = useCredentialChanges<
    Readonly<{ apps: GitHubApp[] }>, never, number
  >({
    queryKey, known: knownErrors, fallback: "Could not change GitHub apps", reload: "Reload GitHub apps",
  });
  const [starting, setStarting] = useState(false);
  const [creating, setCreating] = useState<GitHubApp["kind"]>();
  const listNotice = list.isError ? knownErrors.has(list.error.message) ? list.error.message : "Could not load GitHub apps" : undefined;

  const canCreate = (kind: GitHubApp["kind"]) => apps !== undefined && !unreadable.includes(kind)
    && !starting && !locked && !finishing.isFetching;
  async function create(kind: GitHubApp["kind"], event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canCreate(kind)) return;
    const owner = new FormData(event.currentTarget).get("owner");
    if (typeof owner !== "string") return;
    setStarting(true);
    setNotice(undefined);
    try {
      const { action, manifest } = githubAppBeginSchema.parse(await post({ operation: "begin", kind, owner }));
      rememberStartedApp(kind, owner, action);
      sendToGitHub(action, manifest);
    } catch (error) {
      console.warn("GitHub app not started", error);
      setNotice(error instanceof PersonConfirmationCancelled || (error instanceof Error && knownErrors.has(error.message)) ? error.message : "Could not start the GitHub app");
    } finally {
      setStarting(false);
    }
  }

  return (
    <CredentialSection id={SECTION_ID} title={TITLE}>
      <ReturnNote
        sending={finishing.isFetching} returned={returned} apps={apps} statuses={statuses.data}
        onRetry={() => { void finishing.refetch(); }}
      />
      {list.isPending ? <p className="m-0 text-ink-2">Loading GitHub apps</p> : null}
      {apps === undefined ? null : unreadable.map(kind => (
        <div key={kind} role="status">
          <p className="m-0 text-ink-2">GitHub app credential store unavailable</p>
          <p className="m-0 text-step--1 text-ink-2">{kindText[kind]}</p>
        </div>
      ))}
      {apps?.length === 0 && unreadable.length === 0 ? <p className="m-0 text-ink-2">No GitHub apps</p> : null}
      <ul className="m-0 grid list-none p-0">
        {apps?.map(app => {
          const status = statuses.data?.find(row => row.appId === app.appId);
          return (
            <li key={app.appId} className="grid gap-3 border-t border-border py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="min-w-0">
                <p className="m-0 break-words font-medium">{app.name}</p>
                <p className="m-0 text-step--1 text-ink-2">{app.owner}</p>
                <p className="m-0 text-step--1 text-ink-2">{kindText[app.kind]}</p>
                {/* The host keeps no key of the workflow app, so it can never learn where it is installed. */}
                <p className="m-0 text-step--1 text-ink-2" role={app.kind === "checks" ? "status" : undefined}>
                  {app.kind === "workflow-push" ? INSTALL_HINT : statuses.isFetching ? "Checking status" : statusText[statuses.isError ? "unverified" : status?.status ?? "unverified"]}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  {status?.url === undefined ? null : <a className="underline" href={`${status.url}/installations/new`} rel="noreferrer" target="_blank">Install on GitHub</a>}
                  {app.kind === "checks" || statuses.isError ? <Button type="button" variant="outline" disabled={statuses.isFetching} onClick={() => { void statuses.refetch(); }}>Check again</Button> : null}
                </div>
              </div>
              <div className="grid content-start gap-2">
                <RowActions
                  confirming={removing === app.appId} pending={locked} replaceLabel=""
                  onRemove={() => { setNotice(undefined); setRemoving(app.appId); }} onCancel={() => setRemoving(undefined)}
                  onConfirm={() => { void save(true, async () => {
                    const rest = githubAppListSchema.parse(await post({ operation: "remove", appId: app.appId }));
                    forgetGitHubAppReturn(app);
                    return rest;
                  }); }}
                />
                {removing !== app.appId ? null : (
                  <div className="text-step--1 text-ink-2">
                    <p className="m-0">The app stays on GitHub</p>
                    {app.kind === "checks" ? <p className="m-0">New commits wait where a rule requires its check</p> : null}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {creating === undefined ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={!canCreate("checks")} onClick={() => setCreating("checks")}>Create checks app</Button>
          <Button type="button" variant="outline" disabled={!canCreate("workflow-push")} onClick={() => setCreating("workflow-push")}>Create workflow app</Button>
        </div>
      ) : (
        <CreateForm kind={creating} disabled={!canCreate(creating)} onSubmit={(event) => { void create(creating, event); }} onCancel={() => setCreating(undefined)} />
      )}
      <p className="m-0 text-step--1 text-ink-2">Sign in to GitHub with an account that may add apps there</p>
      <ChangeNotice notice={saveNotice} listNotice={listNotice} pending={pending} onReload={() => { void reloadListing(() => list.refetch()); }} />
    </CredentialSection>
  );
}
