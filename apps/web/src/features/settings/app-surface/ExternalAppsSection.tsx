import { isPersonContext, personNeeded, useOptionalAuth } from "../../../app/auth.ts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent } from "react";
import {
  CHANGE_APP_DEFINITION, CHANGE_APP_SECTION, IMPORT_APP_DEFINITION, MINT_APP_KEY,
  PURGE_APP_CONVERSATIONS, REVOKE_APP_KEY, STOP_APP_CONVERSATION,
} from "@cairn/contract";
import { formatEastern } from "../../../shared/easternTime.ts";
import { Button } from "../../../shared/ui/button.tsx";
import { confirmPersonHeaders, PersonConfirmationCancelled } from "../../person-check/index.ts";
import { CredentialSection, CredentialSignIn, inputClass } from "../github-access/credentialSection.tsx";
const BASE = "/api/settings/app-surface";
const SECTION_ID = "external-apps";
const TITLE = "External Apps";
const requestBase = { cache: "no-store", mode: "same-origin", redirect: "error" } as const;
const sectionsKey = ["settings", "app-surface-sections"] as const;
const appsKey = ["settings", "app-surface-apps"] as const;
const conversationsKey = ["settings", "app-surface-conversations"] as const;
const keysKey = (appId: string) => ["settings", "app-surface-keys", appId] as const;
const splitList = (value: string) => value.split(",").map((part) => part.trim()).filter((part) => part !== "");
type CorpusSection = Readonly<{ sectionId: string; name: string; allowedPrefixes: string[]; includedPaths: string[]; excludedPrefixes: string[] }>;
type AppDefinition = Readonly<{
  appId: string; name: string; definitionVersion: number; sourceHash?: string | undefined; model: string; effort: string;
  corpusGrants: readonly { sectionId: string }[]; tools: readonly unknown[];
}>;
type AppKeyRow = Readonly<{ keyId: string; appId: string; label: string; createdAt: string; revokedAt: string | null; expiresAt: string | null }>;
type ActiveConversation = Readonly<{ appId: string; appUserId: string; conversationId: string; workerNodeId: string; activeTurnId: string | null; updatedAt: string }>;
type SectionDraft = Readonly<{ sectionId: string; name: string; allowedPrefixes: string; includedPaths: string; excludedPrefixes: string }>;
const blankDraft: SectionDraft = { sectionId: "", name: "", allowedPrefixes: "", includedPaths: "", excludedPrefixes: "" };
const sectionFields: readonly { key: keyof SectionDraft; label: string; required?: boolean; placeholder?: string }[] = [
  { key: "sectionId", label: "Section ID", required: true },
  { key: "name", label: "Name", required: true },
  { key: "allowedPrefixes", label: "Allowed prefixes", required: true, placeholder: "Comma-separated prefixes" },
  { key: "includedPaths", label: "Included paths", placeholder: "Comma-separated .md paths" },
  { key: "excludedPrefixes", label: "Excluded prefixes", placeholder: "Comma-separated prefixes" },
];
async function readJson(response: Response): Promise<unknown> {
  let body: unknown = null;
  try { body = await response.json() as unknown; } catch (error) { console.warn(error); }
  if (!response.ok) {
    const message = (body as { error?: unknown } | null)?.error;
    throw new Error(typeof message === "string" ? message : "Request refused");
  }
  return body;
}
export function ExternalAppsSection(): React.JSX.Element {
  const auth = useOptionalAuth();
  return isPersonContext(auth) ? <ExternalAppsEditor /> : <CredentialSignIn id={SECTION_ID} title={TITLE} notice={personNeeded(auth)} />;
}
function ExternalAppsEditor(): React.JSX.Element {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState<SectionDraft>(blankDraft);
  const [importText, setImportText] = useState("");
  const [mintLabel, setMintLabel] = useState("");
  const [mintFor, setMintFor] = useState<string>();
  const [minted, setMinted] = useState<Readonly<{ token: string; appId: string; label: string }>>();
  const [purgeAppId, setPurgeAppId] = useState(""); const [purgeUserId, setPurgeUserId] = useState("");
  useEffect(() => () => setMinted(undefined), []);
  const load = async <Outcome,>(path: string, signal: AbortSignal) => (await readJson(await fetch(path, { ...requestBase, signal }))) as Outcome;
  const sections = useQuery({ queryKey: sectionsKey, queryFn: ({ signal }) => load<{ sections: CorpusSection[] }>(`${BASE}/sections`, signal), retry: false, gcTime: 0 });
  const apps = useQuery({ queryKey: appsKey, queryFn: ({ signal }) => load<{ apps: AppDefinition[] }>(`${BASE}/apps`, signal), retry: false, gcTime: 0 });
  const conversations = useQuery({ queryKey: conversationsKey, queryFn: ({ signal }) => load<{ conversations: ActiveConversation[] }>(`${BASE}/conversations`, signal), retry: false, gcTime: 0 });
  async function write(method: string, path: string, action: string, text: string, body: unknown): Promise<unknown> {
    const proof = await confirmPersonHeaders(text, action, { method, path, body });
    const init: RequestInit = { ...requestBase, method, headers: { "content-type": "application/json", ...proof } };
    if (body !== null) init.body = JSON.stringify(body);
    return readJson(await fetch(path, init));
  }
  async function run(task: () => Promise<unknown>, done: string): Promise<void> {
    if (pending) return;
    setPending(true);
    setNotice(undefined);
    try {
      await task();
      setNotice(done);
    } catch (error) {
      console.warn(error);
      setNotice(error instanceof PersonConfirmationCancelled ? "Confirmation stopped. Nothing changed." : error instanceof Error ? error.message : "Request refused");
    } finally {
      setPending(false);
    }
  }
  const refresh = (...keys: readonly (readonly unknown[])[]) => Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: key })));
  const setField = (key: keyof SectionDraft) => (event: FormEvent<HTMLInputElement>) => setDraft({ ...draft, [key]: event.currentTarget.value });
  function saveSection(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const sectionId = draft.sectionId.trim();
    if (sectionId === "") return;
    const body = { name: draft.name.trim(), allowedPrefixes: splitList(draft.allowedPrefixes), includedPaths: splitList(draft.includedPaths), excludedPrefixes: splitList(draft.excludedPrefixes) };
    void run(async () => {
      await write("PUT", `${BASE}/sections/${sectionId}`, CHANGE_APP_SECTION, `Confirm saving corpus section ${sectionId}.`, body);
      setDraft(blankDraft);
      await refresh(sectionsKey);
    }, "Section saved");
  }
  function importDefinition(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    let definition: unknown;
    try {
      definition = JSON.parse(importText) as unknown;
    } catch (error) {
      console.warn(error);
      setNotice("App definition JSON is not valid JSON");
      return;
    }
    void run(async () => {
      await write("POST", `${BASE}/apps/import`, IMPORT_APP_DEFINITION, "Confirm importing this app definition.", definition);
      setImportText("");
      await refresh(appsKey);
    }, "App definition imported");
  }
  function mintKey(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const appId = mintFor;
    const label = mintLabel.trim();
    if (appId === undefined || label === "") return;
    void run(async () => {
      const created = await write("POST", `${BASE}/apps/${appId}/keys`, MINT_APP_KEY, `Confirm minting a key for ${appId}.`, { label }) as { token: string };
      setMinted({ token: created.token, appId, label });
      setMintLabel("");
      setMintFor(undefined);
      await refresh(keysKey(appId));
    }, "Key minted");
  }
  function purgeConversations(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const appId = purgeAppId.trim();
    if (appId === "") return;
    const body = purgeUserId.trim() === "" ? { appId } : { appId, appUserId: purgeUserId.trim() };
    void run(async () => {
      await write("POST", `${BASE}/conversations/purge`, PURGE_APP_CONVERSATIONS, `Confirm purging conversations for ${appId}.`, body);
      await refresh(conversationsKey);
    }, "Conversations purged");
  }
  const sectionRows = sections.data?.sections ?? []; const appRows = apps.data?.apps ?? [];
  const conversationRows = conversations.data?.conversations ?? [];
  const deleteSection = (section: CorpusSection) => void run(async () => {
    await write("DELETE", `${BASE}/sections/${section.sectionId}`, CHANGE_APP_SECTION, `Confirm deleting corpus section ${section.sectionId}.`, null);
    await refresh(sectionsKey);
  }, "Section deleted");
  const deleteApp = (definition: AppDefinition) => void run(async () => {
    await write("DELETE", `${BASE}/apps/${definition.appId}`, CHANGE_APP_DEFINITION, `Confirm deleting app ${definition.appId}.`, null);
    await refresh(appsKey);
  }, "App definition deleted");
  const stopConversation = (conversation: ActiveConversation) => void run(async () => {
    await write("POST", `${BASE}/conversations/${conversation.conversationId}/stop`, STOP_APP_CONVERSATION, `Confirm stopping conversation ${conversation.conversationId}.`, null);
    await refresh(conversationsKey);
  }, "Conversation stopped");
  return (
    <CredentialSection id={SECTION_ID} title={TITLE}>
      <p className="m-0 text-step--1 text-ink-2" role="status">Host protected prefixes (corpus.protectedPrefixes) always override section grants.</p>
      <section aria-label="Corpus sections" className="grid gap-3">
        <h3 className="m-0 text-step-0 font-semibold">Corpus sections</h3>
        {sections.isPending ? <p className="m-0 text-ink-2">Loading corpus sections</p> : null}
        {sectionRows.length === 0 && !sections.isPending ? <p className="m-0 text-ink-2">No corpus sections</p> : null}
        <ul className="m-0 grid list-none p-0">
          {sectionRows.map((section) => (
            <li key={section.sectionId} className="grid gap-2 border-t border-border py-3">
              <p className="m-0 break-words font-medium">{section.name}</p>
              <p className="m-0 text-step--1 text-ink-2">{section.sectionId}</p>
              <p className="m-0 text-step--1 text-ink-2">Allowed: {section.allowedPrefixes.join(", ") || "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">Included paths: {section.includedPaths.join(", ") || "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">Excluded: {section.excludedPrefixes.join(", ") || "none"}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={pending} onClick={() => setDraft({ sectionId: section.sectionId, name: section.name, allowedPrefixes: section.allowedPrefixes.join(", "), includedPaths: section.includedPaths.join(", "), excludedPrefixes: section.excludedPrefixes.join(", ") })}>Edit</Button>
                <Button type="button" variant="outline" disabled={pending} aria-label={`Delete section ${section.sectionId}`} onClick={() => deleteSection(section)}>Delete</Button>
              </div>
            </li>
          ))}
        </ul>
        <form onSubmit={saveSection} className="grid gap-3 border-t border-border pt-4" aria-label="Save corpus section">
          {sectionFields.map((field) => (
            <label key={field.key} className="grid gap-1 text-step--1">{field.label}
              <input className={inputClass} value={draft[field.key]} required={field.required} spellCheck={false} placeholder={field.placeholder} onChange={setField(field.key)} />
            </label>
          ))}
          <Button type="submit" className="justify-self-start" disabled={pending}>Save section</Button>
        </form>
      </section>
      <section aria-label="App definitions" className="grid gap-3">
        <h3 className="m-0 text-step-0 font-semibold">App definitions</h3>
        <p className="m-0 text-step--1 text-ink-2">Per-conversation Claude session transcripts stay in owner-only folders on the worker node until the conversation is deleted or purged.</p>
        {apps.isPending ? <p className="m-0 text-ink-2">Loading app definitions</p> : null}
        {appRows.length === 0 && !apps.isPending ? <p className="m-0 text-ink-2">No app definitions</p> : null}
        <ul className="m-0 grid list-none p-0">
          {appRows.map((definition) => (
            <li key={definition.appId} className="grid gap-2 border-t border-border py-3">
              <p className="m-0 break-words font-medium">{definition.name}</p>
              <p className="m-0 text-step--1 text-ink-2">{definition.appId}</p>
              <p className="m-0 text-step--1 text-ink-2">Definition version {definition.definitionVersion}</p>
              {definition.sourceHash === undefined ? null : <p className="m-0 text-step--1 text-ink-2">Source hash {definition.sourceHash}</p>}
              <p className="m-0 text-step--1 text-ink-2">{definition.model} / {definition.effort}</p>
              <p className="m-0 text-step--1 text-ink-2">Corpus grants: {definition.corpusGrants.map((grant) => grant.sectionId).join(", ") || "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">Tools: {definition.tools.length}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={pending} onClick={() => { setMintFor(definition.appId); setMintLabel(""); }}>Mint key</Button>
                <Button type="button" variant="outline" disabled={pending} aria-label={`Delete app ${definition.appId}`} onClick={() => deleteApp(definition)}>Delete</Button>
              </div>
              <AppKeys appId={definition.appId} disabled={pending} onRevoke={(key) => void run(async () => {
                await write("DELETE", `${BASE}/apps/${definition.appId}/keys/${key.keyId}`, REVOKE_APP_KEY, `Confirm revoking key ${key.label}.`, null);
                await refresh(keysKey(definition.appId));
              }, "Key revoked")} />
            </li>
          ))}
        </ul>
        <form onSubmit={importDefinition} className="grid gap-3 border-t border-border pt-4" aria-label="Import app definition">
          <label className="grid gap-1 text-step--1">App definition JSON
            <textarea className={inputClass} value={importText} required rows={6} spellCheck={false} onChange={(event) => setImportText(event.target.value)} />
          </label>
          <Button type="submit" className="justify-self-start" disabled={pending}>Import app definition</Button>
        </form>
      </section>
      {mintFor === undefined ? null : (
        <form onSubmit={mintKey} className="grid gap-3 border-t border-border pt-4" aria-label="Mint app key">
          <p className="m-0 text-step--1">Mint a key for {mintFor}</p>
          <label className="grid gap-1 text-step--1">Key label
            <input className={inputClass} value={mintLabel} required spellCheck={false} onChange={(event) => setMintLabel(event.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending}>Mint key</Button>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setMintFor(undefined)}>Cancel</Button>
          </div>
        </form>
      )}
      <section aria-label="Active conversations" className="grid gap-3">
        <h3 className="m-0 text-step-0 font-semibold">Active conversations</h3>
        {conversations.isPending ? <p className="m-0 text-ink-2">Loading active conversations</p> : null}
        {conversationRows.length === 0 && !conversations.isPending ? <p className="m-0 text-ink-2">No active conversations</p> : null}
        <ul className="m-0 grid list-none p-0">
          {conversationRows.map((conversation) => (
            <li key={conversation.conversationId} className="grid gap-2 border-t border-border py-3">
              <p className="m-0 break-words font-medium">{conversation.conversationId}</p>
              <p className="m-0 text-step--1 text-ink-2">{conversation.appId} / {conversation.appUserId}</p>
              <p className="m-0 text-step--1 text-ink-2">Worker {conversation.workerNodeId}</p>
              <p className="m-0 text-step--1 text-ink-2">Active turn: {conversation.activeTurnId ?? "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">{formatEastern(conversation.updatedAt)}</p>
              <Button type="button" variant="outline" className="justify-self-start" disabled={pending} aria-label={`Stop conversation ${conversation.conversationId}`} onClick={() => stopConversation(conversation)}>Stop</Button>
            </li>
          ))}
        </ul>
        <form onSubmit={purgeConversations} className="grid gap-3 border-t border-border pt-4" aria-label="Purge conversations">
          <label className="grid gap-1 text-step--1">App ID
            <input className={inputClass} value={purgeAppId} required spellCheck={false} onChange={(event) => setPurgeAppId(event.target.value)} />
          </label>
          <label className="grid gap-1 text-step--1">App user ID (optional)
            <input className={inputClass} value={purgeUserId} spellCheck={false} onChange={(event) => setPurgeUserId(event.target.value)} />
          </label>
          <Button type="submit" variant="outline" className="justify-self-start" disabled={pending}>Purge conversations</Button>
        </form>
      </section>
      {notice === undefined ? null : <p className="m-0 text-step--1 text-ink-2" role="status">{notice}</p>}
      {minted === undefined ? null : (
        <div role="dialog" aria-modal="true" aria-label="New app key" className="grid gap-3 border border-border-strong p-4">
          <p className="m-0 font-medium">New app key for {minted.appId}</p>
          <p className="m-0 text-step--1 text-caution">Paste this key only into trusted server-side app settings. Never put it in browser or client code. This key cannot be shown again after you close this dialog.</p>
          <p className="m-0 text-step--1 text-caution">X-Harborwall-App-User-Id is not proof of who the end user is. Your app server must set it only from its own authenticated session, never from browser input. A leaked app key exposes every user&apos;s conversations for this app until you revoke it.</p>
          <textarea className={inputClass} readOnly rows={2} value={minted.token} aria-label="New app key token" />
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => { void navigator.clipboard?.writeText(minted.token).catch((error: unknown) => console.warn(error)); }}>Copy key</Button>
            <Button type="button" variant="outline" onClick={() => setMinted(undefined)}>Close</Button>
          </div>
        </div>
      )}
    </CredentialSection>
  );
}
function AppKeys({ appId, disabled, onRevoke }: Readonly<{ appId: string; disabled: boolean; onRevoke: (key: AppKeyRow) => void }>): React.JSX.Element {
  const keys = useQuery({ queryKey: keysKey(appId), retry: false, gcTime: 0,
    queryFn: async ({ signal }) => (await readJson(await fetch(`${BASE}/apps/${appId}/keys`, { ...requestBase, signal }))) as { keys: AppKeyRow[] } });
  const rows = keys.data?.keys ?? [];
  return (
    <div className="grid gap-2" aria-label={`Keys for ${appId}`}>
      <p className="m-0 text-step--1 font-medium">Scoped API keys</p>
      {rows.length === 0 && !keys.isPending ? <p className="m-0 text-step--1 text-ink-2">No keys</p> : null}
      <ul className="m-0 grid list-none p-0">
        {rows.map((key) => (
          <li key={key.keyId} className="grid gap-1 border-t border-border py-2">
            <p className="m-0 break-words text-step--1 font-medium">{key.label}</p>
            <p className="m-0 text-step--1 text-ink-2">{key.keyId}</p>
            <p className="m-0 text-step--1 text-ink-2">Created {formatEastern(key.createdAt)}</p>
            {key.revokedAt === null ? null : <p className="m-0 text-step--1 text-ink-2">Revoked {formatEastern(key.revokedAt)}</p>}
            {key.expiresAt === null ? null : <p className="m-0 text-step--1 text-ink-2">Expires {formatEastern(key.expiresAt)}</p>}
            {key.revokedAt === null ? <Button type="button" variant="outline" className="justify-self-start" disabled={disabled} aria-label={`Revoke key ${key.label}`} onClick={() => onRevoke(key)}>Revoke</Button> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
