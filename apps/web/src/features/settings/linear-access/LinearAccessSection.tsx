import { isPersonContext, personNeeded, useOptionalAuth } from "../../../app/auth.ts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, type FormEvent } from "react";
import {
  LINEAR_ACCESS_SECTION_ID, LINEAR_CONNECTION_NAME_MAX, LINEAR_CONNECTIONS_PATH, LINEAR_KEY_MAX, LINEAR_WORKSPACE_MAX, linearConnectionsResponseSchema,
  type LinearConnectionChange, type LinearConnectionRow, type LinearConnectionsResponse, type LinearWebhookState,
} from "@cairn/contract";
import { NeedsWebAddress } from "../../../shared/components/NeedsWebAddress.tsx";
import { formatEastern } from "../../../shared/easternTime.ts";
import { Button } from "../../../shared/ui/button.tsx";
import {
  ChangeNotice, CredentialSection, EditorButtons, CredentialSignIn, inputClass, RowActions, throwKnownRefusal, useCredentialChanges,
} from "../github-access/credentialSection.tsx";
import { linearAccessKeys } from "./queries/queryKeys.ts";

const loadErrors = new Set([
  "Operator sign-in required", "Linear credential store unreadable", "Linear credential store unavailable", "Linear Keychain store unavailable",
]);
const saveOutcomes = { refused: "Linear connection not saved", unconfirmed: "Linear connection save unconfirmed" };
const settingsErrors = new Set([
  ...loadErrors, saveOutcomes.refused, saveOutcomes.unconfirmed, "Linear settings request refused", "Another Linear save is in progress", "Reload Linear connections",
  "Linear connections are still loading", "This connection is set in the host config", "Linear connection name already exists",
  "Linear workspace already connected", "Linear connection limit reached", "A connection name cannot contain a key",
  "This name tracks projects in another workspace", "Linear refused this key", "This key is for another Linear workspace",
  "Linear did not confirm this key", "Enter a Linear connection name, workspace and key",
  "Needs a web address", "Set sidecar.webhooks.port first", "Set tunnel.webhookHostname first", "Linear webhooks are still loading", "Linear webhook credential store unreadable",
  "Linear webhook credential store unavailable", "Linear webhook Keychain store unavailable", "Linear key file unreadable", "Linear request limit reached",
  "Linear did not answer", "Use a Linear admin's key", "This webhook is set in the host config", "Webhook address is not reachable",
  "Linear did not delete the old webhook", "Linear webhook limit reached", "Linear webhook save unconfirmed", "Linear did not confirm the webhook", "Linear did not create the webhook",
]);
const namesUnsetWorkspace = (error: string) => error.startsWith("Set sidecar.linear.connections.") && error.endsWith(".workspace first");
const namesOtherWebhook = (error: string) => /^Linear already has webhook [0-9a-f-]{36} at this address$/u.test(error);
/** The fixed refusals, plus the two that name a config connection with no workspace or another webhook. */
const shownErrors = { has: (error: string) => settingsErrors.has(error) || namesUnsetWorkspace(error) || namesOtherWebhook(error) };
const webhookText: Readonly<Record<LinearWebhookState, string>> = {
  none: "Linear updates not set up", on: "Linear updates on", paused: "Linear updates paused", unknown: "Linear updates not confirmed",
};

/** A config row is never checked by Settings, so it reads as connected; a Settings row carries the time Linear confirmed its key. */
function connectionState(row: LinearConnectionRow): string {
  return row.checkedAt === null ? "Connected" : `Confirmed ${formatEastern(row.checkedAt)}`;
}

/** Whether Linear sends updates for this connection, with Set up while there is no webhook or its status is unknown. */
export function LinearUpdates({ row, locked, onSetUp }: Readonly<{ row: LinearConnectionRow; locked: boolean; onSetUp: (() => void) | undefined }>): React.JSX.Element | null {
  if (row.webhook === null) return null;
  return (
    <>
      <p className="m-0 text-step--1 text-ink-2">{webhookText[row.webhook]}</p>
      {onSetUp === undefined || row.webhook === "on" || row.webhook === "paused" ? null : (
        <Button type="button" variant="outline" className="mt-2" disabled={locked} aria-label={`Set up Linear updates for ${row.name}`} onClick={onSetUp}>Set up</Button>
      )}
    </>
  );
}

async function readConnections(response: Response): Promise<LinearConnectionsResponse> {
  await throwKnownRefusal(response, shownErrors);
  if (!response.ok) throw new Error("Could not save Linear connection");
  return linearConnectionsResponseSchema.parse(await response.json());
}

export function LinearAccessSection(): React.JSX.Element {
  const auth = useOptionalAuth();
  const local = auth?.hostMode === "local";
  const webNotice = local ? <NeedsWebAddress feature="Linear notices" /> : null;
  const canSetUpWebhook = !local && auth?.signInMode !== "local";
  return isPersonContext(auth) ? <LinearAccessEditor webNotice={webNotice} canSetUpWebhook={canSetUpWebhook} /> : (
    <CredentialSignIn id={LINEAR_ACCESS_SECTION_ID} title="Linear access" notice={personNeeded(auth)}>{webNotice}</CredentialSignIn>
  );
}

