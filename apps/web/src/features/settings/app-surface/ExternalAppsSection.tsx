import { isPersonContext, personNeeded, useOptionalAuth } from "../../../app/auth.ts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  CHANGE_APP_DEFINITION, CHANGE_APP_SECTION, IMPORT_APP_DEFINITION, MINT_APP_KEY,
  PURGE_APP_CONVERSATIONS, REVOKE_APP_KEY, STOP_APP_CONVERSATION,
} from "@cairn/contract";
import { APP_KEY_PREFIX, APP_SURFACE_SCHEMAS, resolveImageLimits } from "@cairn/contract/app-surface";
import { formatEastern } from "../../../shared/easternTime.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../shared/ui/dialog.tsx";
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
const resourceId = /^[a-z0-9_-]+$/u;
const splitList = (value: string) => value.split(",").map((part) => part.trim()).filter((part) => part !== "");
const isObj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object"; const isStrArr = (value: unknown) => Array.isArray(value) && value.every((part) => typeof part === "string"); const hasStr = (row: Record<string, unknown>, ...keys: string[]) => keys.every((key) => typeof row[key] === "string"); const isTime = (value: unknown) => typeof value === "string" && Number.isFinite(new Date(value).getTime());
const rowValid = (field: string, row: unknown): boolean => isObj(row) && (field === "sections" ? hasStr(row, "sectionId", "name") && isStrArr(row.allowedPrefixes) && isStrArr(row.includedPaths) && isStrArr(row.excludedPrefixes) : field === "apps" ? hasStr(row, "appId", "name", "model", "effort") && Number.isFinite(row.definitionVersion) && Array.isArray(row.corpusGrants) && row.corpusGrants.every((grant) => isObj(grant) && typeof grant.sectionId === "string") && Array.isArray(row.tools)
  && (row.images === undefined || (APP_SURFACE_SCHEMAS.appDefinition.shape.images.safeParse(row.images).success
    && isObj(row.limits) && Number.isFinite(row.limits.maxBodyBytes)))
  && (row.sourceHash === undefined || typeof row.sourceHash === "string") : field === "conversations" ? hasStr(row, "conversationId", "appId", "appUserId", "workerNodeId", "updatedAt") && isTime(row.updatedAt) && (row.activeTurnId === null || typeof row.activeTurnId === "string") : hasStr(row, "keyId", "label", "createdAt") && isTime(row.createdAt) && (row.revokedAt === null || isTime(row.revokedAt)) && (row.expiresAt === null || isTime(row.expiresAt)));
