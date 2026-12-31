import { isPersonContext, personNeeded, useOptionalAuth } from "../../../app/auth.ts";
import { useQuery } from "@tanstack/react-query";
import type { FormEvent } from "react";
import { GITHUB_ACCESS_PATH, GITHUB_ACCESS_REVISION_HEADER, GITHUB_ACCESS_SECTION_ID, githubAccessResponseSchema, type GitHubAccessChange, type GitHubAccessRow } from "@cairn/contract";
import { NeedsWebAddress } from "../../../shared/components/NeedsWebAddress.tsx";
import { ChangeNotice, CredentialSection, EditorButtons, CredentialSignIn, inputClass, RowActions, throwKnownRefusal, useCredentialChanges } from "./credentialSection.tsx";
import { githubAccessKeys } from "./queries/queryKeys.ts";

const saveOutcomes = { refused: "GitHub access not saved", unconfirmed: "GitHub access save unconfirmed" };
const settingsErrors = new Set([
  "Operator sign-in required", "GitHub credential store unavailable", "GitHub settings request refused", "Another GitHub save is in progress",
  "Reload GitHub access", "GitHub owner already exists", "GitHub owner limit reached", saveOutcomes.refused, saveOutcomes.unconfirmed,
]);

function readStatus(row: GitHubAccessRow): string {
  if (row.expiresAt !== null && Date.parse(row.expiresAt) <= Date.now()) return "Expired";
  return {
    readable: "Can read repositories",
    denied: "Repository access denied",
    unknown: "Repository access unknown",
  }[row.status];
}

type GitHubAccessView = { rows: GitHubAccessRow[]; revision: string };

async function readRows(response: Response): Promise<GitHubAccessView> {
  await throwKnownRefusal(response, settingsErrors);
  const revision = response.headers.get(GITHUB_ACCESS_REVISION_HEADER);
  if (!response.ok || revision === null) throw new Error("Could not save GitHub access");
  const body = githubAccessResponseSchema.parse(await response.json());
  return { rows: body.rows, revision };
}

export function GitHubAccessSection(): React.JSX.Element {
  const auth = useOptionalAuth();
  const webNotice = auth?.hostMode === "local" ? <NeedsWebAddress feature="GitHub notices" /> : null;
  return isPersonContext(auth) ? <GitHubAccessEditor webNotice={webNotice} /> : (
    <CredentialSignIn id={GITHUB_ACCESS_SECTION_ID} title="GitHub access" notice={personNeeded(auth)}>{webNotice}</CredentialSignIn>
  );
}

function GitHubAccessEditor({ webNotice }: { readonly webNotice: React.JSX.Element | null }): React.JSX.Element {
  const queryKey = githubAccessKeys.owners();
  const access = useQuery({
    queryKey,
    queryFn: async ({ signal }) => readRows(await fetch(GITHUB_ACCESS_PATH, {
      cache: "no-store", mode: "same-origin", redirect: "error", signal,
    })),
    retry: false,
    gcTime: 0,
  });
  const view = access.data;
  const rows = access.isError ? undefined : view?.rows;
  const { editor, setEditor, removing, setRemoving, pending, locked, notice: saveNotice, save: saveChange, reloadListing } = useCredentialChanges<
    GitHubAccessView, { owner?: string; revision: string }, { owner: string; revision: string }
  >({ queryKey, known: settingsErrors, fallback: "Could not save GitHub access", reload: "Reload GitHub access", outcomes: saveOutcomes });
  const listNotice = access.isError
    ? settingsErrors.has(access.error.message) ? access.error.message : "Could not load GitHub access"
    : undefined;

  function save(change: GitHubAccessChange, revision: string): Promise<void> {
    return saveChange(change.operation === "remove", async () => readRows(await fetch(GITHUB_ACCESS_PATH, {
      method: "POST", headers: { "content-type": "application/json", [GITHUB_ACCESS_REVISION_HEADER]: revision }, body: JSON.stringify(change), cache: "no-store", mode: "same-origin", redirect: "error",
    })));
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    form.reset();
    const token = fields.get("token");
    const owner = fields.get("owner");
    if (typeof token !== "string" || editor === undefined) return;
    if (editor.owner === undefined) {
      if (typeof owner === "string") void save({ operation: "add", owner, token }, editor.revision);
    } else {
      void save({ operation: "replace", owner: editor.owner, token }, editor.revision);
    }
  }

  return (
    <CredentialSection id={GITHUB_ACCESS_SECTION_ID} title="GitHub access" add={{
      label: "Add organization", disabled: rows === undefined || locked,
      onClick: () => { if (view !== undefined) setEditor({ revision: view.revision }); setRemoving(undefined); },
    }}>
      {webNotice}
      <details className="text-step--1 text-ink-2">
        <summary className="cursor-pointer pointer-coarse:min-h-[44px]">Token permissions</summary>
        <dl className="my-2 grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt>Read and write</dt><dd>Contents, Pull requests, Issues, Actions</dd>
          <dt>Read</dt><dd>Commit statuses</dd>
        </dl>
      </details>
      {access.isPending ? <p className="m-0 text-ink-2">Loading GitHub access</p> : null}
      {rows?.length === 0 && editor === undefined ? <p className="m-0 text-ink-2">No GitHub owners</p> : null}
      <ul className="m-0 grid list-none p-0">
        {rows?.map(row => (
          <li key={row.owner} className="grid gap-3 border-t border-border py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div>
              <p className="m-0 break-words font-medium">{row.owner}</p>
              <p className="m-0 text-step--1 text-ink-2">{readStatus(row)}</p>
              <p className="m-0 text-step--1 text-ink-2">
                {row.expiresAt === null ? "Expiry unknown" : `Expires ${new Date(row.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}`}
              </p>
            </div>
            <RowActions
              confirming={removing?.owner === row.owner} pending={locked} replaceLabel="Replace token"
              onReplace={() => { if (view !== undefined) setEditor({ owner: row.owner, revision: view.revision }); setRemoving(undefined); }}
              onRemove={() => { setEditor(undefined); if (view !== undefined) setRemoving({ owner: row.owner, revision: view.revision }); }}
              onConfirm={() => { if (removing !== undefined) void save({ operation: "remove", owner: row.owner }, removing.revision); }}
              onCancel={() => setRemoving(undefined)}
            />
          </li>
        ))}
      </ul>
      {editor === undefined ? null : (
        <form key={editor.owner ?? "add"} onSubmit={submit} autoComplete="off" className="grid gap-3 border-t border-border pt-4">
          {editor.owner === undefined ? (
            <label className="grid gap-1 text-step--1">GitHub owner <input className={inputClass} name="owner" required maxLength={39} spellCheck={false} /></label>
          ) : <p className="m-0 text-step--1">Replace token for {editor.owner}</p>}
          <label className="grid gap-1 text-step--1">
            Fine-grained token
            <input className={inputClass} name="token" type="password" autoComplete="new-password" required maxLength={211} spellCheck={false} />
          </label>
          <EditorButtons pending={pending} onCancel={() => setEditor(undefined)} />
        </form>
      )}
      <ChangeNotice notice={saveNotice} listNotice={listNotice} pending={pending} onReload={() => { void reloadListing(() => access.refetch()); }} />
    </CredentialSection>
  );
}