function LinearAccessEditor({ webNotice, canSetUpWebhook }: { readonly webNotice: React.JSX.Element | null; readonly canSetUpWebhook: boolean }): React.JSX.Element {
  const queryKey = linearAccessKeys.connections();
  const queryClient = useQueryClient();
  const access = useQuery({
    queryKey,
    queryFn: async ({ signal }) => readConnections(await fetch(LINEAR_CONNECTIONS_PATH, {
      cache: "no-store", mode: "same-origin", redirect: "error", signal,
    })),
    retry: false,
    gcTime: 0,
  });
  const view = access.data;
  const { editor, setEditor, removing, setRemoving, pending, locked, notice: saveNotice, setNotice, save: saveChange, reloadListing } = useCredentialChanges<
    LinearConnectionsResponse, { name?: string }, string
  >({ queryKey, known: shownErrors, fallback: "Could not save Linear connection", reload: "Reload Linear connections", outcomes: saveOutcomes });
  // A failed reload hides the rows it no longer vouches for.
  const listNotice = access.isError
    ? loadErrors.has(access.error.message) ? access.error.message : "Could not load Linear connections"
    : undefined;
  const rows = access.isError ? undefined : view?.rows;
  const configNames = new Set(rows?.filter(row => row.source === "config").map(row => row.name));
  const writable = !access.isError && view?.writable === true;
  useEffect(() => {
    if (!access.isError) return;
    setEditor(undefined);
    setRemoving(undefined);
  }, [access.isError, setEditor, setRemoving]);

  async function save(change: LinearConnectionChange, onFailure?: (error: unknown) => void): Promise<void> {
    let outcome: LinearConnectionsResponse["notice"];
    await saveChange(change.operation === "remove", async () => {
      try {
        const saved = await readConnections(await fetch(LINEAR_CONNECTIONS_PATH, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(change), cache: "no-store", mode: "same-origin", redirect: "error",
        }));
        // The kept team list may name a workspace that just changed.
        void queryClient.resetQueries({ queryKey: linearAccessKeys.teamKeys() });
        outcome = saved.notice;
        return saved;
      } catch (error) {
        onFailure?.(error);
        throw error;
      }
    });
    if (outcome !== undefined) setNotice(outcome);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const clearField = (field: string) => {
      const input = form.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.value = "";
    };
    clearField("key");
    const key = fields.get("key");
    const name = fields.get("name");
    const workspace = fields.get("workspace");
    if (typeof key !== "string" || editor === undefined) return;
    if (editor.name !== undefined) {
      void save({ operation: "replace", name: editor.name, key });
    } else if (typeof name === "string" && typeof workspace === "string") {
      // Any failed add clears the form, since the page cannot tell a key by its shape.
      void save({ operation: "add", name, workspace, key }, () => form.reset());
    }
  }

  return (
    <CredentialSection id={LINEAR_ACCESS_SECTION_ID} title="Linear access" add={writable ? {
      label: "Add workspace", disabled: locked, onClick: () => { setEditor({}); setRemoving(undefined); },
    } : undefined}>
      {webNotice}
      {access.isPending ? <p className="m-0 text-ink-2">Loading Linear access</p> : null}
      {rows !== undefined && view?.writable === false ? <p className="m-0 text-ink-2">Read-only on this host</p> : null}
      {rows?.length === 0 && editor === undefined ? <p className="m-0 text-ink-2">No Linear workspaces</p> : null}
      <ul className="m-0 grid list-none p-0">
        {rows?.map(row => (
          <li key={`${row.source}:${row.name}`} className="grid gap-3 border-t border-border py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="min-w-0">
              <p className="m-0 break-words font-medium">{row.name}</p>
              <p className="m-0 text-step--1 text-ink-2">{row.workspace ?? "Workspace not set"}</p>
              <p className="m-0 text-step--1 text-ink-2">{connectionState(row)}</p>
              {row.source === "config" ? <p className="m-0 text-step--1 text-ink-2">Set in host config</p> : null}
              <LinearUpdates row={row} locked={locked} onSetUp={writable && canSetUpWebhook ? () => { void save({ operation: "webhook", name: row.name }); } : undefined} />
            </div>
            {row.source === "config" || !writable ? null : (
              <RowActions
                confirming={removing === row.name} pending={locked} replaceLabel="Replace key"
                onReplace={configNames.has(row.name) ? undefined : () => { setEditor({ name: row.name }); setRemoving(undefined); }}
                onRemove={() => { setEditor(undefined); setRemoving(row.name); }}
                onConfirm={() => { void save({ operation: "remove", name: row.name }); }}
                onCancel={() => setRemoving(undefined)}
              />
            )}
          </li>
        ))}
      </ul>
      {editor === undefined || !writable ? null : (
        <form key={editor.name === undefined ? "add" : `replace:${editor.name}`} onSubmit={submit} autoComplete="off" className="grid gap-3 border-t border-border pt-4">
          {editor.name === undefined ? (
            <>
              <label className="grid gap-1 text-step--1">Name <input className={inputClass} name="name" required maxLength={LINEAR_CONNECTION_NAME_MAX} spellCheck={false} /></label>
              <label className="grid gap-1 text-step--1">
                Workspace
                <input className={inputClass} name="workspace" required maxLength={LINEAR_WORKSPACE_MAX} pattern="[a-z0-9][a-z0-9\-]*" spellCheck={false} />
              </label>
            </>
          ) : <p className="m-0 text-step--1">Replace key for {editor.name}</p>}
          <label className="grid gap-1 text-step--1">
            API key
            <input className={inputClass} name="key" type="password" autoComplete="new-password" required maxLength={LINEAR_KEY_MAX} spellCheck={false} />
          </label>
          <EditorButtons pending={pending} onCancel={() => setEditor(undefined)} />
        </form>
      )}
      <ChangeNotice notice={saveNotice} listNotice={listNotice} pending={pending} onReload={() => { void reloadListing(() => access.refetch()); }} />
    </CredentialSection>
  );
}