type CorpusSection = Readonly<{ sectionId: string; name: string; allowedPrefixes: string[]; includedPaths: string[]; excludedPrefixes: string[] }>;
type AppDefinition = Readonly<{
  appId: string; name: string; definitionVersion: number; sourceHash?: string | undefined; model: string; effort: string;
  corpusGrants: readonly { sectionId: string }[]; tools: readonly unknown[];
  images?: ReturnType<typeof APP_SURFACE_SCHEMAS.appDefinition.parse>["images"];
  limits: { maxBodyBytes: number };
}>;
function photoSize(bytes: number) {
  const kilobyte = 1024, megabyte = kilobyte * kilobyte;
  if (bytes < kilobyte) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  const unit = bytes >= megabyte ? megabyte : kilobyte;
  return `${Math.floor(bytes * 10 / unit) / 10} ${unit === megabyte ? "MB" : "KB"}`;
}
function PhotoLimits({ definition }: { definition: AppDefinition }) {
  if (definition.images === undefined) return null;
  const { maxCount, maxBytes, mediaTypes, maxImagesPerConversation } = resolveImageLimits(definition.images, definition.limits.maxBodyBytes);
  const formats = mediaTypes.map(type => type === "image/jpeg" ? "JPEG" : "PNG").join(" or ");
  return <>
    <p className="m-0 text-step--1 text-ink-2">Photos: {maxCount} per turn, {photoSize(maxBytes)} each, {formats}, {maxImagesPerConversation} per conversation</p>
    <p className="m-0 text-step--1 text-ink-2">Photos stay in owner-only session files on the worker until the conversation is deleted, purged or idle for about 24 hours.</p>
  </>;
}
type AppKeyRow = Readonly<{ keyId: string; appId: string; label: string; createdAt: string; revokedAt: string | null; expiresAt: string | null }>;
type ActiveConversation = Readonly<{ appId: string; appUserId: string; conversationId: string; workerNodeId: string; activeTurnId: string | null; updatedAt: string }>;
type SectionDraft = Readonly<{ sectionId: string; name: string; allowedPrefixes: string; includedPaths: string; excludedPrefixes: string }>;
const blankDraft: SectionDraft = { sectionId: "", name: "", allowedPrefixes: "", includedPaths: "", excludedPrefixes: "" };
const sectionFields: readonly { key: keyof SectionDraft; label: string; required?: boolean; placeholder?: string }[] = [
  { key: "sectionId", label: "Section ID", required: true },
  { key: "name", label: "Name", required: true },
  { key: "allowedPrefixes", label: "Allowed prefixes", placeholder: "Comma-separated prefixes" },
  { key: "includedPaths", label: "Included paths", placeholder: "Comma-separated .md paths" },
  { key: "excludedPrefixes", label: "Excluded prefixes", placeholder: "Comma-separated prefixes" },
];
async function readJson(response: Response): Promise<unknown> {
  let body: unknown = null;
  try { body = await response.json() as unknown; } catch (error) { console.warn(error); }
  if (!response.ok) {
    const raw = (body as { error?: unknown } | null)?.error;
    const nested = (raw as { message?: unknown } | null)?.message;
    throw new Error(typeof raw === "string" ? raw : typeof nested === "string" ? nested : "Request refused");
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
  const [minted, setMinted] = useState<Readonly<{ key: string; appId: string; label: string }>>();
  const [purgeAppId, setPurgeAppId] = useState(""); const [purgeUserId, setPurgeUserId] = useState("");
  const [confirming, setConfirming] = useState<string>(); const [copyNote, setCopyNote] = useState<string>(); const keyRef = useRef<HTMLTextAreaElement>(null);
  const [tab, setTab] = useState<"apps" | "sections" | "conversations">("apps");
  const [showSectionForm, setShowSectionForm] = useState(false); const [showImportForm, setShowImportForm] = useState(false); const [showPurgeForm, setShowPurgeForm] = useState(false);
  useEffect(() => () => setMinted(undefined), []);
  const load = async <Row,>(path: string, signal: AbortSignal, field: string): Promise<Row[]> => { const body = await readJson(await fetch(path, { ...requestBase, signal })) as Record<string, unknown> | null; const rows = body?.[field]; if (!Array.isArray(rows) || !rows.every((row) => rowValid(field, row))) throw new Error("Unexpected response format"); return rows as Row[]; };
  const sections = useQuery({ queryKey: sectionsKey, queryFn: ({ signal }) => load<CorpusSection>(`${BASE}/sections`, signal, "sections"), retry: false, gcTime: 0 });
  const apps = useQuery({ queryKey: appsKey, queryFn: ({ signal }) => load<AppDefinition>(`${BASE}/apps`, signal, "apps"), retry: false, gcTime: 0 });
  const conversations = useQuery({ queryKey: conversationsKey, queryFn: ({ signal }) => load<ActiveConversation>(`${BASE}/conversations`, signal, "conversations"), retry: false, gcTime: 0 });
  async function write(method: string, path: string, action: string, text: string, body: unknown): Promise<unknown> {
    const proof = await confirmPersonHeaders(text, action, { method, path, body });
    const init: RequestInit = { ...requestBase, method, headers: { "content-type": "application/json", ...proof } };
    if (body !== null) init.body = JSON.stringify(body);
    return readJson(await fetch(path, init));
  }
  async function run(task: () => Promise<unknown>, done: string | ((result: unknown) => string)): Promise<void> {
    if (pending) return;
    setPending(true);
    setNotice(undefined);
    try {
      const result = await task();
      setNotice(typeof done === "function" ? done(result) : done);
    } catch (error) {
      console.warn(error);
      setNotice(error instanceof PersonConfirmationCancelled || error instanceof Error ? error.message : "Request refused");
    } finally {
      setPending(false);
    }
  }
  const refresh = async (...keys: readonly (readonly unknown[])[]) => { await Promise.all(keys.map((key) => queryClient.cancelQueries({ queryKey: key }))); await Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: key }))); };
  const setField = (key: keyof SectionDraft) => (event: FormEvent<HTMLInputElement>) => setDraft({ ...draft, [key]: event.currentTarget.value });
  function saveSection(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const sectionId = draft.sectionId.trim();
    if (sectionId === "") return;
    if (!resourceId.test(sectionId)) { setNotice("Section ID can only use lowercase letters, digits, hyphens, and underscores"); return; }
    const allowedPrefixes = splitList(draft.allowedPrefixes); const includedPaths = splitList(draft.includedPaths); if (allowedPrefixes.length + includedPaths.length === 0) { setNotice("Add at least one allowed prefix or included path"); return; }
    const body = { name: draft.name.trim(), allowedPrefixes, includedPaths, excludedPrefixes: splitList(draft.excludedPrefixes) };
    void run(async () => {
      await write("PUT", `${BASE}/sections/${sectionId}`, CHANGE_APP_SECTION, `Confirm saving corpus section ${sectionId}.`, body);
      setDraft(blankDraft); setShowSectionForm(false);
      await refresh(sectionsKey, conversationsKey);
    }, "Section saved");
  }
  function importDefinition(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    let definition: unknown;
    try {
      definition = JSON.parse(importText) as unknown;
    } catch (error) {
      console.warn((error as Error).name);
      setNotice("App definition JSON is not valid JSON");
      return;
    }
    const parsed = APP_SURFACE_SCHEMAS.appDefinition.safeParse(definition); if (!parsed.success || !resourceId.test(parsed.data.appId)) { setNotice("App definition is not valid. Check its fields and try again."); return; }
    void run(async () => {
      await write("POST", `${BASE}/apps/import`, IMPORT_APP_DEFINITION, "Confirm importing this app definition.", parsed.data);
      setImportText(""); setShowImportForm(false);
      await refresh(appsKey, conversationsKey);
    }, "App definition imported");
  }
  function mintKey(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const appId = mintFor;
    const label = mintLabel.trim();
    if (appId === undefined || label === "") return;
    void run(async () => {
      const created = await write("POST", `${BASE}/apps/${appId}/keys`, MINT_APP_KEY, `Confirm minting a key for ${appId}.`, { label }) as { key?: unknown } | null; const mintedKey = created?.key;
      if (typeof mintedKey !== "string" || !mintedKey.startsWith(APP_KEY_PREFIX) || mintedKey.length <= APP_KEY_PREFIX.length) { void refresh(keysKey(appId)).catch((error: unknown) => { console.warn(error); }); throw new Error("The server returned a key in an unexpected format, so nothing was shown. Mint again after checking the server."); }
      setMinted({ key: mintedKey, appId, label }); setCopyNote(undefined); setMintLabel(""); setMintFor(undefined); void refresh(keysKey(appId)).catch((error: unknown) => { console.warn(error); });
    }, "Key minted");
  }
  async function copyMintedKey(): Promise<void> { if (minted === undefined) return;
    try { await navigator.clipboard.writeText(minted.key); setCopyNote("Copied"); } catch (error) { console.warn(error); keyRef.current?.select(); setCopyNote("Copy failed: select and copy manually"); } }
  function purgeConversations(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const appId = purgeAppId.trim();
    if (appId === "") return;
    const userId = purgeUserId.trim();
    if (confirming !== `purge:${appId}:${userId}`) { setConfirming(`purge:${appId}:${userId}`); setNotice(undefined); return; }
    const body = userId === "" ? { appId } : { appId, appUserId: userId };
    void run(async () => {
      const result = await write("POST", `${BASE}/conversations/purge`, PURGE_APP_CONVERSATIONS, `Confirm purging conversations for ${appId} ${userId === "" ? "for ALL users" : `for user ${userId} only`}.`, body) as { deleted?: unknown } | null;
      setConfirming(undefined); await refresh(conversationsKey).catch((error: unknown) => { console.warn(error); });
      if (!Number.isInteger(result?.deleted)) throw new Error("The server returned a purge result in an unexpected format, so no count was shown. Check the server and try again."); return result;
    }, (result) => `Purged ${(result as { deleted: number }).deleted} conversations. Worker transcript cleanup is queued and finishes in the background.`);
  }
  const sectionRows = sections.isError ? [] : sections.data ?? []; const appRows = apps.isError ? [] : apps.data ?? []; const conversationRows = conversations.isError ? [] : conversations.data ?? [];
  const deleteSection = (section: CorpusSection) => void run(async () => {
    await write("DELETE", `${BASE}/sections/${section.sectionId}`, CHANGE_APP_SECTION, `Confirm deleting corpus section ${section.sectionId}. This purges conversations whose app grant included this section.`, null);
    setConfirming(undefined);
    await refresh(sectionsKey, conversationsKey);
  }, "Section deleted");
  const deleteApp = (definition: AppDefinition) => void run(async () => {
    await write("DELETE", `${BASE}/apps/${definition.appId}`, CHANGE_APP_DEFINITION, `Confirm deleting app ${definition.appId}. This revokes its keys and purges its conversations.`, null);
    setConfirming(undefined); if (mintFor === definition.appId) setMintFor(undefined);
    await refresh(appsKey, keysKey(definition.appId), conversationsKey);
  }, "App definition deleted");
  const stopConversation = (conversation: ActiveConversation) => void run(async () => {
    await write("POST", `${BASE}/conversations/${conversation.conversationId}/stop`, STOP_APP_CONVERSATION, `Confirm stopping conversation ${conversation.conversationId}.`, null);
    await refresh(conversationsKey);
  }, "Conversation stopped");
  return (
    <CredentialSection id={SECTION_ID} title={TITLE}>
      <p className="m-0 text-step--1 text-ink-2" role="status">App corpus reads fail closed until corpus.protectedPrefixes is configured on the host. Protected prefixes (corpus.protectedPrefixes) always override section grants.</p>
      <div role="tablist" aria-label="External Apps sections" className="flex flex-wrap gap-2">
        {([["apps", "Apps & Keys"], ["sections", "Corpus Sections"], ["conversations", "Conversations"]] as const).map(([value, label]) => (
          <Button key={value} type="button" role="tab" aria-selected={tab === value} variant={tab === value ? "default" : "outline"} onClick={() => setTab(value)}>{label}</Button>
        ))}
      </div>
      <TabPane active={tab === "sections"} label="Corpus sections">
      <section aria-label="Corpus sections" className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-step-0 font-semibold">Corpus sections</h3>
          <ShowWhen show={!showSectionForm}><Button type="button" variant="outline" disabled={pending} onClick={() => { setDraft(blankDraft); setShowSectionForm(true); }}>Grant section</Button></ShowWhen>
        </div>
        {sections.isPending ? <p className="m-0 text-ink-2">Loading corpus sections</p> : null}
        <LoadError text="Could not load corpus sections" query={sections} />
        {sectionRows.length === 0 && sections.isSuccess ? <p className="m-0 text-ink-2">No corpus sections</p> : null}
        <ul className="m-0 grid list-none p-0">
          {sectionRows.map((section) => (
            <li key={section.sectionId} className="grid gap-2 border-t border-border py-3">
              <p className="m-0 break-words font-medium">{section.name}</p>
              <p className="m-0 text-step--1 text-ink-2">{section.sectionId}</p>
              <p className="m-0 text-step--1 text-ink-2">Allowed: {section.allowedPrefixes.join(", ") || "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">Included paths: {section.includedPaths.join(", ") || "none"}</p>
              <p className="m-0 text-step--1 text-ink-2">Excluded: {section.excludedPrefixes.join(", ") || "none"}</p>
              <div className="flex flex-wrap gap-2">
                {confirming === `section:${section.sectionId}` ? (<><p className="m-0 text-step--1 text-caution">Deleting this section purges conversations whose app grant included this section. This cannot be undone.</p><Button type="button" variant="outline" disabled={pending} aria-label={`Confirm delete section ${section.sectionId}`} onClick={() => deleteSection(section)}>Confirm deletion</Button><Button type="button" variant="outline" disabled={pending} onClick={() => setConfirming(undefined)}>Cancel</Button></>) : (<>
                  <Button type="button" variant="outline" disabled={pending} aria-label={`Edit section ${section.sectionId}`} onClick={() => { setDraft({ sectionId: section.sectionId, name: section.name, allowedPrefixes: section.allowedPrefixes.join(", "), includedPaths: section.includedPaths.join(", "), excludedPrefixes: section.excludedPrefixes.join(", ") }); setShowSectionForm(true); }}>Edit</Button><Button type="button" variant="outline" disabled={pending} aria-label={`Delete section ${section.sectionId}`} onClick={() => setConfirming(`section:${section.sectionId}`)}>Delete</Button>
                </>)}
              </div>
            </li>
          ))}
        </ul>
        <ShowWhen show={showSectionForm}>
        <form onSubmit={saveSection} className="grid gap-3 border-t border-border pt-4" aria-label="Save corpus section">
          {sectionFields.map((field) => (
            <label key={field.key} className="grid gap-1 text-step--1">{field.label}
              <input className={inputClass} value={draft[field.key]} required={field.required} spellCheck={false} placeholder={field.placeholder} onChange={setField(field.key)} />
            </label>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending}>Save section</Button>
            <Button type="button" variant="outline" disabled={pending} onClick={() => { setDraft(blankDraft); setShowSectionForm(false); }}>Cancel</Button>
          </div>
        </form>
        </ShowWhen>
      </section>
      </TabPane>
      <TabPane active={tab === "apps"} label="Apps & Keys">
      <section aria-label="App definitions" className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="m-0 text-step-0 font-semibold">App definitions</h3>
          <ShowWhen show={!showImportForm}><Button type="button" variant="outline" disabled={pending} onClick={() => setShowImportForm(true)}>Add app</Button></ShowWhen>
        </div>
        <p className="m-0 text-step--1 text-ink-2">Claude session transcripts stay in owner-only folders on the worker. Conversations started on text-only definitions never expire automatically.</p>
        {apps.isPending ? <p className="m-0 text-ink-2">Loading app definitions</p> : null}
        <LoadError text="Could not load app definitions" query={apps} />
        {appRows.length === 0 && apps.isSuccess ? <p className="m-0 text-ink-2">No app definitions</p> : null}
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
              <PhotoLimits definition={definition} />
              <div className="flex flex-wrap gap-2">
                {confirming === `app:${definition.appId}` ? (<><p className="m-0 text-step--1 text-caution">Deleting this app revokes its keys and purges its conversations. This cannot be undone.</p><Button type="button" variant="outline" disabled={pending} aria-label={`Confirm delete app ${definition.appId}`} onClick={() => deleteApp(definition)}>Confirm deletion</Button><Button type="button" variant="outline" disabled={pending} onClick={() => setConfirming(undefined)}>Cancel</Button></>) : (<>
                  <Button type="button" variant="outline" disabled={pending || minted !== undefined} aria-label={`Mint key for ${definition.appId}`} onClick={() => { setMintFor(definition.appId); setMintLabel(""); }}>Mint key</Button><Button type="button" variant="outline" disabled={pending} aria-label={`Delete app ${definition.appId}`} onClick={() => setConfirming(`app:${definition.appId}`)}>Delete</Button>
                </>)}
              </div>
              <AppKeys appId={definition.appId} disabled={pending} onRevoke={(key) => void run(async () => {
                await write("DELETE", `${BASE}/apps/${definition.appId}/keys/${key.keyId}`, REVOKE_APP_KEY, `Confirm revoking key ${key.label}. This stops active turns using this key.`, null);
                await refresh(keysKey(definition.appId), conversationsKey);
              }, "Key revoked")} />
            </li>
          ))}
        </ul>
        <ShowWhen show={showImportForm}>
        <form onSubmit={importDefinition} className="grid gap-3 border-t border-border pt-4" aria-label="Import app definition">
          <label className="grid gap-1 text-step--1">App definition JSON
            <textarea className={inputClass} value={importText} required rows={6} spellCheck={false} onChange={(event) => setImportText(event.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending}>Import app definition</Button>
            <Button type="button" variant="outline" disabled={pending} onClick={() => { setImportText(""); setShowImportForm(false); }}>Cancel</Button>
          </div>
        </form>
        </ShowWhen>
      </section>
      {mintFor === undefined ? null : (
        <form onSubmit={mintKey} className="grid gap-3 border-t border-border pt-4" aria-label="Mint app key">
          <p className="m-0 text-step--1">Mint a key for {mintFor}</p>
          <label className="grid gap-1 text-step--1">Key label
            <input className={inputClass} value={mintLabel} required spellCheck={false} onChange={(event) => setMintLabel(event.target.value)} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending || minted !== undefined}>Mint key</Button>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setMintFor(undefined)}>Cancel</Button>
          </div>
        </form>
      )}
      </TabPane>
      <TabPane active={tab === "conversations"} label="Conversations">
      <section aria-label="Active conversations" className="grid gap-3">
        <h3 className="m-0 text-step-0 font-semibold">Active conversations</h3>
        {conversations.isPending ? <p className="m-0 text-ink-2">Loading active conversations</p> : null}
        <LoadError text="Could not load active conversations" query={conversations} />
        {conversationRows.length === 0 && conversations.isSuccess ? <p className="m-0 text-ink-2">No active conversations</p> : null}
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
        <ShowWhen show={showPurgeForm}>
        <form onSubmit={purgeConversations} className="grid gap-3 border-t border-border pt-4" aria-label="Purge conversations">
          <label className="grid gap-1 text-step--1">App ID
            <input className={inputClass} value={purgeAppId} required spellCheck={false} onChange={(event) => { setPurgeAppId(event.target.value); setConfirming(undefined); }} />
          </label>
          <label className="grid gap-1 text-step--1">App user ID (optional)
            <input className={inputClass} value={purgeUserId} spellCheck={false} onChange={(event) => { setPurgeUserId(event.target.value); setConfirming(undefined); }} />
          </label>
          {confirming?.startsWith("purge:") ? (<div className="grid gap-2"><p className="m-0 text-step--1 text-caution">{purgeUserId.trim() === "" ? `This purges conversations for ALL users of ${purgeAppId.trim()}. This cannot be undone.` : `This purges only conversations for user ${purgeUserId.trim()} of ${purgeAppId.trim()}. This cannot be undone.`}</p><div className="flex flex-wrap gap-2"><Button type="submit" variant="outline" disabled={pending}>Confirm purge</Button><Button type="button" variant="outline" disabled={pending} onClick={() => setConfirming(undefined)}>Cancel</Button></div></div>) : <Button type="submit" variant="outline" className="justify-self-start" disabled={pending}>Purge conversations</Button>}
        </form>
        </ShowWhen>
        <ShowWhen show={!showPurgeForm}><Button type="button" variant="outline" className="justify-self-start" disabled={pending} onClick={() => setShowPurgeForm(true)}>Purge conversations</Button></ShowWhen>
      </section>
      </TabPane>
      {notice === undefined ? null : <p className="m-0 text-step--1 text-ink-2" role="status">{notice}</p>}
      {minted === undefined ? null : (
        <Dialog open onOpenChange={(open) => { if (!open) { setMinted(undefined); setCopyNote(undefined); } }}>
          <DialogContent showCloseButton={false} onPointerDownOutside={(event) => event.preventDefault()} onInteractOutside={(event) => event.preventDefault()}>
            <DialogTitle>New app key for {minted.appId}</DialogTitle><DialogDescription className="text-step--1 text-caution">Paste this key only into trusted server-side app settings. Never put it in browser or client code. This key cannot be shown again after you close this dialog.</DialogDescription>
            <p className="m-0 text-step--1 text-caution">X-Harborwall-App-User-Id is not proof of who the end user is. Your app server must set it only from its own authenticated session, never from browser input. A leaked app key exposes every user&apos;s conversations for this app until you revoke it.</p>
            <textarea ref={keyRef} className={inputClass} readOnly rows={2} value={minted.key} aria-label="New app key token" />
            {copyNote === undefined ? null : <p className="m-0 text-step--1" role="status">{copyNote}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => { void copyMintedKey(); }}>Copy key</Button>
              <Button type="button" variant="outline" onClick={() => { setMinted(undefined); setCopyNote(undefined); }}>Close</Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </CredentialSection>
  );
}
function TabPane({ active, label, children }: Readonly<{ active: boolean; label: string; children: React.ReactNode }>): React.JSX.Element | null {
  return active ? <div role="tabpanel" aria-label={label}>{children}</div> : null;
}
function ShowWhen({ show, children }: Readonly<{ show: boolean; children: React.ReactNode }>): React.JSX.Element | null {
  return show ? <>{children}</> : null;
}
type LoadState = Readonly<{ isError: boolean; error: Error | null; isFetching: boolean; refetch: () => Promise<unknown> }>;
function LoadError({ text, query }: Readonly<{ text: string; query: LoadState }>): React.JSX.Element | null { if (!query.isError) return null; return <p className="m-0 flex flex-wrap items-center gap-2 text-step--1 text-caution" role="alert">{text}: {query.error?.message ?? "Request refused"} <Button type="button" variant="outline" disabled={query.isFetching} onClick={() => { void query.refetch(); }}>Reload</Button></p>; }
function AppKeys({ appId, disabled, onRevoke }: Readonly<{ appId: string; disabled: boolean; onRevoke: (key: AppKeyRow) => void }>): React.JSX.Element {
  const [confirmingKey, setConfirmingKey] = useState<string>();
  const keys = useQuery({ queryKey: keysKey(appId), retry: false, gcTime: 0,
    queryFn: async ({ signal }) => { const body = await readJson(await fetch(`${BASE}/apps/${appId}/keys`, { ...requestBase, signal })) as Record<string, unknown> | null; const found = body?.keys; if (!Array.isArray(found) || !found.every((row) => rowValid("keys", row))) throw new Error("Unexpected response format"); return found as AppKeyRow[]; } });
  const rows = keys.isError ? [] : keys.data ?? [];
  return (
    <div className="grid gap-2" role="group" aria-label={`Keys for ${appId}`}>
      <p className="m-0 text-step--1 font-medium">Scoped API keys</p>
      <LoadError text="Could not load app keys" query={keys} />
      {rows.length === 0 && keys.isSuccess ? <p className="m-0 text-step--1 text-ink-2">No keys</p> : null}
      <ul className="m-0 grid list-none p-0">
        {rows.map((key) => (
          <li key={key.keyId} className="grid gap-1 border-t border-border py-2">
            <p className="m-0 break-words text-step--1 font-medium">{key.label}</p>
            <p className="m-0 text-step--1 text-ink-2">{key.keyId}</p>
            <p className="m-0 text-step--1 text-ink-2">Created {formatEastern(key.createdAt)}</p>
            {key.revokedAt === null ? null : <p className="m-0 text-step--1 text-ink-2">Revoked {formatEastern(key.revokedAt)}</p>}
            {key.expiresAt === null ? null : <p className="m-0 text-step--1 text-ink-2">Expires {formatEastern(key.expiresAt)}</p>}
            {key.revokedAt === null ? (confirmingKey === key.keyId ? <div className="grid gap-2"><p className="m-0 text-step--1 text-caution">Revoking this key stops active turns using this key.</p><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" disabled={disabled} aria-label={`Confirm revoke key ${key.label} ${key.keyId}`} onClick={() => { setConfirmingKey(undefined); onRevoke(key); }}>Confirm revocation</Button><Button type="button" variant="outline" disabled={disabled} onClick={() => setConfirmingKey(undefined)}>Cancel</Button></div></div> : <Button type="button" variant="outline" className="justify-self-start" disabled={disabled} aria-label={`Revoke key ${key.label} ${key.keyId}`} onClick={() => setConfirmingKey(key.keyId)}>Revoke</Button>) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
